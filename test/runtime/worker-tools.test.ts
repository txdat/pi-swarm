import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createWorkerTools, type SwarmActionHandler } from "../../src/runtime/tools.ts";
import {
  awaitSilentNotice,
  createSpawnHarness,
  idle,
  readBoardFile,
  type SpawnHarness,
} from "./spawn-fixture.ts";

const boundTool = (harness: SpawnHarness, member: string, name: string): ToolDefinition => {
  const tool = (harness.tools.get(member) ?? []).find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`no ${name} tool for "${member}"`);
  return tool;
};

const callTool = async (
  harness: SpawnHarness,
  member: string,
  name: string,
  params: unknown,
): Promise<string> => {
  const output = await boundTool(harness, member, name).execute(
    undefined as never,
    params as never,
    undefined,
    undefined,
    undefined as never,
  );
  return output.content.map((block) => ("text" in block ? block.text : "")).join("");
};

test("a spawned session carries the bound swarm tools without role/channel parameters", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "hello from w1" })]),
    fauxAssistantMessage("posted"),
  ]);
  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  await session.waitForIdle();

  const tools = harness.tools.get("w1") ?? [];
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["swarm", "post_message", "read_board", "swarm_wait"],
  );

  const swarmProps = Object.keys(
    (boundTool(harness, "w1", "swarm").parameters as { properties: Record<string, unknown> })
      .properties,
  );
  assert.equal(swarmProps.includes("role"), false);
  assert.equal(swarmProps.includes("channels"), false);
  const postProps = Object.keys(
    (boundTool(harness, "w1", "post_message").parameters as { properties: Record<string, unknown> })
      .properties,
  );
  assert.deepEqual(postProps, ["text"]);
  const readProps = Object.keys(
    (boundTool(harness, "w1", "read_board").parameters as { properties: Record<string, unknown> })
      .properties,
  );
  assert.equal(readProps.includes("channel"), false);

  assert.match(session.systemPrompt, /<swarm_worker>/);
  assert.equal(session.systemPrompt.includes('"w1"'), false);

  const posts = await readBoardFile(harness.swarmDir);
  const fromWorker = posts.filter((post) => post.member === "w1");
  assert.equal(fromWorker.length, 1);
  assert.equal(fromWorker[0].text, "hello from w1");
});

test("two workers share a byte-identical system prompt while identity sits in each initial brief", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ready"), fauxAssistantMessage("ready too")]);
  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  await harness.actions.add("coordinator", {
    name: "w2",
    brief: "other work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await idle(harness, "w2");

  const s1 = harness.sessions.get("w1");
  const s2 = harness.sessions.get("w2");
  assert.ok(s1 !== undefined && s2 !== undefined);
  assert.ok(
    s1.systemPrompt.includes("automatically parked (mentions_only: true)"),
    s1.systemPrompt,
  );
  assert.ok(s1.systemPrompt.includes('"[done]"'), s1.systemPrompt);
  assert.equal(s1.systemPrompt.includes('"w1"'), false);
  assert.equal(s1.systemPrompt.includes(`inherit ${harness.repo}`), false);
  assert.equal(s1.systemPrompt, s2.systemPrompt);
  assert.deepEqual(
    s1.resourceLoader.getAppendSystemPrompt(),
    s2.resourceLoader.getAppendSystemPrompt(),
  );
  assert.equal(
    harness.prompts.get("w1")?.[0]?.text,
    `work\n\nYou are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}, brief: #1).`,
  );
  assert.equal(
    harness.prompts.get("w2")?.[0]?.text,
    `other work\n\nYou are "w2" (spawner: coordinator, workspace: inherit ${harness.repo}, brief: #3).`,
  );
});

test("tasks batch places shared brief before per-worker target and identity for prompt-cache prefix sharing", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("done a"), fauxAssistantMessage("done b")]);

  const shared = "Shared architecture spec and constraints for the whole batch.";
  await harness.actions.add("coordinator", {
    name: "slice",
    brief: shared,
    tasks: ["slice A", "slice B"],
    model: harness.models[0],
  });
  await idle(harness, "slice-1");
  await idle(harness, "slice-2");

  const p1 = harness.prompts.get("slice-1")?.[0]?.text ?? "";
  const p2 = harness.prompts.get("slice-2")?.[0]?.text ?? "";
  const expectedPrefix = `${shared}\n\nTarget: `;
  assert.ok(p1.startsWith(expectedPrefix), p1);
  assert.ok(p2.startsWith(expectedPrefix), p2);
  assert.equal(p1.slice(0, expectedPrefix.length), p2.slice(0, expectedPrefix.length));
  assert.match(
    p1,
    /\n\nTarget: slice A\n\nYou are "slice-1" \(spawner: coordinator, workspace: inherit .+, brief: #\d+\)\.$/,
  );
  assert.match(
    p2,
    /\n\nTarget: slice B\n\nYou are "slice-2" \(spawner: coordinator, workspace: inherit .+, brief: #\d+\)\.$/,
  );
});

