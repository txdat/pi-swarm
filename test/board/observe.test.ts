import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { BoardStore } from "../../src/board/board-store.ts";
import { coordinator, createBoardFixture, member, readLines, readLinesSync } from "./fixture.ts";

test("a post notifies its observer once, after the post is durable", async (t) => {
  const fixture = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fixture.cleanup);
  const observed: {
    seq: number;
    member: string;
    channel: string;
    text: string;
    onDisk: number[];
  }[] = [];
  const store = await fixture.open({
    onPost: (post) => {
      observed.push({
        seq: post.seq,
        member: post.member,
        channel: post.channel,
        text: post.text,
        onDisk: readLinesSync(fixture.boardFile).map((line) => line.seq),
      });
    },
  });
  t.after(() => store.close());

  const first = await store.postMessage({ member: "coordinator", text: "first" });
  const second = await store.postMessage({ member: "w1", text: "second", channel: "ops" });

  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.deepEqual(observed, [
    { seq: 1, member: "coordinator", channel: "main", text: "first", onDisk: [1] },
    { seq: 2, member: "w1", channel: "ops", text: "second", onDisk: [1, 2] },
  ]);
  assert.deepEqual(
    (await readLines(fixture.boardFile)).map((line) => line.seq),
    [1, 2],
  );
});

test("a post its caller hands to a member is not dispatched, and the observer learns the target", async (t) => {
  const fixture = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fixture.cleanup);
  const observed: [number, string | undefined][] = [];
  const store = await fixture.open({
    onPost: (post, deliversTo) => {
      observed.push([post.seq, deliversTo]);
    },
  });
  t.after(() => store.close());

  store.wait({ member: "w1", since: 0 });
  const receipt = await store.postMessage({
    member: "coordinator",
    text: "@w1 the brief",
    deliversTo: "w1",
  });

  // The caller owns this delivery, so the member's park is neither consumed nor woken.
  assert.deepEqual(fixture.wakes, []);
  assert.deepEqual(observed, [[1, "w1"]]);
  assert.deepEqual(store.wait({ member: "w1", since: receipt.seq }), {
    status: "parked",
    since: receipt.seq,
    mentionsOnly: true,
  });
});

test("an observer that throws leaves the post durable and reports a warning", async (t) => {
  const swarmDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-observe-"));
  t.after(() => rm(swarmDir, { recursive: true, force: true }));
  const members = [coordinator(), member("w1")];
  const store = await BoardStore.open({
    swarmDir,
    members: () => members,
    onPost: () => {
      throw new Error("observer down");
    },
  });
  t.after(() => store.close());

  const receipt = await store.postMessage({ member: "coordinator", text: "kept" });

  assert.equal(receipt.seq, 1);
  assert.deepEqual(receipt.mentions, []);
  assert.equal(receipt.warnings.length, 1);
  assert.match(receipt.warnings[0], /observer/);
  const reopened = await BoardStore.open({ swarmDir, members: () => members });
  t.after(() => reopened.close());
  const result = reopened.readBoard({ member: "coordinator" });
  assert.deepEqual(result.kind === "posts" ? result.posts.map((post) => post.text) : [], ["kept"]);
  assert.deepEqual(
    (await readLines(path.join(swarmDir, "board.jsonl"))).map((line) => line.seq),
    [1],
  );
});
