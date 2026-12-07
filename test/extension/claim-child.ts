// One process opening a swarm directory, for the ownership tests. Not a test file.
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const [agentDir = "", sessionId = "", mode = "", removalDelay = "0"] = process.argv.slice(2);

// Slows the removal of claim files, widening the gap between judging a claim stale and removing it.
const remove = fs.rm;
fs.rm = async (target, options) => {
  if (/owner[.\d]*\.json$/.test(String(target))) await sleep(Number(removalDelay));
  return remove(target, options);
};
syncBuiltinESMExports();
const { SwarmSession } = await import("../../src/extension/session.ts");

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
say("ready");
await once(process.stdin, "data");
try {
  await SwarmSession.open({
    agentDir,
    cwd: agentDir,
    sessionId,
    availableModels: () => [],
    allModels: () => [],
    scopedModels: () => [],
    coordinatorModel: null,
    setCoordinatorModel: async () => true,
    shutdownTimeoutMs: 100,
    notify: () => {},
    wakeCoordinator: () => {},
  });
  say("won");
} catch (error) {
  say(`refused ${error instanceof Error ? error.message : String(error)}`);
}
// "crash" leaves the claim behind; otherwise stay alive, holding it, until the parent is done.
if (mode === "crash") process.exit(0);
await once(process.stdin, "end");
process.exit(0);
