import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { SwarmPanel } from "../../src/ui/panel.ts";
import { transcriptText } from "../runtime/spawn-fixture.ts";
import {
  boardLine,
  coordinator,
  createExtensionHarness,
  type ExtensionInstance,
  member,
  toolResult,
  writeRoster,
} from "./fixture.ts";

interface BoardRow {
  name: string;
  state: string;
  model: string | null;
  readSeq: number;
  parkedOn: number | null;
}

interface StatusResult {
  title: string | null;
  members: {
    name: string;
    model: string | null;
    readSeq: number;
    lastPostSeq: number;
  }[];
}

const fakeTui = (): TUI => ({ requestRender: () => undefined }) as unknown as TUI;

const boardRows = async (instance: ExtensionInstance): Promise<BoardRow[]> =>
  toolResult<{ kind: "roster"; members: BoardRow[] }>(
    await instance.call("read_board", { status: true }),
  ).members;

const boardRow = async (instance: ExtensionInstance, name: string): Promise<BoardRow> => {
  const row = (await boardRows(instance)).find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no board status row for "${name}"`);
  return row;
};

const swarmStatus = async (instance: ExtensionInstance): Promise<StatusResult> =>
  toolResult<StatusResult>(await instance.call("swarm", { action: "status" }));

const statusModel = async (instance: ExtensionInstance, name: string): Promise<string | null> => {
  const row = (await swarmStatus(instance)).members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no swarm status row for "${name}"`);
  return row.model;
};

const rosterModel = async (swarmDir: string, name: string): Promise<string | null> => {
  const document = JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; model: string | null }[];
  };
  const row = document.members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no roster.json row for "${name}"`);
  return row.model;
};

/** The persistent position a member's own reads recorded, which the board store keeps only in memory. */
const rosterReadSeq = async (swarmDir: string, name: string): Promise<number> => {
  const document = JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; readSeq: number }[];
  };
  const row = document.members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no roster.json row for "${name}"`);
  return row.readSeq;
};

const boardFile = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

test("drawing the widget leaves the coordinator's readSeq to its own reads", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef, channels: ["main"], readSeq: 0, parkedOn: 0 }),
    member("w1", { state: "stopped", channels: ["main"] }),
  ]);
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "w1", channel: "main", text: "one" }),
      boardLine({ seq: 2, member: "w1", channel: "main", text: "two" }),
      boardLine({ seq: 3, member: "w1", channel: "main", text: "three" }),
      boardLine({ seq: 4, member: "w1", channel: "side", text: "four" }),
    ]),
  );

  const instance = await harness.start({ mode: "tui" });
  const factory = instance.uiCalls.setWidget[0]?.[1] as ((tui: TUI) => SwarmPanel) | undefined;
  if (factory === undefined) throw new Error("the widget was not mounted for the restored swarm");
  const panel = factory(fakeTui());
  await panel.refresh();
  await panel.refresh();

  // Seq 4 is on a channel the coordinator cannot see, so the panel's newest visible post is seq 3
  // and the coordinator has still read nothing. The newest post's line goes to the footer status,
  // so the widget drawing it cannot move the coordinator's own read cursor.
  assert.equal((await boardRow(instance, "coordinator")).readSeq, 0);
  const lines = panel.render(80);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.ok(lines[0]?.endsWith("#3"), `summary line: ${lines[0]}`);

  const posts = toolResult<{ posts: { seq: number }[] }>(await instance.call("read_board", {}));
  assert.deepEqual(
    posts.posts.map((post) => post.seq),
    [1, 2, 3],
  );
  assert.equal((await boardRow(instance, "coordinator")).readSeq, 3);
  panel.dispose();
});

test("restoring a swarm parks each member at its visible head without moving its readSeq", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef, channels: ["main"], readSeq: 1, parkedOn: null }),
    member("w1", { state: "stopped", channels: ["main"], readSeq: 1, parkedOn: null }),
  ]);
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "w1", channel: "main", text: "a" }),
      boardLine({ seq: 2, member: "w1", channel: "main", text: "b" }),
      boardLine({ seq: 3, member: "w1", channel: "side", text: "c" }),
    ]),
  );

  const instance = await harness.start();
  const coordinatorRow = await boardRow(instance, "coordinator");
  const workerRow = await boardRow(instance, "w1");

  // Neither member is a monitor, so seq 3 on "side" is invisible to both and seq 2 is the head.
  // A nonzero readSeq below that head tells a restore that left it alone from one that reset it.
  assert.equal(coordinatorRow.parkedOn, 2);
  assert.equal(workerRow.parkedOn, 2);
  assert.equal(await rosterReadSeq(harness.swarmDir, "coordinator"), 1);
  assert.equal(await rosterReadSeq(harness.swarmDir, "w1"), 1);
});

