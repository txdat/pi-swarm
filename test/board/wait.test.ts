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
