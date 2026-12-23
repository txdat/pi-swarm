import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberTable } from "../../src/board/board-store.ts";
import {
  coordinator,
  createBoardFixture,
  member,
  postSeqs,
  readLines,
  rosterRow,
} from "./fixture.ts";

const statusOf = (result: MemberTable, name: string) => rosterRow(result, name);

test("a board with nothing unread parks the member and park helpers inspect state", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  assert.equal(store.isParked("bob"), false);
  assert.equal(store.parkState("bob"), undefined);

  const parked = store.wait({ member: "bob", since: 0 });
  assert.deepEqual(parked, { status: "parked", since: 0, mentionsOnly: true });
  assert.equal(typeof (parked as unknown as Promise<unknown>).then, "undefined");
  assert.equal(store.isParked("bob"), true);
  assert.deepEqual(store.parkState("bob"), { since: 0, mentionsOnly: true });

  const replaced = store.wait({ member: "bob", since: 0, mentionsOnly: false });
  assert.deepEqual(replaced, { status: "parked", since: 0, mentionsOnly: false });
  assert.deepEqual(store.parkState("bob"), { since: 0, mentionsOnly: false });
  assert.equal(statusOf(store.memberTable(), "bob")?.parkedOn, 0);
});

test("unread matching posts come back with head without registering a subscription", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "stopped" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "@bob hi" });
  await store.postMessage({ member: "coordinator", text: "main note" });

  const all = store.wait({ member: "bob", since: 0, mentionsOnly: false });
  assert.equal(all.status, "unread");
  if (all.status === "unread") {
    assert.equal(all.head, 2);
    assert.deepEqual(
      all.posts.map((post) => post.seq),
      [1, 2],
    );
  }

  const mentioned = store.wait({ member: "bob", since: 0 });
  assert.equal(mentioned.status, "unread");
  if (mentioned.status === "unread") {
    assert.equal(mentioned.head, 2);
    assert.deepEqual(
      mentioned.posts.map((post) => post.seq),
      [1],
    );
  }

  await store.postMessage({ member: "coordinator", text: "@bob again" });
  assert.equal(fx.wakes.length, 0);
  assert.equal(statusOf(store.memberTable(), "bob")?.parkedOn, null);
});

test("a matching post wakes the parked member within 50 ms and consumes the subscription", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "stopped" }),
      member("carol", { state: "stopped" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "carol", since: 0 });

  const started = performance.now();
  await store.postMessage({ member: "coordinator", text: "@bob go" });

  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0].member, "bob");
  assert.deepEqual(
    fx.wakes[0].posts.map((post) => post.seq),
    [1],
  );
  assert.equal(fx.wakes[0].posts[0].text, "@bob go");
  assert.ok(fx.wakes[0].at - started <= 50, `wakeup took ${fx.wakes[0].at - started} ms`);

  await store.postMessage({ member: "coordinator", text: "@bob again" });
  assert.equal(fx.wakes.length, 1);
});

test("unregisterWait removes the subscription", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "stopped" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });

  store.unregisterWait("bob");
  await store.postMessage({ member: "coordinator", text: "@bob hi" });

  assert.equal(fx.wakes.length, 0);
  assert.deepEqual(
    (await readLines(fx.boardFile)).map((line) => line.seq),
    [1],
  );
  assert.equal(statusOf(store.memberTable(), "bob")?.parkedOn, null);
});

test("close removes every subscription", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "waiting" }),
      member("carol", { state: "waiting" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "carol", since: 0, mentionsOnly: false });

  const before = store.memberTable();
  assert.equal(statusOf(before, "bob")?.parkedOn, 0);
  assert.equal(statusOf(before, "carol")?.parkedOn, 0);

  await store.close();

  const after = store.memberTable();
  assert.equal(statusOf(after, "bob")?.parkedOn, null);
  assert.equal(statusOf(after, "carol")?.parkedOn, null);
  assert.deepEqual(postSeqs(store.readPosts({ member: "coordinator" })), []);
});

test("a wait from a since point inside the board reads only the posts after it", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 195; seq++) {
    await store.postMessage({ member: "coordinator", text: `p${seq}` });
  }
  await store.postMessage({ member: "coordinator", text: "@bob ready" });
  await store.postMessage({ member: "coordinator", text: "plain" });
  await store.postMessage({ member: "coordinator", text: "@all broadcast" });
  await store.postMessage({ member: "coordinator", text: "@bob again" });

  let sinceReads = 0;
  const mentioned = store.wait({
    member: "bob",
    get since(): number {
      sinceReads += 1;
      return 195;
    },
  });
  assert.ok(sinceReads <= 4, `a wait consulted its since point ${sinceReads} times`);
  assert.equal(mentioned.status, "unread");
  assert.deepEqual(
    mentioned.status === "unread" ? mentioned.posts.map((post) => post.seq) : [],
    [196, 198, 199],
  );

  sinceReads = 0;
  const anything = store.wait({
    member: "bob",
    get since(): number {
      sinceReads += 1;
      return 195;
    },
    mentionsOnly: false,
  });
  assert.ok(sinceReads <= 4, `a wait consulted its since point ${sinceReads} times`);
  assert.equal(anything.status, "unread");
  assert.deepEqual(
    anything.status === "unread" ? anything.posts.map((post) => post.seq) : [],
    [196, 197, 198, 199],
  );
});