test("tools return compact text outputs for post_message, read_board, swarm_wait, and swarm", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  // The worker parks itself, so no silent-worker notice lands among the posts below.
  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })])]);

  const addText = await callTool(harness, "coordinator", "swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
  });
  assert.equal(addText, `added w1 (#1, inherit:${harness.repo})`);
  await idle(harness, "w1");

  const postText = await callTool(harness, "coordinator", "post_message", {
    text: "two\nlines @ghost",
  });
  assert.equal(postText, "#2\nwarn: unknown mention @ghost");

  const readText = await callTool(harness, "w1", "read_board", {});
  assert.equal(
    readText,
    "head: 2 | cursor: 2\n#1 coordinator: @w1 work\n#2 coordinator: two\nlines @ghost",
  );

  const sinceText = await callTool(harness, "w1", "read_board", { since: 1 });
  assert.equal(sinceText, "head: 2 | cursor: 2\n#2 coordinator: two\nlines @ghost");

  const statusText = await callTool(harness, "coordinator", "swarm", { action: "status" });
  const readStatusText = await callTool(harness, "coordinator", "read_board", { status: true });
  assert.equal(statusText, readStatusText);
  assert.match(statusText, /^title: \(none\) \| killed: 0\nname +state +from +model +workspace/);
  assert.match(statusText, /coordinator +waiting +- +faux\/faux-1 +inherit:/);
  assert.match(statusText, /#2@\d{2}:\d{2} {2}-(?:\n|$)/);
  assert.match(statusText, /w1 {2}waiting .+? {2}\d+[smhd](?:\n|$)/);

  await harness.board.postMessage({ member: "coordinator", text: "@w1 ping" });
  const unread = await callTool(harness, "w1", "swarm_wait", { since: 2 });
  assert.equal(unread, "head: 3 | cursor: 3\n#3 coordinator: @w1 ping");

  const parked = await callTool(harness, "w1", "swarm_wait", { since: 3 });
  assert.equal(parked, "parked (since=3, mentions_only=true)");

  const clamped = await callTool(harness, "w1", "swarm_wait", { since: 99, mentions_only: false });
  assert.equal(
    clamped,
    "parked (since=3, mentions_only=false) — since clamped from 99 to board head 3",
  );

  // The cursor is at 3: an older since and an omitted since both park after it.
  const floored = await callTool(harness, "w1", "swarm_wait", { since: 1 });
  assert.equal(floored, "parked (since=3, mentions_only=true)");
  const resumed = await callTool(harness, "w1", "swarm_wait", {});
  assert.equal(resumed, "parked (since=3, mentions_only=true)");

  const scopedWait = await callTool(harness, "coordinator", "swarm_wait", {
    since: 3,
    from: ["w1"],
  });
  assert.equal(scopedWait, "parked (since=3, mentions_only=false, from=w1)");

  const addressedOnly = await callTool(harness, "w1", "read_board", {
    since: 0,
    addressed_only: true,
  });
  assert.equal(
    addressedOnly,
    "head: 3 | cursor: 3\n#1 coordinator: @w1 work\n#3 coordinator: @w1 ping",
  );

  const modelsText = await callTool(harness, "coordinator", "swarm", { action: "models" });
  assert.match(modelsText, /^current: faux\/faux-1\nfaux\/faux-1\nfaux\/faux-2$/);

  const titleText = await callTool(harness, "coordinator", "swarm", {
    action: "title",
    title: "Demo",
  });
  assert.equal(titleText, "title: Demo");

  const killText = await callTool(harness, "coordinator", "swarm", {
    action: "kill",
    name: "w1",
  });
  assert.equal(killText, "killed w1");
});