test("after a restart both tables report the board's counters, not a legacy roster copy", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // `<swarmDir>` does not exist before the start, so the legacy document is written raw: the
  // fixture's roster writer is typed to rows that no longer carry the two counters.
  await mkdir(harness.swarmDir, { recursive: true });
  await writeFile(
    path.join(harness.swarmDir, "roster.json"),
    `${JSON.stringify(
      {
        title: null,
        members: [
          { ...coordinator({ model: harness.modelRef }), readSeq: 1, lastPostSeq: 2 },
          { ...member("w1", { state: "stopped" }), readSeq: 1, lastPostSeq: 2 },
        ],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "w1", channel: "main", text: "one" }),
      boardLine({ seq: 2, member: "w1", channel: "main", text: "two" }),
      boardLine({ seq: 3, member: "coordinator", channel: "main", text: "three" }),
    ]),
  );

  const instance = await harness.start();
  const counters = (row: { name: string; readSeq: number; lastPostSeq: number }) => ({
    name: row.name,
    readSeq: row.readSeq,
    lastPostSeq: row.lastPostSeq,
  });
  const expected = [
    { name: "coordinator", readSeq: 0, lastPostSeq: 3 },
    { name: "w1", readSeq: 0, lastPostSeq: 2 },
  ];

  assert.deepEqual((await swarmStatus(instance)).members.map(counters), expected);
  assert.deepEqual((await boardRows(instance)).map(counters), expected);
});

test("a coordinator swarm(model) switch moves the row through the host's model_select", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  const selected = harness.modelRefFor("faux-2");

  const switched = toolResult<{ model: string; switched: string }>(
    await instance.call("swarm", { action: "model", model: selected }),
  );

  assert.equal(switched.switched, "coordinator");
  assert.equal(switched.model, selected);
  // `setModel` fires the event, whose handler owns the row; the orchestrator must not disagree.
  assert.equal(instance.ctx.model?.id, "faux-2");
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), selected);
  assert.equal(await statusModel(instance, "coordinator"), selected);
});

test("a host model switch updates the coordinator row and the model an add without model spawns", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start();
  const selected = harness.modelRefFor("faux-2");

  await instance.selectModel("faux-2");
  await instance.call("swarm", { action: "add", name: "w1", brief: "work" });
  await harness.sessionFor("w1").waitForIdle();

  assert.equal(await statusModel(instance, "coordinator"), selected);
  assert.equal(await statusModel(instance, "w1"), selected);
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), selected);
});

test("session start heals a coordinator row persisted with another model", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRefFor("faux-2") }),
  ]);

  const instance = await harness.start();

  assert.equal(await statusModel(instance, "coordinator"), harness.modelRef);
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), harness.modelRef);
});

test("a failed roster write during model sync is reported and does not escape the event", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });
  await instance.call("swarm", { action: "title", title: "T" });
  // A non-empty directory where the roster file was makes the store's rename fail for any user.
  const rosterFile = path.join(harness.swarmDir, "roster.json");
  await rm(rosterFile);
  await mkdir(rosterFile, { recursive: true });
  await writeFile(path.join(rosterFile, "keep"), "x");

  await instance.selectModel("faux-2");

  const failure = instance.uiCalls.notify.find(([, type]) => type === "error");
  assert.ok(failure !== undefined, JSON.stringify(instance.uiCalls.notify));
  assert.match(failure[0], /roster write failed/);
  assert.equal(await statusModel(instance, "coordinator"), harness.modelRef);
});

test("a coordinator fork reads the session file the host has when the fork is requested", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();

  // A fresh Pi session has no file until its first turn is flushed; the host has one by now.
  const hostDir = path.join(harness.base, "host");
  await mkdir(hostDir, { recursive: true });
  const host = SessionManager.create(harness.repo, hostDir);
  host.appendMessage({ role: "user", content: "remember the plan", timestamp: Date.now() });
  const hostFile = host.getSessionFile();
  if (hostFile === undefined) throw new Error("the fixture host session has no file");
  instance.setSessionFile(hostFile);

  harness.respond([fauxAssistantMessage("on it")]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "take it from here",
    fork: "coordinator",
  });
  await harness.sessionFor("w1").waitForIdle();

  const user = transcriptText(harness.sessionFor("w1"), "user");
  const inherited = user.indexOf("remember the plan");
  assert.ok(inherited >= 0, user.join("\n"));
  assert.ok(inherited < user.indexOf("take it from here"), user.join("\n"));
});
