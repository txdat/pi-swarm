import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { BoardPost } from "../../src/board/board-store.ts";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  readBoardFile,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

const idleWorker = async (harness: SpawnHarness): Promise<AgentSession> => {
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined, 'no session recorded for "w1"');
  return session;
};

const postOf = async (harness: SpawnHarness, seq: number): Promise<BoardPost> => {
  const post = (await readBoardFile(harness.swarmDir)).find((candidate) => candidate.seq === seq);
  assert.ok(post !== undefined, `no board post #${seq}`);
  return post;
};

const notice = (harness: SpawnHarness, text: string): Promise<BoardPost | undefined> =>
  waitFor(
    () => readBoardFile(harness.swarmDir).then((posts) => posts.at(-1)),
    (post) => post?.text.includes(text) === true,
    `the board post reporting "${text}"`,
  );

test("a prompt that never starts still prompts the post its recovery was handed", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const session = await idleWorker(harness);
  const initialReadSeq = harness.board.counters("w1").readSeq;

  const attempted: string[] = [];
  const dispatch = session.prompt.bind(session);
  let failPrompt: () => void = () => undefined;
  const neverStarted = new Promise<void>((_resolve, reject) => {
    failPrompt = () => reject(new Error("the prompt never started"));
  });
  t.after(failPrompt);
  session.prompt = (text, options) => {
    attempted.push(text);
    return attempted.length === 1 ? neverStarted : dispatch(text, options);
  };

  const first = await harness.runtime.post("coordinator", "@w1 first");
  void harness.runtime.wake("w1", [await postOf(harness, first.seq)]);
  await waitFor(
    () => attempted.length,
    (count) => count === 1,
    "the first hand-over's prompt",
  );

  // readSeq has NOT advanced for `first` because prompt() has not started (`preflightResult` not called).
  const second = await harness.runtime.post("coordinator", "@w1 second");
  assert.equal(harness.board.counters("w1").readSeq, initialReadSeq);

  harness.respond([fauxAssistantMessage("woken")]);
  failPrompt();
  const errPost = await notice(harness, "the prompt never started");
  assert.match(errPost?.text ?? "", new RegExp(`undelivered: #${first.seq}\\b`));
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(harness.board.counters("w1").readSeq, second.seq);

  await waitFor(
    () => attempted.length,
    (count) => count >= 2,
    "the queued post's prompt after the recovery",
  );
  assert.match(attempted[1], /@w1 second$/);

  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(attempted.filter((text) => text.includes("@w1 second")).length, 1);
});

test("a post handed over during a recovery waits for it instead of entering the failing turn", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const session = await idleWorker(harness);
  const initialReadSeq = harness.board.counters("w1").readSeq;

  const attempted: string[] = [];
  const dispatch = session.prompt.bind(session);
  let rejectNext = true;
  session.prompt = (text, options) => {
    attempted.push(text);
    if (!rejectNext) return dispatch(text, options);
    rejectNext = false;
    return Promise.reject(new Error("the prompt never started"));
  };

  let abortEntered: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    abortEntered = resolve;
  });
  let releaseAbort: () => void = () => undefined;
  const abortGate = new Promise<void>((resolve) => {
    releaseAbort = resolve;
  });
  t.after(releaseAbort);
  const abort = session.abort.bind(session);
  let gated = true;
  session.abort = async () => {
    if (gated) {
      gated = false;
      abortEntered();
      await abortGate;
    }
    return abort();
  };

  const first = await harness.runtime.post("coordinator", "@w1 first");
  void harness.runtime.wake("w1", [await postOf(harness, first.seq)]);
  await entered;
  harness.respond([fauxAssistantMessage("after the recovery")]);

  const second = await harness.runtime.post("coordinator", "@w1 second");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(
    attempted.length,
    1,
    "a post handed over during the recovery dispatched a turn into the session being failed",
  );
  // readSeq did not move for `first` (rejected before preflightResult) or `second` yet.
  assert.equal(harness.board.counters("w1").readSeq, initialReadSeq);

  releaseAbort();
  await waitFor(
    () => attempted.length,
    (count) => count >= 2,
    "the queued post's prompt after the recovery",
  );
  assert.match(attempted[1], /@w1 second$/);
  assert.equal(harness.board.counters("w1").readSeq, second.seq);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(attempted.filter((text) => text.includes("@w1 second")).length, 1);
});
