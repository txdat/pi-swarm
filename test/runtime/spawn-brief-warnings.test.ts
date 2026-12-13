import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { awaitSilentNotice, createSpawnHarness } from "./spawn-fixture.ts";

const MODEL = "faux/faux-1";

test("a batch add reports each brief's own receipt warnings beside its seq", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage("first done"),
    fauxAssistantMessage("takeover done"),
    fauxAssistantMessage("other done"),
  ]);
  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: MODEL,
    workspace: "inherit",
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");
  await harness.actions.kill("coordinator", "w1");

  const added = await harness.actions.add("coordinator", {
    name: "pair",
    brief: "audit",
    tasks: ["take over from @w1 please and loop in @ghost", "just work"],
    model: MODEL,
    workspace: "inherit",
  });

  // Note: actions.add requires non-empty brief at tool level; here verify brief: "shared" with tasks:
  assert.deepEqual(
    added.members.map((member) => ({
      name: member.name,
      briefWarnings: member.briefWarnings,
    })),
    [
      { name: "pair-1", briefWarnings: ["killed mention @w1", "unknown mention @ghost"] },
      { name: "pair-2", briefWarnings: [] },
    ],
  );
  // pair-1's silent-worker notice may land between the two briefs.
  const [first, second] = added.members;
  assert.equal(first?.briefSeq, 3);
  assert.ok((second?.briefSeq ?? 0) > 3, `pair-2 briefed at #${second?.briefSeq}`);
});