test("wait clamps future since to board head so the next post wakes an anything-park", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("monitor", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "one" });

  const parked = store.wait({ member: "monitor", since: 99, mentionsOnly: false });
  assert.deepEqual(parked, {
    status: "parked",
    since: 1,
    mentionsOnly: false,
    note: "since clamped from 99 to board head 1",
  });
  assert.equal(statusOf(store.memberTable(), "monitor")?.parkedOn, 1);

  await store.postMessage({ member: "coordinator", text: "two" });
  assert.deepEqual(
    fx.wakes.map((wake) => [wake.member, wake.posts.map((post) => post.seq)]),
    [["monitor", [2]]],
  );
});

test("wait caps unread burst to the latest MAX_WAIT_POSTS and reports omitted count", async (t) => {
  const { MAX_WAIT_POSTS } = await import("../../src/board/board-store.ts");
  const fx = await createBoardFixture({
    members: [coordinator(), member("monitor", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= MAX_WAIT_POSTS + 7; seq += 1) {
    await store.postMessage({ member: "coordinator", text: `note ${seq}` });
  }

  const res = store.wait({ member: "monitor", since: 0, mentionsOnly: false });
  assert.equal(res.status, "unread");
  if (res.status === "unread") {
    assert.equal(res.head, MAX_WAIT_POSTS + 7);
    assert.equal(res.posts.length, MAX_WAIT_POSTS);
    assert.equal(res.omitted, 7);
    assert.equal(res.posts[0]?.seq, 8);
    assert.equal(res.posts.at(-1)?.seq, MAX_WAIT_POSTS + 7);
  }
});

test("one wake carries every matching post since the park point and counts the omitted ones", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "stopped" })],
  });
  t.after(fx.cleanup);
  const wakes: { seqs: number[]; omitted: number | undefined }[] = [];
  const store = await fx.open({
    onWake: (_name, posts, _mentionsOnly, omitted) =>
      wakes.push({ seqs: posts.map((post) => post.seq), omitted }),
  });
  const burst = (texts: string[]) =>
    Promise.all(texts.map((text) => store.postMessage({ member: "coordinator", text })));

  store.wait({ member: "bob", since: 0 });
  await burst(["@bob one", "unaddressed", "@bob two"]);
  assert.deepEqual(wakes.splice(0), [{ seqs: [1, 3], omitted: 0 }]);

  store.wait({ member: "bob", since: 3 });
  await burst(Array.from({ length: 30 }, (_, index) => `@bob m${index}`));
  assert.deepEqual(wakes, [
    { seqs: Array.from({ length: 25 }, (_, index) => index + 9), omitted: 5 },
  ]);
});

test("wait never re-delivers posts the member already read, even with an older explicit since", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "@bob one" });
  await store.postMessage({ member: "coordinator", text: "@bob two" });

  assert.deepEqual(postSeqs(store.readPosts({ member: "bob", since: 0 })), [1, 2]);
  assert.deepEqual(store.wait({ member: "bob", since: 1 }), {
    status: "parked",
    since: 2,
    mentionsOnly: true,
  });
  store.unregisterWait("bob");

  // read_board still re-reads on purpose.
  assert.deepEqual(postSeqs(store.readPosts({ member: "bob", since: 1 })), [2]);
});

test("wait without since resumes after the read cursor", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "@bob one" });
  store.advanceReadSeq("bob", 1);
  await store.postMessage({ member: "coordinator", text: "@bob two" });

  const result = store.wait({ member: "bob" });
  assert.equal(result.status, "unread");
  assert.deepEqual(result.status === "unread" ? postSeqs(result) : [], [2]);

  store.advanceReadSeq("bob", 2);
  assert.deepEqual(store.wait({ member: "bob" }), {
    status: "parked",
    since: 2,
    mentionsOnly: true,
  });
});

test("a tail or seqs read never moves the cursor past an unread mention, so swarm_wait still returns it", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 30; seq += 1) {
    await store.postMessage({ member: "coordinator", text: seq === 5 ? "@bob do X" : `n${seq}` });
  }

  // The newest 20 posts (#11-#30) skip #5, so the cursor stops before it.
  assert.equal(store.readPosts({ member: "bob" }).cursor, 30);
  assert.equal(store.counters("bob").readSeq, 4);
  store.readPosts({ member: "bob", seqs: [30] });
  assert.equal(store.counters("bob").readSeq, 4);

  const unread = store.wait({ member: "bob", since: 0 });
  assert.equal(unread.status, "unread");
  assert.deepEqual(unread.status === "unread" ? postSeqs(unread) : [], [5]);

  // Once #5 is returned, the cursor moves past it, and a contiguous read moves it to the end.
  store.readPosts({ member: "bob", seqs: [5] });
  assert.equal(store.counters("bob").readSeq, 5);
  store.readPosts({ member: "bob", since: 5 });
  assert.equal(store.counters("bob").readSeq, 30);
});

