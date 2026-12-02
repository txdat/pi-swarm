import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinator, createBoardFixture, member, postSeqs, rosterRow } from "./fixture.ts";

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

test("read modes return the recent tail, the since window, and exact seqs in ascending order", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 25; seq++) {
    await store.postMessage({ member: "coordinator", text: `m${seq}` });
  }

  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator" })), range(6, 25));
  assert.equal(postSeqs(store.readBoard({ member: "coordinator" })).length, 20);
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", since: 5 })), range(6, 25));
  assert.deepEqual(
    postSeqs(store.readBoard({ member: "coordinator", since: 5, limit: 2 })),
    [6, 7],
  );
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", seqs: [3, 7, 99] })), [3, 7]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", seqs: [7, 3, 7] })), [3, 7]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", limit: 3 })), [23, 24, 25]);
});

test("the recent tail and the since window count visible posts only", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 30; seq++) {
    await store.postMessage({
      member: "coordinator",
      text: `p${seq}`,
      channel: seq % 2 === 1 ? "ops" : "main",
    });
  }

  const evenSeqs = range(2, 30).filter((seq) => seq % 2 === 0);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w" })), evenSeqs);
  assert.deepEqual(
    postSeqs(store.readBoard({ member: "w", since: 9, limit: 4 })),
    [10, 12, 14, 16],
  );
});

test("channel visibility decides what a reader reads", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator({ channels: ["main"] }),
      member("dev", { channels: ["main", "dev"] }),
      member("mon", { role: "monitor", channels: ["main"] }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "a" });
  await store.postMessage({ member: "coordinator", text: "b", channel: "dev" });
  await store.postMessage({ member: "coordinator", text: "c", channel: "ops" });

  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", seqs: [1, 2, 3] })), [1, 2]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", seqs: [1, 2, 3] })), [1]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "mon", seqs: [1, 2, 3] })), [1, 2, 3]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", channel: "ops" })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", since: 0 })), [1, 2]);
});

test("readSeq follows the highest returned post and never rewinds", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("dev")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 5; seq++) {
    await store.postMessage({ member: "coordinator", text: `m${seq}` });
  }

  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", limit: 2 })), [4, 5]);
  assert.equal(
    rosterRow(store.readBoard({ member: "coordinator", status: true }), "dev")?.readSeq,
    5,
  );
  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", since: 0, limit: 1 })), [1]);
  assert.equal(
    rosterRow(store.readBoard({ member: "coordinator", status: true }), "dev")?.readSeq,
    5,
  );
});

test("status joins roster fields with board counters and counts killed members", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator({ model: "anthropic/claude-sonnet-4-5" }),
      member("bob", { state: "waiting", channels: ["main", "dev"] }),
      member("dead", { state: "killed" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "@bob hi" });
  await store.postMessage({ member: "bob", text: "yo", channel: "dev" });
  store.wait({ member: "bob", since: 2 });

  const status = store.readBoard({ member: "coordinator", status: true });
  assert.equal(status.kind, "roster");
  assert.deepEqual(status.kind === "roster" ? status.members : [], [
    {
      name: "coordinator",
      state: "working",
      role: "coordinator",
      model: "anthropic/claude-sonnet-4-5",
      parkedOn: null,
      readSeq: 0,
      lastPostSeq: 1,
      channels: ["main"],
    },
    {
      name: "bob",
      state: "waiting",
      role: "worker",
      model: null,
      parkedOn: 2,
      readSeq: 0,
      lastPostSeq: 2,
      channels: ["main", "dev"],
    },
    {
      name: "dead",
      state: "killed",
      role: "worker",
      model: null,
      parkedOn: null,
      readSeq: 0,
      lastPostSeq: 0,
      channels: ["main"],
    },
  ]);
  assert.equal(status.kind === "roster" ? status.killedCount : -1, 1);
});
