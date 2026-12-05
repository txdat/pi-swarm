import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import {
  coordinator,
  createBoardFixture,
  member,
  postSeqs,
  readLines,
  rosterRow,
} from "./fixture.ts";

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

test("read modes return the recent tail, the since window, and exact seqs in ascending order", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 25; seq++) {
    await store.postMessage({ member: "coordinator", text: `m${seq}` });
  }

  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator" })), range(16, 25));
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", since: 5 })), range(6, 15));
  assert.deepEqual(
    postSeqs(store.readBoard({ member: "coordinator", since: 5, limit: 2 })),
    [6, 7],
  );
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", limit: 100 })), range(1, 25));
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", limit: 0 })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", seqs: [3, 7, 99] })), [3, 7]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", seqs: [7, 3, 7] })), [3, 7]);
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
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", limit: 30 })), evenSeqs);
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
  assert.deepEqual(
    postSeqs(store.readBoard({ member: "coordinator", seqs: [1, 2, 3] })),
    [1, 2, 3],
  );
  assert.deepEqual(postSeqs(store.readBoard({ member: "mon", seqs: [1, 2, 3] })), [1, 2, 3]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", channel: "ops" })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", since: 0 })), [1, 2]);
});

test("the coordinator reads every channel as a monitor does", async (t) => {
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

  // A read-only view of the coordinator's own row, so every assertion below can tell that the read
  // it follows moved the counter to the post it read and no further.
  const coordinatorReadSeq = (): number | undefined =>
    rosterRow(store.readBoard({ member: "coordinator", status: true }), "coordinator")?.readSeq;

  assert.deepEqual(
    postSeqs(store.readBoard({ member: "coordinator", seqs: [1, 2, 3] })),
    [1, 2, 3],
  );
  assert.equal(coordinatorReadSeq(), 3);
  assert.deepEqual(
    store.recentPosts("coordinator", 2).map((post) => post.seq),
    [2, 3],
  );
  assert.deepEqual(postSeqs(store.readBoard({ member: "coordinator", channel: "ops" })), [3]);
  assert.equal(coordinatorReadSeq(), 3);
  assert.deepEqual(postSeqs(store.readBoard({ member: "dev", seqs: [1, 2, 3] })), [1, 2]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "mon", seqs: [1, 2, 3] })), [1, 2, 3]);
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

  // The timestamps come from the durable lines, so reading them moves no member's readSeq.
  const lines = await readLines(fx.boardFile);
  const status = store.readBoard({ member: "coordinator", status: true });
  assert.equal(status.kind, "roster");
  assert.deepEqual(status.kind === "roster" ? status.members : [], [
    {
      name: "coordinator",
      state: "working",
      role: "coordinator",
      model: "anthropic/claude-sonnet-4-5",
      spawner: null,
      depth: 0,
      parkedOn: null,
      parkedMode: null,
      readSeq: 0,
      lastPostSeq: 1,
      lastPostTs: lines[0]?.ts,
      channels: ["main"],
    },
    {
      name: "bob",
      state: "waiting",
      role: "worker",
      model: null,
      spawner: "coordinator",
      depth: 1,
      parkedOn: 2,
      parkedMode: "mentions",
      readSeq: 0,
      lastPostSeq: 2,
      lastPostTs: lines[1]?.ts,
      channels: ["main", "dev"],
    },
  ]);
  assert.equal(status.kind === "roster" ? status.killedCount : -1, 1);
});

test("status omits killed members from the table and still counts them", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "waiting" }),
      member("dead", { state: "killed" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  assert.deepEqual(
    (await store.postMessage({ member: "coordinator", text: "@bob hi" })).warnings,
    [],
  );
  assert.deepEqual(
    (await store.postMessage({ member: "coordinator", text: "@dead hi" })).warnings,
    ["killed mention @dead"],
  );

  const status = store.readBoard({ member: "coordinator", status: true });
  assert.equal(status.kind, "roster");
  assert.deepEqual(status.kind === "roster" ? status.members.map((row) => row.name) : [], [
    "coordinator",
    "bob",
  ]);
  assert.equal(status.kind === "roster" ? status.killedCount : -1, 1);
});

