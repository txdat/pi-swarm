import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { createCoordinatorTools } from "../../src/extension/index.ts";
import { addWorker, createSpawnHarness, idle } from "./spawn-fixture.ts";

test("a worker forked from the coordinator keeps the inherited prefix without tool redeclarations (F52)", async (t) => {
  let coordinatorFile: string | undefined;
  const harness = await createSpawnHarness({
    coordinatorSessionFile: () => coordinatorFile,
  });
  t.after(harness.cleanup);

  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(harness.agentDir, "auth.json"),
    modelsPath: path.join(harness.agentDir, "models.json"),
  });
  modelRuntime.registerNativeProvider(harness.faux.provider);
  await modelRuntime.setRuntimeApiKey(harness.faux.provider.id, "test");

  const manager = SessionManager.create(harness.repo, harness.sessionDir);
  coordinatorFile = manager.getSessionFile();
  assert.ok(typeof coordinatorFile === "string");

  const { session: coordinator } = await createAgentSession({
    cwd: harness.repo,
    agentDir: harness.agentDir,
    model: harness.faux.getModel(),
    modelRuntime,
    sessionManager: manager,
    customTools: createCoordinatorTools(harness.actions, () => undefined),
  });
  try {
    harness.respond([fauxAssistantMessage("coordinator plan")]);
    await coordinator.prompt("plan the work");
    await coordinator.waitForIdle();

    const captured: TranscriptContext[] = [];
    harness.respond([
      (context) => {
        captured.push(context);
        return fauxAssistantMessage("worker continues");
      },
    ]);
    await addWorker(harness, { name: "w1", brief: "continue the work", fork: "coordinator" });
    await idle(harness, "w1");

    const request = captured[0];
    assert.ok(request !== undefined, "the forked worker made no request");
    const systems = request.messages.filter((message) => message.role === "system");
    assert.ok(systems.length >= 2, "the fork recorded no system prompt patch");
    const declared = new Set<string>();
    for (const [index, message] of systems.entries()) {
      const added = message.toolsAdded ?? [];
      const removed = message.toolsRemoved ?? [];
      if (index > 0) {
        assert.deepEqual(
          removed.map((tool) => tool.name),
          [],
          `system message ${index} removes tools`,
        );
      }
      for (const tool of added) {
        assert.equal(
          declared.has(tool.name),
          false,
          `tool "${tool.name}" is redeclared in system message ${index}`,
        );
        declared.add(tool.name);
      }
    }
  } finally {
    await coordinator.dispose();
  }
});
