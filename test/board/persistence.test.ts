import assert from "node:assert/strict";
import { chmod, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { BoardPost } from "../../src/board/board-store.ts";
import { BoardStore, BoardWriteError } from "../../src/board/board-store.ts";
import {
  coordinator,
  countDescriptors,
  createBoardFixture,
  exists,
  member,
  readLines,
  readLinesSync,
} from "./fixture.ts";

/** The open-failure cause a permission bit raises: `EACCES` on Linux, `EPERM` on other systems. */
function isOpenFailure(error: unknown): boolean {
  assert.ok(error instanceof BoardWriteError);
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  assert.ok(code === "EACCES" || code === "EPERM", `unexpected cause code: ${code}`);
  return true;
}

/** The descriptor count where `/proc/self/fd` can be read, and a note where it cannot. */
function assertDescriptors(t: TestContext, counted: number | undefined, expected: number): void {
  if (counted === undefined) {
    t.diagnostic("/proc/self/fd is unreadable here: the open-descriptor count is not asserted");
    return;
  }
  assert.equal(counted, expected);
}

test("concurrent posts receive consecutive seqs and a reopened store continues the sequence", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();

  const texts = ["a1", "a2", "a3"];
  const receipts = await Promise.all(
    texts.map((text) => store.postMessage({ member: "coordinator", text })),
  );

  assert.deepEqual(
    receipts.map((receipt) => receipt.seq).sort((a, b) => a - b),
    [1, 2, 3],
  );
  const lines = await readLines(fx.boardFile);
  assert.deepEqual(
    lines.map((line) => line.seq),
    [1, 2, 3],
  );
  assert.deepEqual(lines.map((line) => line.text).sort(), ["a1", "a2", "a3"]);
  receipts.forEach((receipt, index) => {
    assert.equal(lines.find((line) => line.seq === receipt.seq)?.text, texts[index]);
  });

  const reopened = await fx.open();
  const restored = reopened.readBoard({ member: "coordinator" });
  assert.equal(restored.kind, "posts");
  assert.deepEqual(
    restored.kind === "posts" ? restored.posts.map((post) => post.seq) : [],
    [1, 2, 3],
  );

  assert.equal((await reopened.postMessage({ member: "coordinator", text: "a4" })).seq, 4);
  const after = await readLines(fx.boardFile);
  assert.equal(after.length, 4);
  assert.equal(after[3].seq, 4);
  assert.equal(after[3].text, "a4");
});

test("a wake handler and a reader never observe a post before its line is committed", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);

  let observed: { last: BoardPost | undefined; read: number[] } | undefined;
  let store: BoardStore | undefined;
  store = await fx.open({
    onWake: () => {
      const read = store?.readBoard({ member: "bob", since: 0 });
      observed = {
        last: readLinesSync(fx.boardFile).at(-1),
        read: read?.kind === "posts" ? read.posts.map((post) => post.seq) : [],
      };
    },
  });
  store.wait({ member: "bob", since: 0 });

  assert.equal((await store.postMessage({ member: "coordinator", text: "@bob go" })).seq, 1);

  assert.ok(observed);
  assert.equal(observed.last?.seq, 1);
  assert.equal(observed.last?.text, "@bob go");
  assert.deepEqual(observed.read, [1]);
  assert.equal((await readLines(fx.boardFile)).length, 1);
});

test("every post after the first reuses one handle that close closes, and a post accepted during the close opens its own", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  // Opening a store reads only, so neither the directory nor the board file may exist before the
  // first durable post: the handle belongs to that post, not to `open`.
  const absentDir = path.join(fx.swarmDir, "absent");
  const idle = await BoardStore.open({ swarmDir: absentDir, members: () => fx.members });
  assert.equal(await exists(fx.boardFile), false);

  assert.equal((await store.postMessage({ member: "coordinator", text: "one" })).seq, 1);
  assertDescriptors(t, await countDescriptors(fx.boardFile), 1);

  // A reused handle keeps writing into the inode it opened, so the path staying absent is what
  // tells this post's reuse from the fresh open it paid for before.
  await unlink(fx.boardFile);
  assert.equal((await store.postMessage({ member: "coordinator", text: "two" })).seq, 2);
  assert.equal(await exists(fx.boardFile), false);
  const restored = store.readBoard({ member: "coordinator" });
  assert.deepEqual(
    restored.kind === "posts" ? restored.posts.map((post) => [post.seq, post.text]) : [],
    [
      [1, "one"],
      [2, "two"],
    ],
  );

  // The close is accepted first and the post second, so the close runs on the handle it closes and
  // that post opens its own: a post writing through a handle being closed would reject with `EBADF`
  // or land in the removed inode instead of creating the path again.
  const closing = store.close();
  const third = store.postMessage({ member: "coordinator", text: "three" });
  assert.equal((await third).seq, 3);
  await closing;
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => [line.seq, line.text]),
    [[3, "three"]],
  );
  // The post accepted after the close left its own handle open, and the second close takes it.
  assertDescriptors(t, await countDescriptors(fx.boardFile), 1);
  await store.close();
  assertDescriptors(t, await countDescriptors(fx.boardFile), 0);

  await idle.close();
  assert.equal(await exists(absentDir), false);
});

