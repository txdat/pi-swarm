import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createExtensionHarness } from "./fixture.ts";

/** One file of the repository, read from this test's own location so no cwd is involved. */
const readRepoFile = (relative: string): Promise<string> =>
  readFile(new URL(`../../${relative}`, import.meta.url), "utf8");

/** The `description:` line of a skill's front matter. */
const descriptionLine = (skill: string): string => {
  const line = skill.split("\n").find((entry) => entry.startsWith("description:"));
  assert.ok(line !== undefined, "the skill has no description line");
  return line;
};

/** Everything after a skill's closing front-matter fence. */
const skillBody = (skill: string): string => {
  const lines = skill.split("\n");
  const open = lines.indexOf("---");
  const close = lines.indexOf("---", open + 1);
  assert.ok(open >= 0 && close > open, "the skill has no front matter");
  return lines.slice(close + 1).join("\n");
};

/** The text between two anchors of the architecture document. */
const between = (document: string, from: string, to: string): string => {
  const start = document.indexOf(from);
  const end = document.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `the document has no ${from}..${to} range`);
  return document.slice(start, end);
};

/** One bullet of the architecture document, from its marker to the closing list item. */
const bullet = (document: string, marker: string): string => {
  const start = document.indexOf(marker);
  assert.ok(start >= 0, `the document has no ${marker}`);
  const end = document.indexOf("</li>", start);
  assert.ok(end > start, `the bullet ${marker} is not closed`);
  return document.slice(start, end);
};

test("the `swarm` schema declares no role, and a role argument is not honored", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
  const instance = await harness.start();
  const swarm = instance.tools.get("swarm");
  assert.ok(swarm !== undefined, "the swarm tool is not registered");

  const properties = (swarm.parameters as unknown as { properties: Record<string, unknown> })
    .properties;
  assert.deepEqual(Object.keys(properties).sort(), [
    "action",
    "all",
    "brief",
    "channels",
    "fork",
    "model",
    "n",
    "name",
    "tasks",
    "title",
    "workspace",
  ]);

  // A caller that still sends `role` gets a member whose role its name decides: `w9` stays a
  // worker, and only the name `monitor` makes a monitor.
  await instance.call("swarm", { action: "add", name: "w9", role: "monitor", brief: "help" });
  await harness.sessionFor("w9").waitForIdle();
  await instance.call("swarm", { action: "add", name: "monitor", brief: "watch" });
  await harness.sessionFor("monitor").waitForIdle();

  const status = JSON.parse(
    (await instance.call("swarm", { action: "status" })).content[0].text,
  ) as { members: { name: string; role: string }[] };
  const roleOf = (name: string): string | undefined =>
    status.members.find((row) => row.name === name)?.role;
  assert.equal(roleOf("w9"), "worker");
  assert.equal(roleOf("monitor"), "monitor");
});

test("the coordinator-facing prose names the rule", async (t) => {
  const skill = await readRepoFile("skills/swarm-monitor/SKILL.md");
  const description = descriptionLine(skill);
  const body = skillBody(skill);

  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "json" });
  const toolDescription = instance.tools.get("swarm")?.description ?? "";

  // The guidance `/swarm` injects on the coordinator's next turn, read the way the extension
  // hands it over.
  await instance.command("swarm");
  const start = (await instance.emit("before_agent_start", {
    messageType: "user",
    prompt: "hello",
  })) as { message?: { content?: unknown } } | undefined;
  const guidance = String(start?.message?.content ?? "");
  assert.ok(guidance !== "", "the guidance is empty");

  // Every one of the three states how a monitor is spawned: by naming it.
  for (const [label, text] of [
    ["the skill description", description],
    ["the skill body", body],
    ["the tool description", toolDescription],
    ["the coordinator guidance", guidance],
  ] as const) {
    assert.match(text, /monitor-<N>/, `${label} names no monitor-<N> rule`);
  }

  // The removed argument is prescribed nowhere, and the guidance names no `role` token at all.
  for (const [label, text] of [
    ["the skill description", description],
    ["the skill body", body],
    ["the coordinator guidance", guidance],
  ] as const) {
    assert.equal(text.includes('role: "monitor"'), false, `${label} still prescribes a role`);
  }
  assert.equal(guidance.includes("role"), false, guidance);
});

test("the contract and AGENTS.md describe the rule", async () => {
  const document = await readRepoFile("docs/architecture/0_pi-swarm-extension.html");
  const agents = await readRepoFile("AGENTS.md");

  const toolSchema = bullet(document, "<strong>Tool Schema:</strong>");
  const authorization = bullet(document, "<strong>Authorization:</strong>");
  const dc3 = between(document, 'id="DC-3"', 'id="DC-4"');
  const ct4 = between(document, 'id="CT-4"', 'id="DC-1"');

  // Both CT-2 bullets describe the member by the name that makes it a monitor, and neither keeps
  // the removed parameter or its defaults.
  assert.match(toolSchema, /monitor-&lt;N&gt;/, "the tool-schema bullet names no monitor rule");
  assert.equal(toolSchema.includes("role"), false, toolSchema);
  assert.match(authorization, /monitor-&lt;N&gt;/, "the authorization bullet names no rule");
  assert.equal(authorization.includes("role"), false, authorization);

  assert.equal(dc3.includes("<code>role</code>"), false, dc3);
  assert.match(ct4, /monitor-&lt;N&gt;/, "the stall-monitor bullet names no monitor rule");
  assert.equal(ct4.includes('role: "monitor"'), false, ct4);

  assert.equal(agents.includes("role"), false, agents);
});
