import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { formatPostLine, MAX_READ_POSTS } from "../../src/board/board-store.ts";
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

test("read modes return tail (default 20), since window (default 50), exact seqs, and head", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 65; seq++) {
    await store.postMessage({ member: "coordinator", text: `m${seq}` });
  }

  const tail = store.readPosts({ member: "coordinator" });
  assert.equal(tail.head, 65);
  assert.deepEqual(postSeqs(tail), range(46, 65));

  const since = store.readPosts({ member: "coordinator", since: 5 });
  assert.equal(since.head, 65);
  assert.deepEqual(postSeqs(since), range(6, 55));

  assert.deepEqual(
    postSeqs(store.readPosts({ member: "coordinator", since: 5, limit: 2 })),
    [6, 7],
  );
  assert.deepEqual(postSeqs(store.readPosts({ member: "coordinator", limit: 100 })), range(1, 65));
  assert.deepEqual(postSeqs(store.readPosts({ member: "coordinator", limit: 0 })), []);
  assert.deepEqual(postSeqs(store.readPosts({ member: "coordinator", seqs: [3, 7, 99] })), [3, 7]);
  assert.deepEqual(postSeqs(store.readPosts({ member: "coordinator", seqs: [7, 3, 7] })), [3, 7]);
});

test("readSeq follows the highest returned post, advanceReadSeq moves it forward, and never rewinds", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("dev")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 5; seq++) {
    await store.postMessage({ member: "coordinator", text: `m${seq}` });
  }

  assert.deepEqual(postSeqs(store.readPosts({ member: "dev", limit: 2 })), [4, 5]);
  assert.equal(rosterRow(store.memberTable(), "dev")?.readSeq, 5);
  assert.deepEqual(postSeqs(store.readPosts({ member: "dev", since: 0, limit: 1 })), [1]);
  assert.equal(rosterRow(store.memberTable(), "dev")?.readSeq, 5);

  store.advanceReadSeq("dev", 3);
  assert.equal(store.counters("dev").readSeq, 5);
  store.advanceReadSeq("dev", 9);
  assert.equal(store.counters("dev").readSeq, 9);
});

test("status joins roster fields (including workspace) with board counters and counts killed members", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator({ model: "anthropic/claude-sonnet-4-5" }),
      member("bob", {
        state: "waiting",
        workspace: { mode: "share", path: "/tmp/wt/bob" },
      }),
      member("dead", { state: "killed" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "@bob hi" });
  await store.postMessage({ member: "bob", text: "yo" });
  store.wait({ member: "bob", since: 2 });

  const lines = await readLines(fx.boardFile);
  const status = store.memberTable();
  assert.deepEqual(status.members, [
    {
      name: "coordinator",
      state: "working",
      model: "anthropic/claude-sonnet-4-5",
      workspace: { mode: "inherit", path: "/tmp/pi-swarm-wt" },
      spawner: null,
      depth: 0,
      parkedOn: null,
      parkedMode: null,
      readSeq: 0,
      lastPostSeq: 1,
      lastPostTs: lines[0]?.ts,
    },
    {
      name: "bob",
      state: "waiting",
      model: null,
      workspace: { mode: "share", path: "/tmp/wt/bob" },
      spawner: "coordinator",
      depth: 1,
      parkedOn: 2,
      parkedMode: "mentions",
      readSeq: 0,
      lastPostSeq: 2,
      lastPostTs: lines[1]?.ts,
    },
  ]);
  assert.equal(status.killedCount, 1);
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

  const status = store.memberTable();
  assert.deepEqual(
    status.members.map((row) => row.name),
    ["coordinator", "bob"],
  );
  assert.equal(status.killedCount, 1);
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

  const parked = store.memberTable();
  assert.equal(rosterRow(parked, "bob")?.parkedOn, 1);
  assert.equal(rosterRow(parked, "bob")?.parkedMode, "mentions");
  assert.equal(rosterRow(parked, "carol")?.parkedOn, 1);
  assert.equal(rosterRow(parked, "carol")?.parkedMode, "anything");
  assert.equal(rosterRow(parked, "coordinator")?.parkedOn, null);
  assert.equal(rosterRow(parked, "coordinator")?.parkedMode, null);

  await store.postMessage({ member: "coordinator", text: "@bob wake" });
  const woken = store.memberTable();
  for (const name of ["bob", "carol"]) {
    assert.equal(rosterRow(woken, name)?.parkedOn, null);
    assert.equal(rosterRow(woken, name)?.parkedMode, null);
  }

  store.wait({ member: "bob", since: 2 });
  store.wait({ member: "carol", since: 2, mentionsOnly: false });
  const parkedAgain = store.memberTable();
  assert.equal(rosterRow(parkedAgain, "bob")?.parkedMode, "mentions");
  assert.equal(rosterRow(parkedAgain, "carol")?.parkedMode, "anything");
});

