import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinator, createBoardFixture, member, readLines, rosterRow } from "./fixture.ts";

test("a mention inside an inline code span is quoted, not addressed", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "waiting" }),
      member("dead", { state: "killed" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  assert.deepEqual(fx.wakes, []);

  assert.deepEqual(
    await store.postMessage({
      member: "coordinator",
      text: "evidence: `the post to @bob was ignored` and ``@ghost and `@dead` meant nothing``",
    }),
    { seq: 1, mentions: [], warnings: [] },
  );

  assert.deepEqual(fx.wakes, []);
  assert.deepEqual((await readLines(fx.boardFile))[0].mentions, []);
});

test("fenced blocks (backticks and tildes) are inert while sentences beside them address", async (t) => {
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
  store.wait({ member: "carol", since: 0 });

  const receipt = await store.postMessage({
    member: "coordinator",
    text: "@bob take this\n\n```\nthe wake text was @bob @all @ghost\n```\n\n~~~\n@carol ignored\n~~~\n",
  });

  assert.deepEqual(receipt.mentions, ["bob"]);
  assert.deepEqual(receipt.warnings, []);
  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0].member, "bob");
  assert.deepEqual(
    fx.wakes[0].posts.map((post) => post.seq),
    [1],
  );
  assert.deepEqual((await readLines(fx.boardFile))[0].mentions, ["bob"]);
});

test("tokens after markdown or punctuation address while emails, backslashes, and code spans do not", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "waiting" }),
      member("w3", { state: "waiting" }),
      member("w1", { state: "waiting" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "w3", since: 0 });
  store.wait({ member: "w1", since: 0 });

  assert.deepEqual(
    await store.postMessage({
      member: "coordinator",
      text: "we escaped \\@bob and \\@w3, and emailed foo@bob or user.name@w1",
    }),
    { seq: 1, mentions: [], warnings: [] },
  );
  assert.equal(fx.wakes.length, 0);

  const addressed = await store.postMessage({
    member: "coordinator",
    text: "check **@w1**, (@bob), \"@w3\", '@w1', and [@bob]",
  });
  assert.deepEqual(addressed.mentions, ["w1", "bob", "w3"]);
  assert.deepEqual(addressed.warnings, []);
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["bob", "w3", "w1"],
  );
  assert.deepEqual(
    fx.wakes.map((wake) => wake.posts.map((post) => post.seq)),
    [[2], [2], [2]],
  );
});

test("a post wakes neither its author nor a broadcast's author, and still wakes the rest", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator({ state: "waiting" }), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "coordinator", since: 0 });

  const up = await store.postMessage({ member: "bob", text: "@bob @all stand up" });
  assert.deepEqual(up.mentions, ["all"]);

  assert.equal(rosterRow(store.memberTable(), "bob")?.parkedOn, 0);
  assert.deepEqual(store.wait({ member: "bob", since: 0 }), {
    status: "parked",
    since: 0,
    mentionsOnly: true,
  });

  assert.deepEqual(store.wait({ member: "coordinator", since: 1 }), {
    status: "parked",
    since: 1,
    mentionsOnly: true,
  });

  const down = await store.postMessage({
    member: "coordinator",
    text: "@coordinator @all stand down",
  });
  assert.deepEqual(down.mentions, ["all"]);

  assert.equal(rosterRow(store.memberTable(), "coordinator")?.parkedOn, 1);
  assert.deepEqual(store.wait({ member: "coordinator", since: 1 }), {
    status: "parked",
    since: 1,
    mentionsOnly: true,
  });

  assert.deepEqual(
    fx.wakes.map((wake) => [wake.member, wake.posts[0]?.seq]),
    [
      ["coordinator", 1],
      ["bob", 2],
    ],
  );
});

test("a token right after a closing code span is inert, and one on the next line still addresses", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });

  assert.deepEqual(
    await store.postMessage({
      member: "coordinator",
      text: "CHECKS (all exit 0)\n- `npm test`: 8/8 PASS against `master`@61d3dc2.",
    }),
    { seq: 1, mentions: [], warnings: [] },
  );
  assert.deepEqual((await readLines(fx.boardFile))[0].mentions, []);

  const addressed = await store.postMessage({
    member: "coordinator",
    text: "`done`\n@bob over to you",
  });
  assert.deepEqual(addressed.mentions, ["bob"]);
  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0].member, "bob");
  assert.deepEqual(
    fx.wakes[0].posts.map((post) => post.seq),
    [2],
  );
});

test("@<prefix> wakes numbered group members, ignores non-numeric suffixes, and checks unresolved mentions", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("w-1", { state: "waiting" }),
      member("w-2", { state: "working" }),
      member("w-1-helper", { state: "waiting" }),
      member("dead-1", { state: "killed" }),
      member("dead", { state: "killed" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.park("w-1", 0, true);
  store.park("w-1-helper", 0, true);

  // @w matches live group w-1 and w-2 (not w-1-helper), and emits no unknown warning.
  const groupReceipt = await store.postMessage({
    member: "coordinator",
    text: "@w sync up",
  });
  assert.deepEqual(groupReceipt, { seq: 1, mentions: ["w"], warnings: [] });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["w-1", "w-2"],
  );

  // @w-1 posted by w-1 does not wake w-1 itself; @dead and @ghost warn because no live group matches.
  fx.wakes.length = 0;
  const warnReceipt = await store.postMessage({
    member: "w-1",
    text: "@w @dead @ghost @dead-1 checking",
  });
  assert.deepEqual(warnReceipt.warnings, [
    "killed mention @dead",
    "unknown mention @ghost",
    "killed mention @dead-1",
  ]);
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["w-2"],
  );
});