test("status reports the mode each parked member waits in and clears it with the park", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("bob", { state: "waiting" }),
      member("carol", { state: "waiting" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "hello" });
  store.wait({ member: "bob", since: 1 });
  store.wait({ member: "carol", since: 1, mentionsOnly: false });

  const parked = store.readBoard({ member: "coordinator", status: true });
  assert.equal(rosterRow(parked, "bob")?.parkedOn, 1);
  assert.equal(rosterRow(parked, "bob")?.parkedMode, "mentions");
  assert.equal(rosterRow(parked, "carol")?.parkedOn, 1);
  assert.equal(rosterRow(parked, "carol")?.parkedMode, "anything");
  assert.equal(rosterRow(parked, "coordinator")?.parkedOn, null);
  assert.equal(rosterRow(parked, "coordinator")?.parkedMode, null);

  await store.postMessage({ member: "coordinator", text: "@bob wake" });
  const woken = store.readBoard({ member: "coordinator", status: true });
  for (const name of ["bob", "carol"]) {
    assert.equal(rosterRow(woken, name)?.parkedOn, null);
    assert.equal(rosterRow(woken, name)?.parkedMode, null);
  }

  store.wait({ member: "bob", since: 2 });
  store.wait({ member: "carol", since: 2, mentionsOnly: false });
  const parkedAgain = store.readBoard({ member: "coordinator", status: true });
  assert.equal(rosterRow(parkedAgain, "bob")?.parkedMode, "mentions");
  assert.equal(rosterRow(parkedAgain, "carol")?.parkedMode, "anything");
});

test("status reports the timestamp of each member's newest post", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob"), member("quiet")],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "bob", text: "first" });
  await store.postMessage({ member: "bob", text: "second" });
  await store.postMessage({ member: "coordinator", text: "third" });

  const read = store.readBoard({ member: "coordinator", seqs: [1, 2, 3] });
  const posted = read.kind === "posts" ? read.posts : [];
  assert.deepEqual(postSeqs(read), [1, 2, 3]);

  const status = store.readBoard({ member: "coordinator", status: true });
  assert.equal(rosterRow(status, "bob")?.lastPostSeq, 2);
  assert.equal(rosterRow(status, "bob")?.lastPostTs, posted[1]?.ts);
  assert.equal(rosterRow(status, "coordinator")?.lastPostSeq, 3);
  assert.equal(rosterRow(status, "coordinator")?.lastPostTs, posted[2]?.ts);
  assert.equal(rosterRow(status, "quiet")?.lastPostSeq, 0);
  assert.equal(rosterRow(status, "quiet")?.lastPostTs, null);
});

test("a tail read walks back to the newest visible posts instead of scanning the board", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 200; seq++) {
    await store.postMessage({ member: "coordinator", text: `p${seq}` });
  }

  fx.lookups.members = 0;
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", limit: 3 })), [198, 199, 200]);
  // Every post a read examines costs one roster lookup, so a 3-post tail read that examined the
  // whole 200-post board would report 200.
  assert.ok(fx.lookups.members <= 3, `a 3-post tail read examined ${fx.lookups.members} posts`);
});

test("a recent tail with hidden channel posts still returns limit visible posts, newest first", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 200; seq++) {
    await store.postMessage({
      member: "coordinator",
      text: `p${seq}`,
      channel: seq % 2 === 1 ? "ops" : "main",
    });
  }

  // The newest four visible posts sit behind three the member may not see, so the walk stops
  // after seven posts; a full scan would report all 200.
  fx.lookups.members = 0;
  assert.deepEqual(
    store.recentPosts("w", 4).map((post) => post.seq),
    [194, 196, 198, 200],
  );
  assert.ok(fx.lookups.members <= 8, `recentPosts examined ${fx.lookups.members} posts`);

  fx.lookups.members = 0;
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", limit: 4 })), [194, 196, 198, 200]);
  assert.ok(fx.lookups.members <= 8, `a tail read examined ${fx.lookups.members} posts`);
});

test("a since window that starts mid-board returns the visible posts after it", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 200; seq++) {
    await store.postMessage({
      member: "coordinator",
      text: `p${seq}`,
      channel: seq % 2 === 1 ? "ops" : "main",
    });
  }

  // The window opens at the first post after `since`, so only the ten posts after it are examined.
  fx.lookups.members = 0;
  assert.deepEqual(
    postSeqs(store.readBoard({ member: "w", since: 190, limit: 3 })),
    [192, 194, 196],
  );
  assert.ok(fx.lookups.members <= 10, `a since read examined ${fx.lookups.members} posts`);

  fx.lookups.members = 0;
  assert.deepEqual(
    postSeqs(store.readBoard({ member: "w", since: 190 })),
    [192, 194, 196, 198, 200],
  );
  assert.ok(fx.lookups.members <= 10, `a since tail read examined ${fx.lookups.members} posts`);
});

