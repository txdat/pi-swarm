import assert from "node:assert/strict";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { type BoardPost, MAX_WARNING_LINES } from "../../src/board/board-store.ts";
import { coordinator, createBoardFixture, member, readLines } from "./fixture.ts";

test("postMessage records mentions and warns about unresolved targets", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob"), member("dead", { state: "killed" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  assert.deepEqual(
    await store.postMessage({ member: "coordinator", text: "@bob @all @ghost @dead ping" }),
    {
      seq: 1,
      mentions: ["bob", "all", "ghost", "dead"],
      warnings: ["unknown mention @ghost", "killed mention @dead"],
    },
  );

  const lines = await readLines(fx.boardFile);
  assert.deepEqual(lines[0].mentions, ["bob", "all", "ghost", "dead"]);
});

test("a git hash is a mention only when it names a member", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("w1", { spawner: "coordinator", depth: 1 }),
      member("abc1234", { state: "waiting" }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  const cited = await store.postMessage({
    member: "w1",
    text: "[done] @coordinator red @e715b2d pass; tip @d9403c933f50c2e069dea2a3dcede8a0a02503af",
  });
  assert.deepEqual([cited.mentions, cited.warnings], [["coordinator"], []]);

  // Hashes alone address no one, so the unaddressed-post warning still fires.
  const unaddressed = await store.postMessage({ member: "w1", text: "red @e715b2d pass" });
  assert.equal(unaddressed.warnings.length, 1);
  assert.match(unaddressed.warnings[0], /^no @mention or leading \[done\]/);

  const named = await store.postMessage({ member: "coordinator", text: "@abc1234 go @defaced" });
  assert.deepEqual(named.mentions, ["abc1234", "defaced"]);
  assert.deepEqual(named.warnings, ["unknown mention @defaced"]);
});

test("citing many git hashes reads the member list no more often than citing one", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fx.cleanup);
  let reads = 0;
  const store = await fx.open({
    members: () => {
      reads += 1;
      return fx.members;
    },
  });
  const readsFor = async (count: number): Promise<number> => {
    const hashes = Array.from({ length: count }, (_, i) => `@${(0xabc0000 + i).toString(16)}`);
    reads = 0;
    const receipt = await store.postMessage({
      member: "w1",
      text: `[done] @coordinator ${hashes.join(" ")}`,
    });
    assert.deepEqual(receipt.mentions, ["coordinator"]);
    return reads;
  };
  assert.equal(await readsFor(50), await readsFor(1));
});

test("a huge mention list is bounded on the stored post while every live target still routes (F86)", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0 });
  const tokens = Array.from({ length: 500 }, (_, index) => `@x${index}`).join(" ");
  const receipt = await store.postMessage({
    member: "coordinator",
    text: `@bob ${tokens} ${"z".repeat(2500)}`,
  });
  assert.equal(receipt.mentions.length, 501);
  assert.ok(receipt.warnings.length > 0 && receipt.warnings.length <= MAX_WARNING_LINES + 1);
  const raw = await readFile(fx.boardFile, "utf8");
  assert.ok(Buffer.byteLength(raw) < 1500, `stored line is ${Buffer.byteLength(raw)} bytes`);
  const saved = (await readLines(fx.boardFile))[0];
  assert.ok(saved !== undefined);
  assert.ok(saved.text.length < 500);
  assert.ok(saved.mentions.length <= 9, `stored ${saved.mentions.length} mentions`);
  assert.equal(saved.mentions[0], "bob");
  assert.equal(fx.wakes.length, 1);
  assert.equal(fx.wakes[0]?.member, "bob");
  assert.deepEqual(
    fx.wakes[0]?.posts.map((post) => post.seq),
    [1],
  );
  const note = path.join(fx.swarmDir, "notes", "1.md");
  assert.ok((await readFile(note, "utf8")).includes("@x499"));
});

test("a throwing wake handler leaves the committed post and reports a warning", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("bob", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open({
    onWake: () => {
      throw new Error("boom");
    },
  });
  store.wait({ member: "bob", since: 0 });

  assert.deepEqual(await store.postMessage({ member: "coordinator", text: "@bob hi" }), {
    seq: 1,
    mentions: ["bob"],
    warnings: ["wake failed for @bob: boom"],
  });
  assert.equal((await readLines(fx.boardFile)).length, 1);
});

test("onCommit runs after durable commit and a throwing onCommit does not fail the post", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator()] });
  t.after(fx.cleanup);
  const committed: BoardPost[] = [];
  const store = await fx.open({
    onCommit: (post) => {
      committed.push(post);
      throw new Error("ui failure");
    },
  });

  const receipt = await store.postMessage({ member: "coordinator", text: "hello" });
  assert.deepEqual(receipt, { seq: 1, mentions: [], warnings: [] });
  assert.equal(committed.length, 1);
  assert.equal(committed[0]?.seq, 1);
});