test("unified wake routing notifies working and waiting members on mention once without needing a park", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator({ state: "working" }),
      member("bob", { state: "working" }),
      member("carol", { state: "waiting" }),
      member("spawner", { state: "spawning" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  // Even if a live member also had a park entry, it is woken at most once.
  store.park("bob", 0, true);

  await store.postMessage({ member: "coordinator", text: "@bob @carol @spawner check" });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["bob", "carol"],
  );
  assert.equal(store.isParked("bob"), false);

  fx.wakes.length = 0;
  await store.postMessage({ member: "carol", text: "@all broadcast" });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["coordinator", "bob"],
  );
});

test("a worker's [done] post addresses its spawner even without a mention (#144)", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator({ state: "waiting" }),
      member("reviewer", { state: "working" }),
      member("helper", { state: "working", spawner: "reviewer", depth: 2 }),
      member("sibling", { state: "waiting" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "coordinator", since: 0 });
  store.wait({ member: "sibling", since: 0 });

  // A nested helper's result goes to the worker that spawned it, which is working: it is queued.
  await store.postMessage({ member: "helper", text: "[done] checked pr2" });
  assert.deepEqual(
    fx.wakes.map((wake) => [wake.member, wake.posts.map((post) => post.seq)]),
    [["reviewer", [1]]],
  );

  // The reviewer's result wakes its parked mentions-only spawner, and no one else.
  fx.wakes.length = 0;
  await store.postMessage({ member: "reviewer", text: "[done] review pr2.spec.md: NEEDS CHANGES" });
  assert.deepEqual(
    fx.wakes.map((wake) => [wake.member, wake.posts.map((post) => post.seq)]),
    [["coordinator", [2]]],
  );
  assert.equal(store.isParked("coordinator"), false);
  assert.equal(store.isParked("sibling"), true);
});

test("a [done] post that also mentions its spawner wakes it once", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator({ state: "waiting" }), member("w1")],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "coordinator", since: 0 });

  await store.postMessage({ member: "w1", text: "[done] @coordinator shipped" });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["coordinator"],
  );
});

test("only a leading [done] from a worker addresses: progress, look-alikes, and the coordinator's [done] do not", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator({ state: "waiting" }), member("w1", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "coordinator", since: 0 });
  store.wait({ member: "w1", since: 0 });

  await store.postMessage({ member: "w1", text: "progress: halfway, not [done] yet" });
  await store.postMessage({ member: "w1", text: "[done]: no space after the tag" });
  await store.postMessage({ member: "w1", text: "[DONE] wrong case" });
  // The coordinator has no spawner: its unaddressed [done] still only ends the run.
  await store.postMessage({ member: "coordinator", text: "[done] all landed" });

  assert.deepEqual(fx.wakes, []);
  assert.equal(store.isParked("coordinator"), true);
  assert.equal(store.isParked("w1"), true);
});

test("a [done] post from a helper whose spawner was killed goes to the coordinator", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator({ state: "waiting" }),
      member("lead", { state: "killed" }),
      member("helper", { spawner: "lead", depth: 2 }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "coordinator", since: 0 });

  await store.postMessage({ member: "helper", text: "[done] orphaned result" });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["coordinator"],
  );
});

test("a spawner waiting after its worker's [done] gets it at once, and a read cannot skip it", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("w1")],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  await store.postMessage({ member: "w1", text: "[done] result" });
  await store.postMessage({ member: "w1", text: "unrelated chatter" });

  // A tail read up to the head leaves the cursor before the unseen result, as for a mention.
  store.advanceReadUntilMention("coordinator", 2);
  assert.equal(store.counters("coordinator").readSeq, 0);

  const result = store.wait({ member: "coordinator" });
  assert.equal(result.status, "unread");
  assert.deepEqual(result.status === "unread" ? result.posts.map((post) => post.seq) : [], [1]);
});

test("an over-limit [done] post moved to a note still wakes the spawner", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator({ state: "waiting" }), member("w1")],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "coordinator", since: 0 });

  await store.postMessage({ member: "w1", text: `[done] ${"x".repeat(2100)}` });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["coordinator"],
  );
  assert.match(fx.wakes[0].posts[0].text, /^\[done\] read /);
});

test("a monitor's [done] post wakes no one, while its mentions still do", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator({ state: "waiting" }), member("monitor"), member("monitor-2")],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "coordinator", since: 0 });

  await store.postMessage({ member: "monitor", text: "[done] nothing stalled" });
  await store.postMessage({ member: "monitor-2", text: "[done] nothing stalled" });
  assert.equal(fx.wakes.length, 0);

  await store.postMessage({ member: "monitor", text: "[done] @coordinator w1 stalled since #3" });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["coordinator"],
  );
});

test("a fence line with an info string inside a block does not close it (F43)", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  const nested = await store.postMessage({
    member: "coordinator",
    text: "example:\n````\n```ts\n@bob still inside the outer block\n```\n````\nthanks",
  });
  const sameLength = await store.postMessage({
    member: "coordinator",
    text: "```\n```ts\n@bob still inside\n```",
  });
  const after = await store.postMessage({
    member: "coordinator",
    text: "```\ncode\n```   \n@bob outside",
  });

  assert.deepEqual(nested.mentions, []);
  assert.deepEqual(sameLength.mentions, []);
  assert.deepEqual(after.mentions, ["bob"]);
});
