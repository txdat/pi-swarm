import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  parseSessionEntries,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { TranscriptFileReader } from "../../src/ui/transcript-source.ts";

const textOf = (message: { role: string; content?: unknown }): string => {
  const content = message.content;
  if (typeof content === "string") return `${message.role} ${content}`;
  const blocks = content as { type: string; text?: string }[];
  return `${message.role} ${blocks.map((block) => block.text ?? "").join("")}`;
};

test("a saved file draws its active branch without being written, skips a partial line, and caches by mtime and size", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  const hiId = manager.appendMessage(fauxAssistantMessage("hi"));
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);
  await appendFile(file, '{"type":"message","id":"x');
  const bytes = await readFile(file);
  const before = (await stat(file)).mtimeMs;

  const reader = new TranscriptFileReader();
  const first = await reader.read(file);
  const second = await reader.read(file);
  assert.equal(first.kind, "messages");
  assert.deepEqual(first.kind === "messages" ? first.messages.map(textOf) : [], [
    "user hello",
    "assistant hi",
  ]);
  assert.equal(second, first);
  assert.deepEqual(await readFile(file), bytes);
  assert.equal((await stat(file)).mtimeMs, before);

  const entry = (id: string, parentId: string, message: unknown): string =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message,
    });
  const partial = JSON.parse(
    entry("xpartial", hiId, fauxAssistantMessage("partial done")),
  ) as Record<string, unknown>;
  partial.id = "x";
  const rest = JSON.stringify(partial).slice('{"type":"message","id":"x'.length);
  await appendFile(file, `${rest}\n`);
  await appendFile(file, `${entry("y", "x", fauxAssistantMessage("bye"))}\n`);

  const third = await reader.read(file);
  assert.notEqual(third, first);
  assert.deepEqual(third.kind === "messages" ? third.messages.map(textOf) : [], [
    "user hello",
    "assistant hi",
    "assistant partial done",
    "assistant bye",
  ]);
});

test("a saved file keeps only the last 200 messages and counts the earlier ones", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, dir);
  for (let index = 0; index < 205; index += 1) {
    manager.appendMessage({ role: "user", content: `m${index}`, timestamp: Date.now() });
  }
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);

  const result = await new TranscriptFileReader().read(file);
  assert.equal(result.kind, "messages");
  if (result.kind !== "messages") return;
  assert.equal(result.hidden, 5);
  assert.equal(result.messages.length, 200);
  assert.equal(textOf(result.messages[0] as never), "user m5");
  assert.equal(textOf(result.messages[199] as never), "user m204");
});

/** A saved session of `count` ~2 KB user messages; returns the manager and each entry id. */
const bigSession = (dir: string) => {
  const manager = SessionManager.create(dir, dir);
  const add = (count: number, prefix: string): string[] =>
    Array.from({ length: count }, (_, index) =>
      manager.appendMessage({
        role: "user",
        content: `${prefix}${index} ${"x".repeat(2000)}`,
        timestamp: Date.now(),
      }),
    );
  return { manager, add };
};

/** What Pi itself builds from the whole file: the reference a partial read must match. */
const wholeFile = async (file: string) =>
  buildSessionContext(
    parseSessionEntries(await readFile(file, "utf8")).filter((entry) => entry.type !== "session"),
  ).messages;

test("a large saved file is read from its end: the newest 200 messages match a whole-file read and the earlier count is unknown", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { manager, add } = bigSession(dir);
  add(400, "m");
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);

  const result = await new TranscriptFileReader().read(file);
  assert.equal(result.kind, "messages");
  if (result.kind !== "messages") return;
  assert.equal(result.hidden, undefined);
  assert.deepEqual(result.messages, (await wholeFile(file)).slice(-200));
});

test("a compaction whose kept messages lie in the read end gives the exact whole-file result and count", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { manager, add } = bigSession(dir);
  const ids = add(400, "m");
  manager.appendCompaction("Squashed", ids[390] ?? null, 1000);
  add(10, "after");
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);

  const result = await new TranscriptFileReader().read(file);
  assert.equal(result.kind, "messages");
  if (result.kind !== "messages") return;
  const whole = await wholeFile(file);
  assert.equal(whole.length, 21);
  assert.equal(result.hidden, 0);
  assert.deepEqual(result.messages, whole);
});

test("a compaction whose kept messages start above the read end widens the read until it reaches them", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { manager, add } = bigSession(dir);
  const ids = add(150, "m");
  manager.appendCompaction("Squashed", ids[10] ?? null, 1000);
  add(100, "after");
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);

  const result = await new TranscriptFileReader().read(file);
  assert.equal(result.kind, "messages");
  if (result.kind !== "messages") return;
  const whole = await wholeFile(file);
  assert.equal(whole.length, 241);
  assert.equal(result.hidden, 41);
  assert.deepEqual(result.messages, whole.slice(-200));
});

test("a saved file whose entries link in a cycle is reported at once, small or large (F46)", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-cycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = (id: string, parentId: string | null) =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: new Date(0).toISOString(),
      message: { role: "user", content: "x".repeat(200), timestamp: 0 },
    });
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "s",
    timestamp: new Date(0).toISOString(),
    cwd: dir,
  });

  for (const count of [3, 2000]) {
    const lines = [header];
    for (let index = 0; index < count; index += 1) {
      lines.push(entry(`m${index}`, index === 0 ? null : `m${index - 1}`));
    }
    lines.push(entry("a", "b"), entry("b", "a"));
    const file = path.join(dir, `cycle-${count}.jsonl`);
    await appendFile(file, `${lines.join("\n")}\n`);

    const started = performance.now();
    const result = await new TranscriptFileReader().read(file);
    assert.ok(performance.now() - started < 500, `${count} entries took too long`);
    assert.equal(result.kind, "empty");
    assert.match(result.kind === "empty" ? result.reason : "", /cycle/);
  }
});
