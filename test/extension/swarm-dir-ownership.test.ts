import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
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
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  await writeFile(path.join(harness.swarmDir, `owner.${dead}.json`), "");
  const claims = async (): Promise<string[]> =>
    (await readdir(harness.swarmDir)).filter((name) => name.startsWith("owner."));

  const next = await harness.start({ sessionId: harness.sessionId });

  assert.deepEqual(await claims(), [`owner.${process.pid}.json`]);
  await next.emit("session_shutdown", { reason: "reload" });
  assert.deepEqual(await claims(), []);
});

const claimant = async (agentDir: string, mode: string, removalDelay = 0) => {
  const child = spawn(
    process.execPath,
    [
      "--import",
      path.join(import.meta.dirname, "..", "devtools-resolve.mjs"),
      path.join(import.meta.dirname, "claim-child.ts"),
      agentDir,
      "s1",
      mode,
      `${removalDelay}`,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async (): Promise<string> => (await lines.next()).value ?? "exited";
  assert.equal(await next(), "ready");
  return { child, next, open: () => child.stdin.write("open\n") };
};

test("two processes taking over a dead process's claim never both win", async (t) => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-claim-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));

  const crashed = await claimant(agentDir, "crash");
  crashed.open();
  assert.equal(await crashed.next(), "won");
  await once(crashed.child, "exit");

  const contenders = await Promise.all([
    claimant(agentDir, "hold", 100),
    claimant(agentDir, "hold", 400),
  ]);
  t.after(() => {
    for (const { child } of contenders) child.kill();
  });
  for (const contender of contenders) contender.open();
  const results = await Promise.all(contenders.map((contender) => contender.next()));

  assert.ok(results.filter((result) => result === "won").length <= 1, results.join(" | "));
  for (const { child } of contenders) {
    child.stdin.end();
    if (child.exitCode === null) await once(child, "exit");
  }

  // Nothing the contenders left behind blocks the next open.
  const later = await claimant(agentDir, "crash");
  later.open();
  assert.equal(await later.next(), "won");
});

test("a session start that fails after the open gives the swarm directory back", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);

  const failed = await harness.start({ failToolRegistration: true, mode: "tui" });
  assert.match(JSON.stringify(failed.uiCalls.notify), /registration refused/);
  assert.deepEqual(
    (await readdir(harness.swarmDir)).filter((name) => name.startsWith("owner.")),
    [],
  );

  const next = await harness.start({ sessionId: harness.sessionId, mode: "tui" });
  assert.deepEqual(next.uiCalls.notify, []);
  await next.call("swarm", { action: "title", title: "Demo" });
  await next.emit("session_shutdown", { reason: "reload" });
});
