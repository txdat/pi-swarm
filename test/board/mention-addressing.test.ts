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
      text: "evidence: `the post to @bob was ignored` and `@ghost and @dead meant nothing`",
    }),
    { seq: 1, mentions: [], warnings: [] },
  );

  assert.deepEqual(fx.wakes, []);
  assert.deepEqual((await readLines(fx.boardFile))[0].mentions, []);
});

test("a fenced block is inert while the sentence beside it still addresses", async (t) => {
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
    text: "@bob take this\n\n```\nthe wake text was @bob @all @ghost\n```\n",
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

test("a token after punctuation or a backslash is a quote, and one after whitespace still addresses", async (t) => {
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

test("a post wakes neither its author nor a broadcast's author on any route, and still wakes the rest", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "coordinator", since: 0 });

  const up = await store.postMessage({ member: "bob", text: "@bob @all stand up" });
  assert.deepEqual(up.mentions, ["all"]);

  // The row is read before any further `wait`, because a `wait` re-registers the park and would
  // hide a park that this post consumed.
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

test("a token right after a closing code span is quoted, and one on the next line still addresses", async (t) => {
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

test("a token inside a double-quoted string or a blockquote line is quoted, not addressed", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "waiting" }),
      member("ghost", { state: "waiting" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  store.wait({ member: "ghost", since: 0 });

  assert.deepEqual(
    await store.postMessage({
      member: "coordinator",
      text: 'he wrote "the post to @bob was ignored" in his notes',
    }),
    { seq: 1, mentions: [], warnings: [] },
  );
  assert.deepEqual(
    await store.postMessage({
      member: "coordinator",
      text: "> the post to @ghost was ignored\n> and @ghost was not the addressee",
    }),
    { seq: 2, mentions: [], warnings: [] },
  );
  assert.equal(fx.wakes.length, 0);

  const addressed = await store.postMessage({
    member: "coordinator",
    text: "outside the quote, @bob takes it",
  });
  assert.deepEqual(addressed.mentions, ["bob"]);
  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0].member, "bob");
  assert.deepEqual(
    fx.wakes[0].posts.map((post) => post.seq),
    [3],
  );
});

test("a post that cites a prose token inside double quotes is quoting it, and the same words unquoted still address", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("w1", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "w1", since: 0 });

  assert.deepEqual(
    await store.postMessage({
      member: "coordinator",
      text: 'relaying post #46: it said "mention @w1 revives it, a second @w1 post lands"',
    }),
    { seq: 1, mentions: [], warnings: [] },
  );
  assert.equal(fx.wakes.length, 0);

  const addressed = await store.postMessage({
    member: "coordinator",
    text: "mention @w1 revives it, a second @w1 post lands",
  });
  assert.deepEqual(addressed.mentions, ["w1"]);
  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0].member, "w1");
  assert.deepEqual(
    fx.wakes[0].posts.map((post) => post.seq),
    [2],
  );
});