test("a post over MAX_POST_CHARS moves to notes/<seq>.md and the board keeps a read stub", async (t) => {
  const { MAX_POST_CHARS } = await import("../../src/board/board-store.ts");
  const fx = await createBoardFixture({
    members: [coordinator(), member("w1", { state: "waiting" })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "w1", since: 0 });

  // The only mention sits in the tail a truncation would have cut.
  const longText = `${"a".repeat(MAX_POST_CHARS + 200)} @w1`;
  const receipt = await store.postMessage({ member: "coordinator", text: longText });
  assert.deepEqual(receipt, { seq: 1, mentions: ["w1"], warnings: [] });

  const note = path.join(fx.swarmDir, "notes", "1.md");
  assert.equal(await readFile(note, "utf8"), longText);
  const saved = (await readLines(fx.boardFile))[0];
  assert.equal(saved.text, `@w1 read ${note}`);
  assert.deepEqual(saved.mentions, ["w1"]);
  assert.equal(path.isAbsolute(note), true);

  const wakes = fx.wakes.filter((wake) => wake.member === "w1");
  assert.equal(wakes.length, 1);
  assert.deepEqual(
    wakes[0].posts.map((post) => post.text),
    [`@w1 read ${note}`],
  );
});

test("a long post without mentions gets a (no addressee) stub and a long [done] keeps its marker", async (t) => {
  const { MAX_POST_CHARS } = await import("../../src/board/board-store.ts");
  const fx = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fx.cleanup);
  const store = await fx.open();

  await store.postMessage({ member: "w1", text: "b".repeat(MAX_POST_CHARS + 1) });
  await store.postMessage({ member: "coordinator", text: `[done] ${"c".repeat(MAX_POST_CHARS)}` });
  await store.postMessage({ member: "coordinator", text: "d".repeat(MAX_POST_CHARS) });

  const notes = path.join(fx.swarmDir, "notes");
  const lines = await readLines(fx.boardFile);
  assert.equal(lines[0].text, `(no addressee) read ${path.join(notes, "1.md")}`);
  assert.equal(lines[1].text, `[done] read ${path.join(notes, "2.md")}`);
  assert.deepEqual(lines[1].mentions, []);
  // Exactly MAX_POST_CHARS stays on the board.
  assert.equal(lines[2].text, "d".repeat(MAX_POST_CHARS));
  assert.deepEqual((await readdir(notes)).sort(), ["1.md", "2.md"]);
});

test("a failed note write rejects the post and leaves the board unchanged", async (t) => {
  const { MAX_POST_CHARS } = await import("../../src/board/board-store.ts");
  const fx = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: "short" });
  // A file where the notes directory belongs makes the note write fail.
  await writeFile(path.join(fx.swarmDir, "notes"), "");

  await assert.rejects(
    store.postMessage({ member: "coordinator", text: `@w1 ${"e".repeat(MAX_POST_CHARS)}` }),
    /board write failed: note/,
  );
  assert.equal((await readLines(fx.boardFile)).length, 1);
  assert.equal(store.head(), 1);
  assert.equal(fx.wakes.length, 0);

  await rm(path.join(fx.swarmDir, "notes"));
  assert.equal((await store.postMessage({ member: "coordinator", text: "next" })).seq, 2);
});

test("a member's own post never wakes it", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("bob")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  store.wait({ member: "bob", since: 0, mentionsOnly: false });

  await store.postMessage({ member: "bob", text: "@all my own note" });
  assert.equal(fx.wakes.filter((wake) => wake.member === "bob").length, 0);
  assert.equal(store.isParked("bob"), true);

  await store.postMessage({ member: "coordinator", text: "plain" });
  assert.equal(fx.wakes.filter((wake) => wake.member === "bob").length, 1);
});

test("a non-monitor worker post with neither @mention nor leading [done] warns its caller", async (t) => {
  const fx = await createBoardFixture({
    members: [
      coordinator(),
      member("w1", { spawner: "coordinator", depth: 1 }),
      member("h1", { spawner: "w1", depth: 2 }),
      member("dead", { state: "killed", spawner: "coordinator", depth: 1 }),
      member("h2", { spawner: "dead", depth: 2 }),
      member("monitor", { spawner: "coordinator", depth: 1 }),
    ],
  });
  t.after(fx.cleanup);
  const store = await fx.open();

  const w1Plain = await store.postMessage({ member: "w1", text: "wrote note.md" });
  assert.deepEqual(w1Plain.warnings, [
    "no @mention or leading [done] — nobody was woken (mention @coordinator or start with [done])",
  ]);

  const h1Plain = await store.postMessage({ member: "h1", text: "helper update" });
  assert.deepEqual(h1Plain.warnings, [
    "no @mention or leading [done] — nobody was woken (mention @w1 or start with [done])",
  ]);

  const h2Plain = await store.postMessage({ member: "h2", text: "orphan update" });
  assert.deepEqual(h2Plain.warnings, [
    "no @mention or leading [done] — nobody was woken (mention @coordinator or start with [done])",
  ]);

  // Leading [done], explicit @mention, coordinator posts, and monitor posts do not warn.
  assert.deepEqual(
    (await store.postMessage({ member: "w1", text: "[done] finished" })).warnings,
    [],
  );
  assert.deepEqual(
    (await store.postMessage({ member: "w1", text: "@coordinator finished" })).warnings,
    [],
  );
  assert.deepEqual(
    (await store.postMessage({ member: "coordinator", text: "general note" })).warnings,
    [],
  );
  assert.deepEqual(
    (await store.postMessage({ member: "monitor", text: "quiet check" })).warnings,
    [],
  );

  // When a mentions_only: false subscriber (e.g. monitor) is woken, the warning states @coordinator
  // was not woken rather than claiming nobody was woken; when coordinator itself is woken, no warning.
  assert.equal(
    store.wait({ member: "monitor", since: store.head(), mentionsOnly: false }).status,
    "parked",
  );
  const wokenMonitor = await store.postMessage({ member: "w1", text: "status update" });
  assert.deepEqual(wokenMonitor.warnings, [
    "no @mention or leading [done] — @coordinator was not woken (mention @coordinator or start with [done])",
  ]);

  assert.equal(
    store.wait({ member: "coordinator", since: store.head(), mentionsOnly: false }).status,
    "parked",
  );
  const wokenCoord = await store.postMessage({ member: "w1", text: "another update" });
  assert.deepEqual(wokenCoord.warnings, []);
});
