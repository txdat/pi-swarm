import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardPost } from "../../src/board/board-store.ts";
import { coordinator, createBoardFixture, member, readLines } from "./fixture.ts";

test("postMessage records mentions and warns about unresolved targets", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob"), member("dead", { state: "killed" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  assert.deepEqual(
    await store.postMessage({ member: "coordinator", text: "@bob @all @ghost @dead ping" }),
    {
      seq: 1,
      mentions: ["bob", "all", "ghost", "dead"],
      warnings: ["unknown mention @ghost", "killed mention @dead"],
    },
  );

  const lines = await readLines(fx.boardFile);
  assert.deepEqual(lines[0].mentions, ["bob", "all", "ghost", "dead"]);
});

test("a throwing wake handler leaves the committed post and reports a warning", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open({
    onWake: () => {
      throw new Error("boom");
    },
  });
  store.wait({ member: "bob", since: 0 });

  assert.deepEqual(await store.postMessage({ member: "coordinator", text: "@bob hi" }), {
    seq: 1,
    mentions: ["bob"],
    warnings: ["wake failed for @bob: boom"],
  });
  assert.equal((await readLines(fx.boardFile)).length, 1);
});

test("onCommit runs after durable commit and a throwing onCommit does not fail the post", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator()] });
  t.after(fx.cleanup);
  const committed: BoardPost[] = [];
  const store = await fx.open({
    onCommit: (post) => {
      committed.push(post);
      throw new Error("ui failure");
    },
  });

  const receipt = await store.postMessage({ member: "coordinator", text: "hello" });
  assert.deepEqual(receipt, { seq: 1, mentions: [], warnings: [] });
  assert.equal(committed.length, 1);
  assert.equal(committed[0]?.seq, 1);
});