test("the tail and since walks hold at the board's edges", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  const store = await fx.open();

  assert.deepEqual(postSeqs(store.readPosts({ member: "w" })), []);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", since: 0 })), []);
  assert.deepEqual(store.recentPosts(5), []);

  await store.postMessage({ member: "coordinator", text: "only" });
  assert.deepEqual(postSeqs(store.readPosts({ member: "w" })), [1]);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", limit: 100 })), [1]);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", since: 0, limit: 100 })), [1]);
  assert.deepEqual(
    store.recentPosts(100).map((post) => post.seq),
    [1],
  );

  await store.postMessage({ member: "coordinator", text: "second" });
  await store.postMessage({ member: "coordinator", text: "third" });

  assert.deepEqual(postSeqs(store.readPosts({ member: "w", since: 99 })), []);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", since: 3 })), []);
  assert.deepEqual(store.wait({ member: "w", since: 99 }), {
    status: "parked",
    since: 3,
    mentionsOnly: true,
    note: "since clamped from 99 to board head 3",
  });
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", since: 2, limit: 1 })), [3]);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", limit: 2 })), [2, 3]);
  assert.deepEqual(
    store.recentPosts(2).map((post) => post.seq),
    [2, 3],
  );

  assert.deepEqual(postSeqs(store.readPosts({ member: "w", limit: 0 })), []);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", limit: -3 })), []);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", since: 0, limit: 0 })), []);
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", since: 0, limit: -3 })), []);
  assert.deepEqual(store.recentPosts(0), []);
  assert.deepEqual(store.recentPosts(-3), []);
});

test("a seqs read locates the posts it names through the binary search", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w")] });
  t.after(fx.cleanup);
  const lines = range(1001, 1201)
    .filter((seq) => seq % 2 === 1)
    .map((seq) =>
      JSON.stringify({
        seq,
        ts: "2025-01-01T00:00:00.000Z",
        member: "coordinator",
        text: `p${seq}`,
        mentions: [],
      }),
    );
  await writeFile(fx.boardFile, `${lines.join("\n")}\n`);
  const store = await fx.open();

  assert.deepEqual(
    postSeqs(store.readPosts({ member: "w", seqs: [1199, 1003, 1007, 1007] })),
    [1003, 1007, 1199],
  );
  assert.deepEqual(postSeqs(store.readPosts({ member: "w", seqs: [999] })), []);

  const source = await readFile(new URL("../../src/board/board-store.ts", import.meta.url), "utf8");
  const start = source.indexOf("if (input.seqs !== undefined) {");
  assert.ok(start >= 0, "board-store.ts holds the seqs branch");
  const end = source.indexOf("} else if (input.since !== undefined) {", start);
  assert.ok(end > start, "the seqs branch closes before the since arm");
  const branch = source.slice(start, end);
  assert.ok(branch.includes("#firstIndexAfter("), `the seqs branch searches: ${branch}`);
});

test("the CT-1 clause states the read window, head, and seq lookup", async () => {
  const document = await readFile(
    new URL("../../docs/architecture/0_pi-swarm-extension.html", import.meta.url),
    "utf8",
  );
  const signature = "<code>read_board({ since?, limit?, seqs?, status? })</code>";
  const start = document.indexOf(signature);
  assert.ok(start >= 0, "the contract states read_board's signature");
  const end = document.indexOf("</ul>", start);
  assert.ok(end > start, "the signature opens the read_board clause");
  const clause = document.slice(start, end);

  assert.ok(clause.includes("default 50"), `since window defaults to 50: ${clause}`);
  assert.ok(clause.includes("default 20"), `tail window defaults to 20: ${clause}`);
  assert.ok(clause.includes("head:"), `returns head: ${clause}`);
});

test("readPosts returns cursor for multi-page iteration without skipping posts", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= 7; seq++) {
    await store.postMessage({ member: "coordinator", text: `m${seq}` });
  }

  const page1 = store.readPosts({ member: "w1", since: 0, limit: 3 });
  assert.equal(page1.head, 7);
  assert.equal(page1.cursor, 3);
  assert.deepEqual(postSeqs(page1), [1, 2, 3]);

  const page2 = store.readPosts({ member: "w1", since: page1.cursor ?? 0, limit: 3 });
  assert.equal(page2.head, 7);
  assert.equal(page2.cursor, 6);
  assert.deepEqual(postSeqs(page2), [4, 5, 6]);

  const page3 = store.readPosts({ member: "w1", since: page2.cursor ?? 0, limit: 3 });
  assert.equal(page3.head, 7);
  assert.equal(page3.cursor, 7);
  assert.deepEqual(postSeqs(page3), [7]);

  const page4 = store.readPosts({ member: "w1", since: page3.cursor ?? 0, limit: 3 });
  assert.equal(page4.head, 7);
  assert.equal(page4.cursor, null);
  assert.deepEqual(postSeqs(page4), []);
});

