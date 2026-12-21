import assert from "node:assert/strict";
import { chmod, type FileHandle, open, readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { BoardPost } from "../../src/board/board-store.ts";
import { BoardStore } from "../../src/board/board-store.ts";
import {
  coordinator,
  countDescriptors,
  createBoardFixture,
  exists,
  member,
  readLines,
  readLinesSync,
} from "./fixture.ts";

function isOpenFailure(error: unknown): boolean {
  assert.ok(error instanceof Error);
  assert.match(error.message, /^board write failed:/);
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  assert.ok(code === "EACCES" || code === "EPERM", `unexpected cause code: ${code}`);
  return true;
}

type HandleMethod = "write" | "sync" | "truncate";
type WriteBuffer = (buffer: Uint8Array, offset: number, length: number) => Promise<unknown>;

/**
 * Makes the next call of one `FileHandle` method, on any handle, run `fault` instead; later calls
 * run the real method again. Restored when the test ends.
 */
async function failNext(
  t: TestContext,
  method: HandleMethod,
  fault: (real: FileHandle[HandleMethod], handle: FileHandle, args: unknown[]) => Promise<unknown>,
): Promise<void> {
  const probe = await open(new URL(import.meta.url), "r");
  const proto = Object.getPrototypeOf(probe) as Record<HandleMethod, FileHandle[HandleMethod]>;
  await probe.close();
  const real = proto[method];
  t.after(() => {
    proto[method] = real;
  });
  proto[method] = function (this: FileHandle, ...args: unknown[]) {
    proto[method] = real;
    return fault(real, this, args);
  } as never;
}

const ioError = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: simulated`), { code });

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
  const restored = reopened.readPosts({ member: "coordinator" });
  assert.deepEqual(
    restored.posts.map((post) => post.seq),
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
      const read = store?.readPosts({ member: "bob", since: 0 });
      observed = {
        last: readLinesSync(fx.boardFile).at(-1),
        read: read?.posts.map((post) => post.seq) ?? [],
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

test("every post after the first reuses one handle, and close fences later posts without reopening it", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  const absentDir = path.join(fx.swarmDir, "absent");
  const idle = await BoardStore.open({ swarmDir: absentDir, members: () => fx.members });
  assert.equal(await exists(fx.boardFile), false);

  assert.equal((await store.postMessage({ member: "coordinator", text: "one" })).seq, 1);
  assertDescriptors(t, await countDescriptors(fx.boardFile), 1);

  await unlink(fx.boardFile);
  assert.equal((await store.postMessage({ member: "coordinator", text: "two" })).seq, 2);
  assert.equal(await exists(fx.boardFile), false);
  const restored = store.readPosts({ member: "coordinator" });
  assert.deepEqual(
    restored.posts.map((post) => [post.seq, post.text]),
    [
      [1, "one"],
      [2, "two"],
    ],
  );

  const closing = store.close();
  const third = store.postMessage({ member: "coordinator", text: "three" });
  await assert.rejects(third, /the board is closed/);
  await closing;
  assert.equal(await exists(fx.boardFile), false);
  assertDescriptors(t, await countDescriptors(fx.boardFile), 0);
  await store.close();
  assertDescriptors(t, await countDescriptors(fx.boardFile), 0);

  await idle.close();
  assert.equal(await exists(absentDir), false);
});

test("close fences out new posts while flushing posts accepted before it (F85)", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  const first = store.postMessage({ member: "coordinator", text: "one" });
  const closing = store.close();
  await assert.rejects(
    store.postMessage({ member: "coordinator", text: "during close" }),
    /the board is closed/,
  );
  assert.equal((await first).seq, 1);
  await closing;
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => [line.seq, line.text]),
    [[1, "one"]],
  );
  assertDescriptors(t, await countDescriptors(fx.boardFile), 0);
});

test("an append that cannot open the board file changes nothing and leaves the store able to commit again", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root ignores the permission bits this case turns off");
    return;
  }
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(async () => {
    await chmod(fx.boardFile, 0o644).catch(() => undefined);
    await chmod(fx.swarmDir, 0o700).catch(() => undefined);
    await fx.cleanup();
  });
  const appender = await fx.open();
  assert.equal((await appender.postMessage({ member: "coordinator", text: "one" })).seq, 1);
  await appender.close();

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
  const history = store.readPosts({ member: "coordinator" });
  assert.deepEqual(
    history.posts.map((post) => post.seq),
    [1],
  );

  assert.equal((await store.postMessage({ member: "coordinator", text: "@bob ok" })).seq, 2);
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => line.seq),
    [1, 2],
  );
  await unlink(fx.boardFile);
  assert.equal((await store.postMessage({ member: "coordinator", text: "later" })).seq, 3);
  assert.equal(await exists(fx.boardFile), false);

  const empty = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(async () => {
    await chmod(empty.swarmDir, 0o700).catch(() => undefined);
    await empty.cleanup();
  });
  const fresh = await empty.open();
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
  const status = reopened.memberTable();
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

  assert.equal((await reopened.postMessage({ member: "bob", text: "four" })).seq, 4);
  assert.equal((await readLines(fx.boardFile)).length, 4);
});

const durableLine = (seq: number, text: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    seq,
    ts: "2025-01-01T00:00:00.000Z",
    member: "coordinator",
    text,
    mentions: [],
    ...extra,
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

test("a board whose seqs ascend opens and ignores legacy channel fields", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  await writeFile(
    fx.boardFile,
    `${[
      durableLine(1, "a", { channel: "main" }),
      durableLine(2, "b", { channel: "dev" }),
      durableLine(3, "c"),
    ].join("\n")}\n`,
  );

  const store = await fx.open();
  const read = store.readPosts({ member: "coordinator" });
  assert.deepEqual(
    read.posts.map((post) => [post.seq, post.text]),
    [
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ],
  );
  assert.equal("channel" in read.posts[0], false);
  const since = store.readPosts({ member: "coordinator", since: 1 });
  assert.deepEqual(
    since.posts.map((post) => post.seq),
    [2, 3],
  );
  const status = store.memberTable();
  assert.equal(status.members.find((row) => row.name === "coordinator")?.lastPostSeq, 3);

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
  const read = store.readPosts({ member: "bob", since: 0 });
  assert.equal(read.posts.length, 3);
  const before = store.memberTable();
  assert.equal(before.members.find((row) => row.name === "bob")?.readSeq, 3);

  const reopened = await fx.open();
  const status = reopened.memberTable();
  const bob = status.members.find((row) => row.name === "bob");
  assert.equal(bob?.readSeq, 0);
  assert.equal(bob?.lastPostSeq, 2);

  const wait = reopened.wait({ member: "bob", since: 0, mentionsOnly: false });
  assert.equal(wait.status, "unread");
  // A member's own posts never count as unread.
  assert.deepEqual(wait.status === "unread" ? wait.posts.map((post) => post.seq) : [], [3]);
});

test("torn-tail recovery truncates only a corrupt final line, warns, and keeps #nextSeq", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const line1 = durableLine(1, "first");
  const line2 = durableLine(2, "second");
  await writeFile(fx.boardFile, `${line1}\n${line2}\n{"seq":3,"text":"torn`);

  const warnings: string[] = [];
  const store = await fx.open({ onWarn: (w) => warnings.push(w) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /torn tail/);
  assert.deepEqual(
    store.readPosts({ member: "coordinator" }).posts.map((p) => [p.seq, p.text]),
    [
      [1, "first"],
      [2, "second"],
    ],
  );
  const receipt = await store.postMessage({ member: "coordinator", text: "third" });
  assert.equal(receipt.seq, 3);
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((p) => [p.seq, p.text]),
    [
      [1, "first"],
      [2, "second"],
      [3, "third"],
    ],
  );

  // Mid-file corruption still rejects open.
  await store.close();
  await writeFile(fx.boardFile, `${line1}\n{corrupt\n${line2}\n`);
  await assert.rejects(fx.open(), /malformed board line 2/);

  // Final line valid JSON without numeric seq (e.g. `{}` or `123` or `null`) also truncates as torn tail.
  for (const tail of ["{}", "123", "null"]) {
    await writeFile(fx.boardFile, `${line1}\n${line2}\n${tail}`);
    const tailWarnings: string[] = [];
    const recovered = await fx.open({ onWarn: (w) => tailWarnings.push(w) });
    assert.equal(tailWarnings.length, 1);
    assert.deepEqual(
      recovered.readPosts({ member: "coordinator" }).posts.map((p) => p.seq),
      [1, 2],
    );
    assert.equal(await readFile(fx.boardFile, "utf8"), `${line1}\n${line2}\n`);
    await recovered.close();
  }

  // Mid-file line without numeric seq still rejects open.
  await writeFile(fx.boardFile, `${line1}\n{}\n${line2}\n`);
  await assert.rejects(fx.open(), /no numeric seq/);
});