test("an append that cannot open the board file changes nothing and leaves the store able to commit again", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root ignores the permission bits this case turns off");
    return;
  }
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(async () => {
    await chmod(fx.boardFile, 0o644).catch(() => undefined);
    await chmod(fx.swarmDir, 0o700).catch(() => undefined);
    await fx.cleanup();
  });
  const appender = await fx.open();
  assert.equal((await appender.postMessage({ member: "coordinator", text: "one" })).seq, 1);
  await appender.close();

  // A reopened store loaded the line into memory and holds no handle, so its first post is the one
  // that has to open the file, and that open is the failure this store can be made to reach.
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });

  await chmod(fx.boardFile, 0o400);
  await assert.rejects(
    store.postMessage({ member: "coordinator", text: "@bob boom" }),
    isOpenFailure,
  );
  await chmod(fx.boardFile, 0o644);

  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => [line.seq, line.text]),
    [[1, "one"]],
  );
  assert.deepEqual(fx.wakes, []);
  const history = store.readBoard({ member: "coordinator" });
  assert.deepEqual(history.kind === "posts" ? history.posts.map((post) => post.seq) : [], [1]);

  // The failed append consumed no seq and left the store able to commit, and the handle the second
  // post opens is the one the third reuses.
  assert.equal((await store.postMessage({ member: "coordinator", text: "@bob ok" })).seq, 2);
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => line.seq),
    [1, 2],
  );
  await unlink(fx.boardFile);
  assert.equal((await store.postMessage({ member: "coordinator", text: "later" })).seq, 3);
  assert.equal(await exists(fx.boardFile), false);

  // The other way an append cannot open the file: no board file yet, and the directory it would be
  // created in refuses the create.
  const empty = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(async () => {
    await chmod(empty.swarmDir, 0o700).catch(() => undefined);
    await empty.cleanup();
  });
  const fresh = await empty.open();
  // Parked for anything, so a wake for any post at all shows in the list below.
  fresh.wait({ member: "bob", since: 0, mentionsOnly: false });

  await chmod(empty.swarmDir, 0o500);
  await assert.rejects(fresh.postMessage({ member: "coordinator", text: "first" }), isOpenFailure);
  await chmod(empty.swarmDir, 0o700);

  assert.equal(await exists(empty.boardFile), false);
  assert.deepEqual(empty.wakes, []);
  assert.equal((await fresh.postMessage({ member: "coordinator", text: "first" })).seq, 1);
  assert.deepEqual(
    (await readLines(empty.boardFile)).map((line) => line.seq),
    [1],
  );
});

test("a reopened store reports each member's newest post in the status table", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob"), member("quiet")],
  });
  t.after(fx.cleanup);

  const store = await fx.open();
  await store.postMessage({ member: "bob", text: "one" });
  await store.postMessage({ member: "bob", text: "two" });
  await store.postMessage({ member: "coordinator", text: "three" });
  const lines = await readLines(fx.boardFile);

  const reopened = await fx.open();
  const status = reopened.readBoard({ member: "coordinator", status: true });
  assert.equal(status.kind, "roster");
  if (status.kind !== "roster") return;
  const row = (name: string) => {
    const found = status.members.find((entry) => entry.name === name);
    assert.ok(found !== undefined, `no status row for "${name}"`);
    return found;
  };

  assert.equal(row("bob").lastPostSeq, 2);
  assert.equal(row("bob").lastPostTs, lines[1]?.ts);
  assert.equal(row("coordinator").lastPostSeq, 3);
  assert.equal(row("coordinator").lastPostTs, lines[2]?.ts);
  assert.equal(row("quiet").lastPostSeq, 0);
  assert.equal(row("quiet").lastPostTs, null);

  // The reload continues the durable sequence, so restoring the counters costs no seq.
  assert.equal((await reopened.postMessage({ member: "bob", text: "four" })).seq, 4);
  assert.equal((await readLines(fx.boardFile)).length, 4);
});

