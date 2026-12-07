import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createExtensionHarness } from "./fixture.ts";

test("a second open of a held swarm directory is refused and leaves the board untouched", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const first = await harness.start();
  await first.call("swarm", { action: "title", title: "Demo" });
  await first.call("post_message", { text: "mine" });
  const boardFile = path.join(harness.swarmDir, "board.jsonl");
  const board = await readFile(boardFile, "utf8");

  const second = await harness.start({ sessionId: harness.sessionId, mode: "tui" });

  assert.match(JSON.stringify(second.uiCalls.notify), /already open in process/);
  assert.equal(second.tools.has("swarm") && second.activeTools().includes("read_board"), false);
  await second.emit("session_shutdown", { reason: "quit" });
  assert.equal(await readFile(boardFile, "utf8"), board);
});

test("a claim left by a dead process is taken over and released on shutdown", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const first = await harness.start();
  await first.call("swarm", { action: "title", title: "Demo" });
  await first.emit("session_shutdown", { reason: "reload" });
  const owner = path.join(harness.swarmDir, "owner.json");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  await writeFile(owner, `${JSON.stringify({ pid: dead })}\n`);

  const next = await harness.start({ sessionId: harness.sessionId });

  assert.deepEqual(JSON.parse(await readFile(owner, "utf8")), { pid: process.pid });
  await next.emit("session_shutdown", { reason: "reload" });
  await assert.rejects(readFile(owner, "utf8"), { code: "ENOENT" });
});
