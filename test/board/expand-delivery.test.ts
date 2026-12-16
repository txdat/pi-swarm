import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  formatPostLine,
  formatWake,
  MAX_DELIVERED_POST_CHARS,
  MAX_DELIVERED_TOTAL_CHARS,
  MAX_POST_CHARS,
} from "../../src/board/board-store.ts";
import { coordinator, createBoardFixture, member, readLines } from "./fixture.ts";

const long = (label: string, size = MAX_POST_CHARS + 500): string =>
  `${label} ${"x".repeat(size)} end-${label}`;

test("a note is expanded for the member it names, and only as a copy", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w1"), member("w2")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  const text = long("@w1");
  await store.postMessage({ member: "coordinator", text });
  const stored = store.post(1);
  assert.ok(stored !== undefined);

  const [mine] = store.expandForDelivery("w1", [stored]);
  assert.equal(mine.body, text);
  assert.equal(formatPostLine(mine), `#1 coordinator: ${text}`);
  assert.equal(stored.body, undefined);
  assert.match(stored.text, /^@w1 read /);
  const [line] = await readLines(fx.boardFile);
  assert.equal(line.body, undefined);
  assert.equal(line.noteChars, text.length);

  // A stub from a board written before `noteChars` existed is never read.
  const { noteChars: _, ...legacy } = stored;
  assert.equal(store.expandForDelivery("w1", [legacy])[0], legacy);

  // A member the post does not name keeps the stub.
  assert.equal(store.expandForDelivery("w2", [stored])[0], stored);
});

test("@all and @<prefix> posts and the poster's own post stay stubs", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("w-1"), member("w-2"), member("other")],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  await store.postMessage({ member: "coordinator", text: long("@all") });
  await store.postMessage({ member: "coordinator", text: long("@w") });
  await store.postMessage({ member: "w-1", text: long("@coordinator") });

  for (const seq of [1, 2]) {
    const post = store.post(seq);
    assert.ok(post !== undefined);
    assert.equal(store.expandForDelivery("w-1", [post])[0], post);
    assert.equal(store.expandForDelivery("w-2", [post])[0], post);
  }
  const own = store.post(3);
  assert.ok(own !== undefined);
  assert.equal(store.expandForDelivery("w-1", [own])[0], own);
  assert.equal(store.expandForDelivery("coordinator", [own])[0].body, long("@coordinator"));
});

test("a worker's [done] note expands for its spawner, then for the coordinator once it is killed", async (t) => {
  const fx = await createBoardFixture({
    members: [coordinator(), member("lead"), member("w1", { spawner: "lead", depth: 2 })],
  });
  t.after(fx.cleanup);
  const store = await fx.open();
  const text = long("[done]");
  await store.postMessage({ member: "w1", text });
  const post = store.post(1);
  assert.ok(post !== undefined);

  assert.equal(store.expandForDelivery("lead", [post])[0].body, text);
  assert.equal(store.expandForDelivery("coordinator", [post])[0], post);
  const lead = fx.members.find((candidate) => candidate.name === "lead");
  assert.ok(lead !== undefined);
  lead.state = "killed";
  assert.equal(store.expandForDelivery("coordinator", [post])[0].body, text);
});

test("a note over the per-post cap, or past the total budget, stays a stub", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  const fits = MAX_DELIVERED_POST_CHARS - 20;
  await store.postMessage({ member: "coordinator", text: long("@w1", MAX_DELIVERED_POST_CHARS) });
  await store.postMessage({ member: "coordinator", text: long("@w1", fits) });
  await store.postMessage({ member: "coordinator", text: long("@w1", fits) });
  await store.postMessage({ member: "coordinator", text: long("@w1", fits) });
  const posts = [1, 2, 3, 4].map((seq) => store.post(seq));
  assert.ok(posts.every((post) => post !== undefined));

  const out = store.expandForDelivery("w1", posts as never);
  assert.equal(out[0], posts[0], "over the per-post cap");
  assert.ok(out[1].body !== undefined);
  assert.ok(out[2].body !== undefined);
  assert.equal(out[3], posts[3], "past the total budget");
  const used = out.reduce((sum, post) => sum + (post.body?.length ?? 0), 0);
  assert.ok(used <= MAX_DELIVERED_TOTAL_CHARS);
});

test("a multibyte note within the cap expands; a missing or foreign note stays a stub", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  const vietnamese = `@w1 ${"ắ".repeat(MAX_DELIVERED_POST_CHARS - 10)}`;
  await store.postMessage({ member: "coordinator", text: vietnamese });
  await store.postMessage({ member: "coordinator", text: long("@w1") });
  await store.postMessage({ member: "coordinator", text: "@w1 short" });
  const [first, second, third] = [1, 2, 3].map((seq) => store.post(seq));
  assert.ok(first !== undefined && second !== undefined && third !== undefined);

  assert.equal(store.expandForDelivery("w1", [first])[0].body, vietnamese);
  await rm(path.join(fx.swarmDir, "notes", "2.md"));
  assert.equal(store.expandForDelivery("w1", [second])[0], second);
  // A normal post is never read from a stale note that shares its seq.
  await writeFile(path.join(fx.swarmDir, "notes", "3.md"), "stale");
  assert.equal(store.expandForDelivery("w1", [third])[0], third);
});

test("formatWake renders the expanded text but returns the stored posts", async (t) => {
  const fx = await createBoardFixture({ members: [coordinator(), member("w1")] });
  t.after(fx.cleanup);
  const store = await fx.open();
  const text = long("@w1");
  await store.postMessage({ member: "coordinator", text });
  const post = store.post(1);
  assert.ok(post !== undefined);

  const wake = formatWake([post], 0, (kept) => store.expandForDelivery("w1", kept));
  assert.equal(wake.content, `#1 coordinator: ${text}`);
  assert.deepEqual(wake.posts, [post]);
  assert.equal(formatWake([post]).content, formatPostLine(post));
});
