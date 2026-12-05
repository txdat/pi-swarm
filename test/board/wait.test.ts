import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReadBoardResult } from "../../src/board/board-store.ts";
import {
  coordinator,
  createBoardFixture,
  member,
  postSeqs,
  readLines,
  rosterRow,
} from "./fixture.ts";

const statusOf = (result: ReadBoardResult, name: string) => rosterRow(result, name);

test("a board with nothing unread parks the member with a resolved parked result", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();

  const parked = store.wait({ member: "bob", since: 0 });
  assert.deepEqual(parked, { status: "parked", since: 0, mentionsOnly: true });
  assert.equal(typeof (parked as unknown as Promise<unknown>).then, "undefined");

  const replaced = store.wait({ member: "bob", since: 0, mentionsOnly: false });
  assert.deepEqual(replaced, { status: "parked", since: 0, mentionsOnly: false });
  assert.equal(
    statusOf(store.readBoard({ member: "coordinator", status: true }), "bob")?.parkedOn,
    0,
  );
});

test("unread matching posts come back without registering a subscription", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "@bob hi" });
  await store.postMessage({ member: "coordinator", text: "main note" });

  const all = store.wait({ member: "bob", since: 0, mentionsOnly: false });
  assert.equal(all.status, "unread");
  assert.deepEqual(all.status === "unread" ? all.posts.map((post) => post.seq) : [], [1, 2]);

  const mentioned = store.wait({ member: "bob", since: 0 });
  assert.equal(mentioned.status, "unread");
  assert.deepEqual(
    mentioned.status === "unread" ? mentioned.posts.map((post) => post.seq) : [],
    [1],
  );

  await store.postMessage({ member: "coordinator", text: "@bob again" });
  assert.equal(fx.wakes.length, 0);
  assert.equal(
    statusOf(store.readBoard({ member: "coordinator", status: true }), "bob")?.parkedOn,
    null,
  );
});

test("a matching post wakes the parked member within 50 ms and consumes the subscription", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob"), member("carol")] });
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

test("channel and mention filters decide a wake", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { channels: ["main", "dev"] })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  store.wait({ member: "bob", since: 0, mentionsOnly: false });
  await store.postMessage({ member: "coordinator", text: "ops note", channel: "ops" });
  assert.equal(fx.wakes.length, 0);
  await store.postMessage({ member: "coordinator", text: "team note", channel: "dev" });
  assert.equal(fx.wakes.length, 1);
  assert.deepEqual(
    fx.wakes[0].posts.map((post) => post.seq),
    [2],
  );

  store.wait({ member: "bob", since: 2 });
  await store.postMessage({ member: "coordinator", text: "unrelated" });
  assert.equal(fx.wakes.length, 1);
  await store.postMessage({ member: "coordinator", text: "@all hello" });
  assert.equal(fx.wakes.length, 2);
  assert.deepEqual(
    fx.wakes[1].posts.map((post) => post.seq),
    [4],
  );
});

test("unregisterWait removes the subscription", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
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
  assert.equal(
    statusOf(store.readBoard({ member: "coordinator", status: true }), "bob")?.parkedOn,
    null,
  );
});

test("close removes every subscription", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob"), member("carol")],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "carol", since: 4 });

  const before = store.readBoard({ member: "coordinator", status: true });
  assert.equal(statusOf(before, "bob")?.parkedOn, 0);
  assert.equal(statusOf(before, "carol")?.parkedOn, 4);

  await store.close();

  const after = store.readBoard({ member: "coordinator", status: true });
  assert.equal(statusOf(after, "bob")?.parkedOn, null);
  assert.equal(statusOf(after, "carol")?.parkedOn, null);
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator" })), []);
});

test("a wait from a since point inside the board reads only the posts after it", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 195; seq++) {
    await store.postMessage({ member: "coordinator", text: `p${seq}` });
  }
  await store.postMessage({ member: "coordinator", text: "@bob ready" });
  await store.postMessage({ member: "coordinator", text: "plain" });
  await store.postMessage({ member: "coordinator", text: "@all broadcast" });
  await store.postMessage({ member: "coordinator", text: "@bob again" });
  await store.postMessage({ member: "coordinator", text: "@bob hidden", channel: "ops" });

  // A scan from the first post consults the since point once per post; locating the first post
  // after it consults it a bounded number of times however long the board is.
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
  assert.ok(
    mentioned.status === "unread" && mentioned.posts.every((post) => post.seq > 195),
    "a wait returned a post at or before its since point",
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
  assert.ok(
    anything.status === "unread" && anything.posts.every((post) => post.seq > 195),
    "a wait returned a post at or before its since point",
  );
});
