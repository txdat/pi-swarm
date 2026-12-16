import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  formatChars,
  MAX_DELIVERED_POST_CHARS,
  MAX_DELIVERED_TOTAL_CHARS,
  MAX_POST_CHARS,
} from "../../src/board/board-store.ts";

// Prompts and tool descriptions print these caps from the constants; the static docs cannot, so a
// changed cap fails here until they are updated too.
const root = new URL("../../", import.meta.url);
const doc = (file: string) => readFile(new URL(file, root), "utf8");

test("the static docs state the current post and delivery caps", async () => {
  const skill = await doc("skills/swarm/SKILL.md");
  assert.ok(skill.includes(`cap \`${formatChars(MAX_POST_CHARS)}\` chars`));
  assert.ok(skill.includes(`up to ${formatChars(MAX_DELIVERED_POST_CHARS)} chars`));

  const agents = await doc("AGENTS.md");
  assert.ok(agents.includes(`(${formatChars(MAX_POST_CHARS)}-char cap;`));
  assert.ok(
    agents.includes(
      `≤ ${formatChars(MAX_DELIVERED_POST_CHARS)} chars, within ${formatChars(MAX_DELIVERED_TOTAL_CHARS)} chars per delivery`,
    ),
  );

  const architecture = await doc("docs/architecture/0_pi-swarm-extension.html");
  for (const [name, value] of [
    ["MAX_POST_CHARS", MAX_POST_CHARS],
    ["MAX_DELIVERED_POST_CHARS", MAX_DELIVERED_POST_CHARS],
    ["MAX_DELIVERED_TOTAL_CHARS", MAX_DELIVERED_TOTAL_CHARS],
  ] as const) {
    assert.ok(architecture.includes(`${name} = ${value}`), name);
  }
});