test("swarm(add) rejects missing or whitespace-only brief", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  await assert.rejects(
    callTool(harness, "coordinator", "swarm", { action: "add", name: "w1" }),
    /needs a non-empty brief/,
  );
  await assert.rejects(
    callTool(harness, "coordinator", "swarm", { action: "add", name: "w1", brief: "   " }),
    /needs a non-empty brief/,
  );
});

test("swarm(add) batch formats surviving members and failed entries without throwing on partial failure", async (t) => {
  const harness = await createSpawnHarness({
    beforeSession: (name) => {
      if (name === "pair-2") throw new Error("boom");
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);

  const text = await callTool(harness, "coordinator", "swarm", {
    action: "add",
    name: "pair",
    tasks: ["alpha", "beta"],
    brief: "run",
  });
  await idle(harness, "pair-1");

  assert.match(text, /^added pair-1 \(#1, inherit:/);
  assert.match(text, /\nfailed pair-2: worker "pair-2" could not start a session: boom$/);

  await assert.rejects(
    callTool(harness, "coordinator", "swarm", {
      action: "add",
      name: "pair",
      tasks: ["alpha"],
      brief: "retry",
    }),
    /already exists/,
  );

  const allFail = await createSpawnHarness({
    beforeSession: () => {
      throw new Error("all bad");
    },
  });
  t.after(allFail.cleanup);
  await assert.rejects(
    callTool(allFail, "coordinator", "swarm", {
      action: "add",
      name: "team",
      n: 2,
      brief: "run",
    }),
    /all bad/,
  );

  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let inGate = 0;
  const partialSkipped = await createSpawnHarness({
    maxLiveWorkers: 8,
    beforeSession: async (name) => {
      inGate += 1;
      if (inGate === 4) releaseGate();
      await gate;
      if (name === "pool-2") throw new Error("boom");
    },
  });
  t.after(partialSkipped.cleanup);
  partialSkipped.respond([
    fauxAssistantMessage("ok1"),
    fauxAssistantMessage("ok3"),
    fauxAssistantMessage("ok4"),
  ]);
  const skippedText = await callTool(partialSkipped, "coordinator", "swarm", {
    action: "add",
    name: "pool",
    n: 6,
    brief: "run",
  });
  for (const name of ["pool-1", "pool-3", "pool-4"]) {
    if (partialSkipped.runtime.isLive(name)) await idle(partialSkipped, name);
  }
  assert.match(skippedText, /added pool-1 \(#1, inherit:/);
  assert.match(skippedText, /added pool-3 \(#\d+, inherit\)/);
  assert.match(skippedText, /added pool-4 \(#\d+, inherit\)/);
  assert.doesNotMatch(skippedText, /added pool-[256]/);
  assert.match(skippedText, /failed pool-2: worker "pool-2" could not start a session: boom/);
  assert.match(skippedText, /skipped pool-5, pool-6 \(batch stopped after failure\)/);
});

test("read_board paginates across 3 pages using returned cursor without skipping", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  for (let seq = 1; seq <= 7; seq += 1) {
    await harness.board.postMessage({ member: "coordinator", text: `post-${seq}` });
  }

  const p1 = await callTool(harness, "coordinator", "read_board", { since: 0, limit: 3 });
  assert.equal(
    p1,
    "head: 7 | cursor: 3\n#1 coordinator: post-1\n#2 coordinator: post-2\n#3 coordinator: post-3",
  );

  const p2 = await callTool(harness, "coordinator", "read_board", { since: 3, limit: 3 });
  assert.equal(
    p2,
    "head: 7 | cursor: 6\n#4 coordinator: post-4\n#5 coordinator: post-5\n#6 coordinator: post-6",
  );

  const p3 = await callTool(harness, "coordinator", "read_board", { since: 6, limit: 3 });
  assert.equal(p3, "head: 7 | cursor: 7\n#7 coordinator: post-7");

  const p4 = await callTool(harness, "coordinator", "read_board", { since: 7, limit: 3 });
  assert.equal(p4, "head: 7\n(no posts)");
});

test("status table keeps compact 2-space format and includes spawner/depth lineage", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok1"), fauxAssistantMessage("ok2")]);

  await harness.actions.add("coordinator", {
    name: "worker-alpha",
    brief: "top",
    model: "faux/faux-1",
  });
  await idle(harness, "worker-alpha");
  await harness.actions.add("worker-alpha", {
    name: "h1",
    brief: "sub",
    model: "faux/faux-1",
  });
  await idle(harness, "h1");

  const table = await callTool(harness, "coordinator", "swarm", { action: "status" });
  const lines = table.split("\n");
  assert.equal(lines.length, 5);
  assert.equal(lines[1], "name  state  from  model  workspace  park  read  lastPost  active");
  assert.match(lines[2], /^coordinator {2}waiting {2}- {2}faux\/faux-1 {2}inherit:.+ {2}-$/);
  assert.match(
    lines[3],
    /^worker-alpha {2}waiting {2}coordinator\(d1\) {2}faux\/faux-1 {2}inherit:.+ {2}\d+[smhd]$/,
  );
  assert.match(
    lines[4],
    /^h1 {2}waiting {2}worker-alpha\(d2\) {2}faux\/faux-1 {2}inherit:.+ {2}\d+[smhd]$/,
  );
});

test("swarm_wait formats omission notice and post_message moves an over-limit post to a note", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  for (let seq = 1; seq <= 30; seq += 1) {
    await harness.board.postMessage({ member: "w1", text: `m${seq}` });
  }

  const waited = await callTool(harness, "coordinator", "swarm_wait", {
    since: 0,
    mentions_only: false,
  });
  assert.match(waited, /^head: 30 \| cursor: 30\n#6 w1: m6/);
  assert.match(
    waited,
    /\(5 older matching posts omitted; use read_board with since < 6 if needed\)$/,
  );

  const longOut = await callTool(harness, "coordinator", "post_message", {
    text: "x".repeat(2500),
  });
  assert.equal(longOut, "#31");
  assert.equal(
    harness.board.post(31)?.text,
    `(no addressee) read ${path.join(harness.swarmDir, "notes", "31.md")}`,
  );
});

test("worker session options pin tools when workerExtensions is none and pass thinkingLevel", async (t) => {
  const { resolveWorkerTools } = await import("../../src/runtime/worker-session.ts");
  const { createSpawnHarness: makeHarness } = await import("./spawn-fixture.ts");

  assert.deepEqual(
    resolveWorkerTools({ getDefaultTools: () => ["read", "powershell", "edit", "write"] }, "win32"),
    ["read", "powershell", "edit", "write", "post_message", "read_board", "swarm_wait", "swarm"],
  );
  assert.deepEqual(resolveWorkerTools({ getDefaultTools: () => undefined }, "win32"), [
    "read",
    "bash",
    "powershell",
    "edit",
    "write",
    "post_message",
    "read_board",
    "swarm_wait",
    "swarm",
  ]);

  const noneHarness = await makeHarness({ workerExtensions: "none" });
  t.after(noneHarness.cleanup);
  noneHarness.respond([fauxAssistantMessage("ok")]);
  await noneHarness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
  });
  await idle(noneHarness, "w1");
  assert.deepEqual(noneHarness.options.get("w1")?.tools, resolveWorkerTools(undefined, "linux"));

  const loadHarness = await makeHarness({ workerExtensions: "load" });
  t.after(loadHarness.cleanup);
  loadHarness.respond([fauxAssistantMessage("ok")]);
  await loadHarness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
  });
  await idle(loadHarness, "w1");
  assert.equal(loadHarness.options.get("w1")?.tools, undefined);

  const emptyListHarness = await makeHarness({ workerExtensions: [] });
  t.after(emptyListHarness.cleanup);
  emptyListHarness.respond([fauxAssistantMessage("ok")]);
  await emptyListHarness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
  });
  await idle(emptyListHarness, "w1");
  assert.deepEqual(
    emptyListHarness.options.get("w1")?.tools,
    resolveWorkerTools(undefined, "linux"),
  );

  const selectiveHarness = await makeHarness({ workerExtensions: ["/opt/ext.js"] });
  t.after(selectiveHarness.cleanup);
  selectiveHarness.respond([fauxAssistantMessage("ok")]);
  await selectiveHarness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
  });
  await idle(selectiveHarness, "w1");
  assert.equal(selectiveHarness.options.get("w1")?.tools, undefined);
});

