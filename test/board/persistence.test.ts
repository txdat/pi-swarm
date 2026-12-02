import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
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
