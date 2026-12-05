import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { transcriptText, waitFor } from "../runtime/spawn-fixture.ts";
import { createExtensionHarness, type ExtensionInstance, toolResult } from "./fixture.ts";

interface Receipt {
  seq: number;
  mentions: string[];
  warnings: string[];
}

interface StatusRow {
  name: string;
  state: string;
  parkedOn: number | null;
}

/** One member's row, as `swarm({ action: "status" })` reports it. */
const statusRow = async (instance: ExtensionInstance, name: string): Promise<StatusRow> => {
  const status = toolResult<{ members: StatusRow[] }>(
    await instance.call("swarm", { action: "status" }),
  );
  const found = status.members.find((row) => row.name === name);
  if (found === undefined) throw new Error(`no status row for "${name}"`);
  return found;
};

test("a mention revives a worker suspended for idling", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage("the first turn is done"),
    fauxAssistantMessage("back on the plan"),
  ]);
  const instance = await harness.start({ idleTimeoutMs: 20 });

  const added = toolResult<{ members: { name: string }[] }>(
    await instance.call("swarm", {
      action: "add",
      name: "w1",
      brief: "remember the plan",
      model: harness.modelRef,
    }),
  );
  assert.deepEqual(
    added.members.map((member) => member.name),
    ["w1"],
  );
  await waitFor(
    () => statusRow(instance, "w1"),
    (row) => row.state === "stopped",
    "the suspended row",
  );

  const receipt = toolResult<Receipt>(
    await instance.call("post_message", { text: "@w1 resume the plan" }),
  );
  assert.deepEqual(receipt, { seq: 2, mentions: ["w1"], warnings: [] });

  await waitFor(
    () => harness.sessionsFor("w1").length,
    (count) => count === 2,
    "the revived session",
  );
  const [first, revived] = harness.sessionsFor("w1");
  assert.equal(revived.sessionFile, first.sessionFile);
  // The conversation continues where the suspended session left it. A prompt's own user message is
  // appended once its run starts, so the transcript is the effect to wait for, not the dispatch.
  await waitFor(
    () => transcriptText(revived, "user"),
    (lines) => lines.length === 2,
    "the wake in the revived transcript",
  );
  assert.deepEqual(transcriptText(revived, "user"), [
    "remember the plan",
    "#2 coordinator in main: @w1 resume the plan",
  ]);
  assert.deepEqual(transcriptText(revived, "assistant"), [
    "the first turn is done",
    "back on the plan",
  ]);
  const dispatched = harness.prompts.get("w1") ?? [];
  const wake = dispatched.at(-1);
  assert.ok(wake !== undefined);
  assert.equal(wake.text, "#2 coordinator in main: @w1 resume the plan");
  assert.equal((wake.options as { expandPromptTemplates?: boolean }).expandPromptTemplates, false);

  const settled = await waitFor(
    () => statusRow(instance, "w1"),
    (row) => row.state === "waiting" && row.parkedOn === null,
    "the revived row",
  );
  assert.equal(settled.parkedOn, null);
});

test("the README documents the idle timeout and its never default", async () => {
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const section = readme.split("## Configuration")[1]?.split("\n## ")[0] ?? "";
  assert.notEqual(section, "");

  // One Configuration bullet per setting, its wrapped lines folded in, so a bullet's whole text is
  // what the assertions below read.
  const bullets: string[] = [];
  for (const line of section.split("\n")) {
    if (line.startsWith("- ")) bullets.push(line);
    else if (/^\s+\S/.test(line) && bullets.length > 0) {
      bullets[bullets.length - 1] = `${bullets[bullets.length - 1]} ${line.trim()}`;
    }
  }

  const idle = bullets.filter((bullet) => bullet.includes("`idleTimeoutMs`"));
  assert.equal(idle.length, 1, `expected one idleTimeoutMs bullet, got ${JSON.stringify(idle)}`);
  const stated = idle[0];
  assert.match(stated, /millisecond/i);
  assert.match(stated, /non-negative integer/i);
  assert.match(stated, /never/i);
  assert.match(stated, /`0`/);
  assert.match(stated, /stopped/i);
  assert.match(stated, /mention/i);
  assert.match(stated, /monitor/i);

  const example = section.split("```json")[1]?.split("```")[0] ?? "";
  assert.match(example, /"idleTimeoutMs"/);

  for (const setting of ["maxLiveWorkers", "shutdownTimeoutMs", "workerExtensions"]) {
    assert.ok(
      bullets.some((bullet) => bullet.includes(`\`${setting}\``)),
      `the ${setting} bullet is missing`,
    );
  }
  assert.ok(
    bullets.some((bullet) => bullet.includes("`watchdog.intervalMs`")),
    "the watchdog.intervalMs bullet is missing",
  );
});