test("post_message terminates only a worker's warning-free [done] post", async () => {
  const postTool = (caller: string, warnings: string[] = []) => {
    const actions = {
      post: async () => ({ seq: 7, mentions: [], warnings }),
    } as unknown as SwarmActionHandler;
    const tool = createWorkerTools({ caller, actions }).find(
      (entry) => entry.name === "post_message",
    );
    assert.ok(tool !== undefined);
    return tool;
  };
  const run = async (caller: string, text: string, warnings: string[] = []) => {
    const result = await postTool(caller, warnings).execute(
      "call",
      { text },
      undefined,
      undefined,
      undefined as never,
    );
    return {
      text: result.content.map((block) => ("text" in block ? block.text : "")).join(""),
      terminate: result.terminate === true,
    };
  };

  assert.deepEqual(await run("w1", "[done] finished"), { text: "#7", terminate: true });
  assert.deepEqual(await run("w1", "progress update"), { text: "#7", terminate: false });
  assert.deepEqual(await run("coordinator", "[done] shipped"), { text: "#7", terminate: false });
  assert.deepEqual(await run("monitor", "[done] alert"), { text: "#7", terminate: false });
  assert.deepEqual(await run("monitor-1", "[done] alert"), { text: "#7", terminate: false });
  assert.deepEqual(await run("w1", "[done] @ghost", ["unknown mention @ghost"]), {
    text: "#7\nwarn: unknown mention @ghost",
    terminate: false,
  });
});

