import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinator, createBoardFixture, member, readLines } from "./fixture.ts";

test("postMessage records mentions, defaults the channel, and warns about unresolved targets", async (t) => {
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
  assert.deepEqual(
    await store.postMessage({ member: "coordinator", text: "hi @bob", channel: "dev" }),
    {
      seq: 2,
      mentions: ["bob"],
      warnings: [],
    },
  );

  const lines = await readLines(fx.boardFile);
  assert.equal(lines[0].channel, "main");
  assert.equal(lines[1].channel, "dev");
  assert.deepEqual(lines[0].mentions, ["bob", "all", "ghost", "dead"]);
});

test("a throwing wake handler leaves the committed post and reports a warning", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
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