test("wait with from wakes only on posts from named members and preserves unread mentions from others", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("w1", { spawner: "coordinator", depth: 1 }),
      member("w2", { spawner: "coordinator", depth: 1 }),
      member("w3", { spawner: "coordinator", depth: 1 }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  await store.postMessage({ member: "w3", text: "@coordinator urgent from w3" }); // #1
  fx.wakes.length = 0;

  // Waiting on w1/w2 skips #1 without advancing readSeq past it.
  const parked = store.wait({ member: "coordinator", from: ["w1", "w2"], scanFromCursor: true });
  assert.deepEqual(parked, {
    status: "parked",
    since: 0,
    mentionsOnly: false,
    from: ["w1", "w2"],
  });
  assert.equal(store.counters("coordinator").readSeq, 0);

  // w3 posting again does not wake the from=[w1,w2] park.
  await store.postMessage({ member: "w3", text: "@coordinator still w3" }); // #2
  assert.equal(fx.wakes.length, 0);
  assert.equal(store.isParked("coordinator"), true);

  // w2 posting (even without @coordinator) wakes the park.
  await store.postMessage({ member: "w2", text: "progress from w2" }); // #3
  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0]?.member, "coordinator");
  assert.deepEqual(
    fx.wakes[0]?.posts.map((post) => post.seq),
    [3],
  );
  // Unread mentions from w3 (#1, #2) are still deliverable on a normal wait.
  const missed = store.wait({ member: "coordinator", scanFromCursor: true });
  assert.equal(missed.status, "unread");
  assert.deepEqual(missed.status === "unread" ? postSeqs(missed) : [], [1, 2]);
});

test("wait with from and explicit mentionsOnly: true requires both sender and addressing", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("w1", { spawner: "coordinator", depth: 1 })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  const parked = store.wait({ member: "coordinator", from: ["w1"], mentionsOnly: true });
  assert.deepEqual(parked, {
    status: "parked",
    since: 0,
    mentionsOnly: true,
    from: ["w1"],
  });

  await store.postMessage({ member: "w1", text: "plain chatter" }); // #1
  assert.equal(fx.wakes.length, 0);

  await store.postMessage({ member: "w1", text: "[done] finished" }); // #2
  assert.equal(fx.wakes.length, 1);
  assert.deepEqual(
    fx.wakes[0]?.posts.map((post) => post.seq),
    [2],
  );
});

test("from-scoped park reports mentionsOnly: true in parkState/memberTable, rejects blank names, and marks capped omitted posts delivered", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("w1", { spawner: "coordinator", depth: 1 }),
      member("w3", { spawner: "coordinator", depth: 1 }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  assert.throws(
    () => store.wait({ member: "coordinator", from: ["", "  "] }),
    /requires at least one non-empty member name/,
  );

  store.wait({ member: "coordinator", from: ["w1"] });
  assert.deepEqual(store.parkState("coordinator"), { since: 0, mentionsOnly: true });
  assert.equal(statusOf(store.memberTable(), "coordinator")?.parkedMode, "mentions");
  store.unregisterWait("coordinator");

  // #1 is an unread mention from w3; #2..#31 are 30 posts from w1 (> MAX_WAIT_POSTS = 25).
  await store.postMessage({ member: "w3", text: "@coordinator urgent" });
  for (let seq = 2; seq <= 31; seq += 1) {
    await store.postMessage({ member: "w1", text: `m${seq}` });
  }

  const first = store.wait({ member: "coordinator", from: ["w1"], scanFromCursor: true });
  assert.equal(first.status, "unread");
  if (first.status === "unread") {
    assert.equal(first.omitted, 5);
    assert.equal(first.posts[0]?.seq, 7);
    assert.equal(first.posts.at(-1)?.seq, 31);
    store.markDelivered(
      "coordinator",
      first.posts.map((post) => post.seq),
    );
    store.advanceReadUntilMention(
      "coordinator",
      first.head,
      new Set(first.posts.map((post) => post.seq)),
    );
  }
  assert.equal(store.counters("coordinator").readSeq, 0);

  // Second from=["w1"] wait parks instead of re-delivering the 5 omitted posts (#2..#6).
  const second = store.wait({ member: "coordinator", from: ["w1"], scanFromCursor: true });
  assert.deepEqual(second, {
    status: "parked",
    since: 0,
    mentionsOnly: false,
    from: ["w1"],
  });

  // Unread mention from w3 (#1) is still deliverable on a normal wait.
  const missed = store.wait({ member: "coordinator", scanFromCursor: true });
  assert.equal(missed.status, "unread");
  assert.deepEqual(missed.status === "unread" ? postSeqs(missed) : [], [1]);
});