test("swarm(kill) warns about the helpers the killed member leaves running", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "lead",
    model: harness.models[0],
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await harness.actions.add("w1", { name: "h1", brief: "help" });
  await harness.sessions.get("h1")?.waitForIdle();

  const out = await callTool(harness, "coordinator", "swarm", { action: "kill", name: "w1" });
  assert.match(out, /warn: w1 left helpers h1 \(kill them by name\)/);
});

test("swarm(kill) names a stopped helper too, since it still blocks the name", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage("ok"),
    fauxAssistantMessage("ok"),
    fauxAssistantMessage("ok"),
  ]);
  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "lead",
    model: harness.models[0],
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await harness.actions.add("w1", { name: "h1", brief: "help" });
  await harness.actions.add("w1", { name: "h2", brief: "help" });
  await harness.sessions.get("h1")?.waitForIdle();
  await harness.sessions.get("h2")?.waitForIdle();
  await harness.roster.update("h2", { status: "stopped" });

  const out = await callTool(harness, "coordinator", "swarm", { action: "kill", name: "w1" });
  assert.match(out, /warn: w1 left helpers h1, h2 \(kill them by name\)/);
});

test("read_board prints the posts followed by a cap notice", async () => {
  const actions = {
    read: () => ({
      kind: "posts" as const,
      head: 3,
      cursor: 1,
      posts: [{ seq: 1, ts: "", member: "w1", text: "hi", mentions: [] }],
      notice: "(capped)",
    }),
  } as unknown as SwarmActionHandler;
  const readBoard = createWorkerTools({ caller: "coordinator", actions }).find(
    (tool) => tool.name === "read_board",
  );
  assert.ok(readBoard !== undefined);
  const result = await readBoard.execute("call", {}, undefined, undefined, undefined as never);
  assert.deepEqual(result.content, [
    { type: "text", text: "head: 3 | cursor: 1\n#1 w1: hi\n(capped)" },
  ]);
});

test("read_board delivers an addressed note whole once, then shows its stub on a re-read", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const report = `@coordinator ${"q".repeat(3000)} tail-marker`;
  await harness.board.postMessage({ member: "w1", text: report });

  const first = await callTool(harness, "coordinator", "read_board", { since: 0 });
  assert.ok(first.includes(`#1 w1: ${report}`));
  const again = await callTool(harness, "coordinator", "read_board", { since: 0 });
  assert.match(again, /#1 w1: @coordinator read \S+1\.md$/m);
  assert.ok(!again.includes("tail-marker"));
});