test("board without trailing newline normalizes newline before next append and salvages leading JSON prefix", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const line1 = durableLine(1, "first");
  const line2 = durableLine(2, "second");
  await writeFile(fx.boardFile, `${line1}\n${line2}`);

  const store = await fx.open();
  assert.deepEqual(
    store.readPosts({ member: "coordinator" }).posts.map((p) => p.seq),
    [1, 2],
  );
  assert.equal((await store.postMessage({ member: "coordinator", text: "third" })).seq, 3);
  await store.close();

  const reopened = await fx.open();
  assert.deepEqual(
    reopened.readPosts({ member: "coordinator" }).posts.map((p) => [p.seq, p.text]),
    [
      [1, "first"],
      [2, "second"],
      [3, "third"],
    ],
  );
  await reopened.close();

  // Leading valid JSON object prefix concatenated with a torn second object salvages the first.
  await writeFile(fx.boardFile, `${line1}\n${line2}{"seq":3,"text":"torn`);
  const warnings: string[] = [];
  const salvaged = await fx.open({ onWarn: (w) => warnings.push(w) });
  assert.equal(warnings.length, 1);
  assert.deepEqual(
    salvaged.readPosts({ member: "coordinator" }).posts.map((p) => [p.seq, p.text]),
    [
      [1, "first"],
      [2, "second"],
    ],
  );
  assert.equal(
    (await salvaged.postMessage({ member: "coordinator", text: "after salvage" })).seq,
    3,
  );
  await salvaged.close();
});

