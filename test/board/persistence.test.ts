import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { test } from "node:test";
import type { BoardPost } from "../../src/board/board-store.ts";
import { type BoardStore, BoardWriteError } from "../../src/board/board-store.ts";
import {
  coordinator,
  createBoardFixture,
  exists,
  member,
  readLines,
  readLinesSync,
} from "./fixture.ts";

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

test("a failed append rejects with the I/O cause, commits no seq, and wakes nobody", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(async () => {
    await chmod(fx.swarmDir, 0o700).catch(() => undefined);
    await fx.cleanup();
  });
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });

  await chmod(fx.swarmDir, 0o500);
  await assert.rejects(
    store.postMessage({ member: "coordinator", text: "@bob boom" }),
    (error: unknown) => {
      assert.ok(error instanceof BoardWriteError);
      const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
      assert.ok(code === "EACCES" || code === "EPERM", `unexpected cause code: ${code}`);
      return true;
    },
  );

  assert.equal(await exists(fx.boardFile), false);
  assert.equal(fx.wakes.length, 0);

  await chmod(fx.swarmDir, 0o700);
  assert.equal((await store.postMessage({ member: "coordinator", text: "@bob ok" })).seq, 1);
  const lines = await readLines(fx.boardFile);
  assert.deepEqual(
    lines.map((line) => line.seq),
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