test("the tail and since walks hold at the board's edges", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  const store = await fx.open();

  // An empty board: nothing to walk, and no walk reads past either end.
  assert.deepEqual(postSeqs(store.readBoard({ member: "w" })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", since: 0 })), []);
  assert.deepEqual(store.recentPosts("w", 5), []);

  // A single post, taken by a limit larger than the board in every mode.
  await store.postMessage({ member: "coordinator", text: "only" });
  assert.deepEqual(postSeqs(store.readBoard({ member: "w" })), [1]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", limit: 100 })), [1]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", since: 0, limit: 100 })), [1]);
  assert.deepEqual(
    store.recentPosts("w", 100).map((post) => post.seq),
    [1],
  );

  await store.postMessage({ member: "coordinator", text: "second" });
  await store.postMessage({ member: "coordinator", text: "third" });

  // A since point past the last post is an empty window that parks, and one at the last post
  // leaves exactly that post out while the limit still counts visible posts only.
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", since: 99 })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", since: 3 })), []);
  assert.deepEqual(store.wait({ member: "w", since: 99 }), {
    status: "parked",
    since: 99,
    mentionsOnly: true,
  });
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", since: 2, limit: 1 })), [3]);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", limit: 2 })), [2, 3]);
  assert.deepEqual(
    store.recentPosts("w", 2).map((post) => post.seq),
    [2, 3],
  );

  // A non-positive limit is an empty read in both the tail and the since window.
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", limit: 0 })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", limit: -3 })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", since: 0, limit: 0 })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", since: 0, limit: -3 })), []);
  assert.deepEqual(store.recentPosts("w", 0), []);
  assert.deepEqual(store.recentPosts("w", -3), []);
});

test("a seqs read locates the posts it names through the binary search", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  // A board whose seqs are neither contiguous from 1 nor evenly spaced in a channel, so a read that
  // indexes by position instead of searching by seq lands on the wrong post.
  const lines = range(1001, 1201)
    .filter((seq) => seq % 2 === 1)
    .map((seq) =>
      JSON.stringify({
        seq,
        ts: "2025-01-01T00:00:00.000Z",
        member: "coordinator",
        channel: seq === 1201 ? "ops" : "main",
        text: `p${seq}`,
        mentions: [],
      }),
    );
  await writeFile(fx.boardFile, `${lines.join("\n")}\n`);
  const store = await fx.open();

  assert.deepEqual(
    postSeqs(store.readBoard({ member: "w", seqs: [1199, 1003, 1007, 1007] })),
    [1003, 1007, 1199],
  );
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", seqs: [1201] })), []);
  assert.deepEqual(postSeqs(store.readBoard({ member: "w", seqs: [999] })), []);
  assert.deepEqual(
    postSeqs(store.readBoard({ member: "coordinator", seqs: [1003, 1201], channel: "main" })),
    [1003],
  );

  // The result of the search and the result of a filter are the same posts, so the branch itself is
  // what a cost assertion has to read: it opens with the seqs arm and closes before the else arm.
  const source = await readFile(new URL("../../src/board/board-store.ts", import.meta.url), "utf8");
  const start = source.indexOf("if (input.seqs !== undefined) {");
  assert.ok(start >= 0, "board-store.ts holds the seqs branch");
  const end = source.indexOf("} else {", start);
  assert.ok(end > start, "the seqs branch closes before the else arm");
  const branch = source.slice(start, end);
  assert.ok(branch.includes("#firstIndexAfter("), `the seqs branch searches: ${branch}`);
  for (const scan of [
    ".filter(",
    ".find(",
    ".forEach(",
    ".map(",
    ".some(",
    ".reduce(",
    "of this.#posts",
  ]) {
    assert.ok(!branch.includes(scan), `the seqs branch holds no ${scan}: ${branch}`);
  }
});

test("the CT-1 clause, AGENTS.md, and README state the read window, the post fields, and the seq lookup", async () => {
  const document = await readFile(
    new URL("../../docs/architecture/0_pi-swarm-extension.html", import.meta.url),
    "utf8",
  );
  const signature = "<code>read_board({ since?, limit?, seqs?, channel?, status? })</code>";
  const start = document.indexOf(signature);
  assert.ok(start >= 0, "the contract states read_board's signature");
  const end = document.indexOf("</li>", start);
  assert.ok(end > start, "the signature opens the read_board clause");
  const clause = document.slice(start, end);

  assert.equal(
    clause.split("default 10").length - 1,
    2,
    `both read windows default to 10: ${clause}`,
  );
  assert.ok(!clause.includes("default 20"), `no stale 20-post window: ${clause}`);
  assert.ok(clause.includes("a <code>seqs</code> lookup"), `the seqs read is named: ${clause}`);
  assert.ok(clause.includes("hands the model only each post"), `the post fields: ${clause}`);
  assert.ok(
    clause.includes("never the timestamp or the mention list"),
    `the dropped fields: ${clause}`,
  );

  const agents = await readFile(new URL("../../AGENTS.md", import.meta.url), "utf8");
  assert.ok(
    agents.includes("tail/`since`/`seqs` reads bounded by the result"),
    "the AGENTS.md CT-1 bullet names the seqs read among the bounded ones",
  );

  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  assert.ok(
    readme.includes("`seqs` lookup costs its result"),
    "the README board bullet names the seqs read among the ones that cost their result",
  );
});