test("first post_message on a fresh non-existent swarmDir creates the directory without ENOENT", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const nested = path.join(fx.swarmDir, "fresh-nested");
  const store = await BoardStore.open({ swarmDir: nested, members: () => fx.members });
  t.after(() => store.close());

  const receipt = await store.postMessage({ member: "coordinator", text: "first" });
  assert.equal(receipt.seq, 1);
  assert.deepEqual(
    (await readLines(path.join(nested, "board.jsonl"))).map((p) => p.text),
    ["first"],
  );
  await rm(nested, { recursive: true, force: true });
});

test("a batch whose fsync fails is rolled back, so its seq is reused cleanly and the board reopens", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  assert.equal((await store.postMessage({ member: "coordinator", text: "one" })).seq, 1);
  store.wait({ member: "bob", since: 1 });

  await failNext(t, "sync", async () => {
    throw ioError("EIO");
  });
  await assert.rejects(store.postMessage({ member: "coordinator", text: "@bob two" }), {
    message: /^board write failed: EIO/,
  });
  assert.deepEqual(fx.wakes, []);
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => [line.seq, line.text]),
    [[1, "one"]],
  );

  assert.equal((await store.postMessage({ member: "coordinator", text: "@bob three" })).seq, 2);
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => [line.seq, line.text]),
    [
      [1, "one"],
      [2, "@bob three"],
    ],
  );
  const reopened = await fx.open();
  assert.deepEqual(
    reopened.readPosts({ member: "coordinator" }).posts.map((post) => [post.seq, post.text]),
    [
      [1, "one"],
      [2, "@bob three"],
    ],
  );
});