/** A hand-written durable line, as a board this store did not write would carry it. */
const durableLine = (seq: number, text: string): string =>
  JSON.stringify({
    seq,
    ts: "2025-01-01T00:00:00.000Z",
    member: "coordinator",
    channel: "main",
    text,
    mentions: [],
  });

const isSeqOrderError = (error: unknown, line: number): boolean => {
  assert.ok(error instanceof Error, `expected an Error, got ${String(error)}`);
  assert.match(error.message, /board\.jsonl/);
  assert.match(error.message, new RegExp(`line ${line}\\b`));
  assert.match(error.message, /ascend/i);
  return true;
};

test("a board whose seqs are out of order rejects open, naming the file and the line", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  await writeFile(
    fx.boardFile,
    `${[durableLine(3, "c"), durableLine(1, "a"), durableLine(2, "b")].join("\n")}\n`,
  );

  await assert.rejects(fx.open(), (error: unknown) => isSeqOrderError(error, 2));
});

test("a board with a duplicate seq rejects open, naming the file and the line", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  await writeFile(
    fx.boardFile,
    `${[durableLine(1, "a"), durableLine(2, "b"), durableLine(2, "c")].join("\n")}\n`,
  );

  await assert.rejects(fx.open(), (error: unknown) => isSeqOrderError(error, 3));
});

test("a board whose seqs ascend still opens and reads exactly as before", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  await writeFile(
    fx.boardFile,
    `${[durableLine(1, "a"), durableLine(2, "b"), durableLine(3, "c")].join("\n")}\n`,
  );

  const store = await fx.open();
  const read = store.readBoard({ member: "coordinator" });
  assert.equal(read.kind, "posts");
  assert.deepEqual(read.kind === "posts" ? read.posts.map((post) => [post.seq, post.text]) : [], [
    [1, "a"],
    [2, "b"],
    [3, "c"],
  ]);
  const since = store.readBoard({ member: "coordinator", since: 1 });
  assert.deepEqual(since.kind === "posts" ? since.posts.map((post) => post.seq) : [], [2, 3]);
  const status = store.readBoard({ member: "coordinator", status: true });
  assert.equal(
    status.kind === "roster"
      ? status.members.find((row) => row.name === "coordinator")?.lastPostSeq
      : undefined,
    3,
  );

  // The reload continues the durable sequence, as it does for a board the store wrote itself.
  assert.equal((await store.postMessage({ member: "coordinator", text: "d" })).seq, 4);
});

test("a reopened store keeps readSeq at 0 and still delivers the posts it restored", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob"), member("quiet")],
  });
  t.after(fx.cleanup);

  const store = await fx.open();
  await store.postMessage({ member: "bob", text: "one" });
  await store.postMessage({ member: "bob", text: "two" });
  await store.postMessage({ member: "coordinator", text: "three" });
  const read = store.readBoard({ member: "bob", since: 0 });
  assert.equal(read.kind === "posts" ? read.posts.length : 0, 3);
  const before = store.readBoard({ member: "bob", status: true });
  assert.equal(
    before.kind === "roster"
      ? before.members.find((row) => row.name === "bob")?.readSeq
      : undefined,
    3,
  );

  const reopened = await fx.open();
  const status = reopened.readBoard({ member: "bob", status: true });
  assert.equal(status.kind, "roster");
  if (status.kind !== "roster") return;
  const bob = status.members.find((row) => row.name === "bob");
  // A read is not recorded on the board, so a reload restores the posts but not the read position.
  assert.equal(bob?.readSeq, 0);
  assert.equal(bob?.lastPostSeq, 2);

  // Nothing restored counts as handled: an old `since` still sees every post on the board.
  const wait = reopened.wait({ member: "bob", since: 0, mentionsOnly: false });
  assert.equal(wait.status, "unread");
  assert.deepEqual(wait.status === "unread" ? wait.posts.map((post) => post.seq) : [], [1, 2, 3]);
});
