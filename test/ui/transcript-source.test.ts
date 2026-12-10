import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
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