test("a batch written only in part is rolled back, so no torn line is left mid-file", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();
  assert.equal((await store.postMessage({ member: "coordinator", text: "one" })).seq, 1);

  await failNext(t, "write", async (real, handle, args) => {
    const chunk = String(args[0]);
    await (real as FileHandle["write"]).call(handle, chunk.slice(0, chunk.length / 2));
    throw ioError("ENOSPC");
  });
  await assert.rejects(store.postMessage({ member: "coordinator", text: "two" }), {
    message: /^board write failed: ENOSPC/,
  });
  assert.equal((await readFile(fx.boardFile, "utf8")).split("\n").length, 2);

  assert.equal((await store.postMessage({ member: "coordinator", text: "three" })).seq, 2);
  const reopened = await fx.open();
  assert.deepEqual(
    reopened.readPosts({ member: "coordinator" }).posts.map((post) => [post.seq, post.text]),
    [
      [1, "one"],
      [2, "three"],
    ],
  );
});

test("a write that returns short on a full disk is finished or rolled back, never committed torn", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  assert.equal((await store.postMessage({ member: "coordinator", text: "one" })).seq, 1);
  store.wait({ member: "bob", since: 1 });

  // The disk fills mid-chunk: the write returns a short count, and the next write fails.
  await failNext(t, "write", async (real, handle, args) => {
    const data = Buffer.from(args[0] as string | Uint8Array);
    await failNext(t, "write", async () => {
      throw ioError("ENOSPC");
    });
    return (real as WriteBuffer).call(handle, data, 0, Math.floor(data.length / 2));
  });
  await assert.rejects(store.postMessage({ member: "coordinator", text: "@bob two" }), {
    message: /^board write failed: ENOSPC/,
  });
  assert.deepEqual(fx.wakes, []);
  assert.equal(
    await readFile(fx.boardFile, "utf8"),
    `${JSON.stringify((await readLines(fx.boardFile))[0])}\n`,
  );

  // A short count with room left is simply continued.
  await failNext(t, "write", async (real, handle, args) => {
    const data = Buffer.from(args[0] as string | Uint8Array);
    return (real as WriteBuffer).call(handle, data, 0, Math.floor(data.length / 2));
  });
  assert.equal((await store.postMessage({ member: "coordinator", text: "@bob three" })).seq, 2);
  const reopened = await fx.open();
  assert.deepEqual(
    reopened.readPosts({ member: "coordinator" }).posts.map((post) => [post.seq, post.text]),
    [
      [1, "one"],
      [2, "@bob three"],
    ],
  );
});

test("a failed append that cannot be rolled back stops further writes, and the board still reopens", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();
  assert.equal((await store.postMessage({ member: "coordinator", text: "one" })).seq, 1);

  await failNext(t, "sync", async () => {
    throw ioError("EIO");
  });
  await failNext(t, "truncate", async () => {
    throw ioError("EROFS");
  });
  await assert.rejects(store.postMessage({ member: "coordinator", text: "two" }), {
    message: /^board write failed: EIO/,
  });
  // Nothing may follow the batch that could not be removed, or a later batch would reuse its seq.
  await assert.rejects(store.postMessage({ member: "coordinator", text: "three" }), {
    message: /^board write failed: .*could not be rolled back.*EROFS/,
  });
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => line.seq),
    [1, 2],
  );
  assert.deepEqual(
    store.readPosts({ member: "coordinator" }).posts.map((post) => post.seq),
    [1],
  );

  // The unremoved batch sits at the tail, where a reopen can always load it.
  const reopened = await fx.open();
  assert.deepEqual(
    reopened.readPosts({ member: "coordinator" }).posts.map((post) => [post.seq, post.text]),
    [
      [1, "one"],
      [2, "two"],
    ],
  );
  assert.equal((await reopened.postMessage({ member: "coordinator", text: "four" })).seq, 3);
});

test("group-commit coalesces concurrent posts into one durable write before dispatching wakes", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  let linesAtFirstWake = 0;
  const store = await fx.open({
    onWake: () => {
      if (linesAtFirstWake === 0) linesAtFirstWake = readLinesSync(fx.boardFile).length;
    },
  });
  store.wait({ member: "bob", since: 0 });

  const receipts = await Promise.all([
    store.postMessage({ member: "coordinator", text: "@bob one" }),
    store.postMessage({ member: "coordinator", text: "two" }),
    store.postMessage({ member: "coordinator", text: "three" }),
  ]);

  assert.deepEqual(
    receipts.map((r) => r.seq),
    [1, 2, 3],
  );
  assert.equal(linesAtFirstWake, 3);
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((p) => p.seq),
    [1, 2, 3],
  );
});