test("reads cap the post count and clamp every rendered body", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();
  await Promise.all(
    range(1, 150).map((seq) => store.postMessage({ member: "coordinator", text: `m${seq}` })),
  );

  const tail = store.readPosts({ member: "coordinator", limit: 1_000_000 });
  assert.deepEqual(postSeqs(tail), range(51, 150));
  assert.ok(tail.notice !== undefined);
  const exact = store.readPosts({ member: "coordinator", seqs: range(1, 5000) });
  assert.ok(exact.posts.length <= MAX_READ_POSTS);
  assert.ok(exact.notice !== undefined);

  await store.postMessage({ member: "coordinator", text: "x".repeat(200_000), offload: false });
  const [brief] = store.readPosts({ member: "coordinator", seqs: [151] }).posts;
  assert.ok(brief !== undefined);
  assert.ok(formatPostLine(brief).length < 2_100);
});

test("a capped tail read points at a page that returns the older posts", async (t) => {
  const fx = await createBoardFixture();
  t.after(fx.cleanup);
  const store = await fx.open();
  for (let seq = 1; seq <= MAX_READ_POSTS + 5; seq++) {
    await store.postMessage({ member: "coordinator", text: `m${seq}` });
  }

  const tail = store.readPosts({ member: "coordinator", limit: MAX_READ_POSTS + 1 });
  assert.ok(tail.kind === "posts");
  const since = Number(/since=(\d+)/.exec(tail.notice ?? "")?.[1]);
  assert.deepEqual(
    postSeqs(store.readPosts({ member: "coordinator", since, limit: 5 })),
    range(1, 5),
  );
});

test("addressedOnly filters tail, since, and seqs reads to posts addressing the caller", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("w1", { spawner: "coordinator", depth: 1 }),
      member("w2", { spawner: "coordinator", depth: 1 }),
      member("h1", { spawner: "w1", depth: 2 }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  await store.postMessage({ member: "coordinator", text: "@w1 brief 1" }); // #1
  await store.postMessage({ member: "coordinator", text: "@w2 brief 2" }); // #2
  await store.postMessage({ member: "w2", text: "progress on unit 2" }); // #3
  await store.postMessage({ member: "h1", text: "[done] helper finished" }); // #4 (addresses w1)
  await store.postMessage({ member: "w1", text: "[done] unit 1 finished" }); // #5 (addresses coordinator)
  await store.postMessage({ member: "w2", text: "@all heads up" }); // #6 (addresses all except w2)

  assert.deepEqual(postSeqs(store.readPosts({ member: "w1", addressedOnly: true })), [1, 4, 6]);
  assert.deepEqual(
    postSeqs(store.readPosts({ member: "w1", since: 1, addressedOnly: true })),
    [4, 6],
  );
  assert.deepEqual(
    postSeqs(store.readPosts({ member: "w1", seqs: [1, 2, 3, 4], addressedOnly: true })),
    [1, 4],
  );
  assert.deepEqual(
    postSeqs(store.readPosts({ member: "coordinator", addressedOnly: true })),
    [5, 6],
  );
});

test("default tail read for a worker starts after its spawnSeq while explicit since/seqs still reach earlier posts", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("author", { spawner: "coordinator", depth: 1 }),
      member("reviewer", { spawner: "coordinator", depth: 1, spawnSeq: 2 }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  await store.postMessage({ member: "coordinator", text: "@author build feature" }); // #1
  await store.postMessage({ member: "author", text: "author discussion" }); // #2
  await store.postMessage({ member: "coordinator", text: "@reviewer review diff" }); // #3
  await store.postMessage({ member: "author", text: "more chatter" }); // #4

  // Default tail read excludes #1 and #2 (<= spawnSeq 2).
  assert.deepEqual(postSeqs(store.readPosts({ member: "reviewer" })), [3, 4]);
  // Explicit since or seqs can still read earlier posts when requested.
  assert.deepEqual(postSeqs(store.readPosts({ member: "reviewer", since: 0 })), [1, 2, 3, 4]);
  assert.deepEqual(postSeqs(store.readPosts({ member: "reviewer", seqs: [1, 3] })), [1, 3]);
  // Coordinator (no spawnSeq) still sees everything.
  assert.deepEqual(postSeqs(store.readPosts({ member: "coordinator" })), [1, 2, 3, 4]);
});
