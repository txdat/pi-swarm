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

test("a token after punctuation or a backslash is ignored, and one after whitespace addresses", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "waiting" }),
      member("w3", { state: "waiting" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "w3", since: 0 });

  assert.deepEqual(
    await store.postMessage({
      member: "coordinator",
      text: 'inspector wrote "@w3 are you up?" and (@bob) in his report',
    }),
    { seq: 1, mentions: [], warnings: [] },
  );
  assert.deepEqual(
    await store.postMessage({ member: "coordinator", text: "we escaped \\@bob and \\@w3 here" }),
    { seq: 2, mentions: [], warnings: [] },
  );
  assert.equal(fx.wakes.length, 0);

  const addressed = await store.postMessage({ member: "coordinator", text: "@bob doing it now" });
  assert.deepEqual(addressed.mentions, ["bob"]);
  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0].member, "bob");
  assert.deepEqual(
    fx.wakes[0].posts.map((post) => post.seq),
    [3],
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

  assert.equal(rosterRow(store.readBoard({ member: "bob", status: true }), "bob")?.parkedOn, 0);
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

  assert.equal(
    rosterRow(store.readBoard({ member: "coordinator", status: true }), "coordinator")?.parkedOn,
    1,
  );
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
      text: "CHECKS (all exit 0)\n- `dev-check.js pcs`: 8/8 PASS against `master`@61d3dc2.",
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

test("unified wake routing notifies working members on mention once without needing a park", async (t) => {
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

  // Even if a working member also had a park entry, it is woken at most once.
  store.park("bob", 0, true);

  await store.postMessage({ member: "carol", text: "@bob @coordinator @spawner check" });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["bob", "coordinator"],
  );
  assert.equal(store.isParked("bob"), false);

  fx.wakes.length = 0;
  await store.postMessage({ member: "carol", text: "@all broadcast" });
  assert.deepEqual(
    fx.wakes.map((wake) => wake.member),
    ["coordinator", "bob"],
  );
});
