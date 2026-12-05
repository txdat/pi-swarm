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

/**
 * A worker whose one turn finished, so it sits `waiting` with an idle session and no board park:
 * every hand-over below then reaches `pending` through the test's own `runtime.wake` call alone.
 */
const idleWorker = async (harness: SpawnHarness): Promise<AgentSession> => {
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined, 'no session recorded for "w1"');
  return session;
};

/**
 * The board post `runtime.post` just wrote, as a wake carries it. The harness wires no post
 * observer, so a test stands in for the extension's observer — the route that hands a post to a
 * `working` or `waiting` member that holds no park — by passing this post to `runtime.wake`.
 */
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

  const attempted: string[] = [];
  const dispatch = session.prompt.bind(session);
  let failPrompt: () => void = () => undefined;
  const neverStarted = new Promise<void>((_resolve, reject) => {
    failPrompt = () => reject(new Error("the prompt never started"));
  });
  session.prompt = (text, options) => {
    attempted.push(text);
    // The first hand-over is the prompt that never starts. It stays pending, so the second post is
    // handed over while the member is `dispatching`, which is the queued post this test needs.
    return attempted.length === 1 ? neverStarted : dispatch(text, options);
  };

  const first = await harness.runtime.post("coordinator", "@w1 first");
  void harness.runtime.wake("w1", [await postOf(harness, first.seq)]);
  await waitFor(
    () => attempted.length,
    (count) => count === 1,
    "the first hand-over's prompt",
  );

  const second = await harness.runtime.post("coordinator", "@w1 second");
  void harness.runtime.wake("w1", [await postOf(harness, second.seq)]);
  await waitFor(
    () => harness.board.counters("w1").readSeq,
    (seq) => seq >= second.seq,
    "the second post recorded as the member's read",
  );

  harness.respond([fauxAssistantMessage("woken")]);
  failPrompt();
  await notice(harness, "the prompt never started");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(harness.board.counters("w1").readSeq, second.seq);

  // The hand-over is already recorded as read, so only the recovery can prompt it: a member that
  // ends `waiting` here would keep a taken post it was never prompted with.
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

  const attempted: string[] = [];
  const dispatch = session.prompt.bind(session);
  let rejectNext = true;
  session.prompt = (text, options) => {
    attempted.push(text);
    if (!rejectNext) return dispatch(text, options);
    rejectNext = false;
    return Promise.reject(new Error("the prompt never started"));
  };

  // Hold the recovery inside its abort, which is the window a hand-over must not prompt in.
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
  void harness.runtime.wake("w1", [await postOf(harness, second.seq)]);
  await waitFor(
    () => harness.board.counters("w1").readSeq,
    (seq) => seq >= second.seq,
    "the second post recorded as the member's read",
  );
  // The hand-over is recorded as read, so nothing re-reads it later: give the runtime the window it
  // would have had in production, then check that no turn entered the session being failed.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    attempted.length,
    1,
    "a post handed over during the recovery dispatched a turn into the session being failed",
  );

  releaseAbort();
  await waitFor(
    () => attempted.length,
    (count) => count >= 2,
    "the queued post's prompt after the recovery",
  );
  assert.match(attempted[1], /@w1 second$/);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(attempted.filter((text) => text.includes("@w1 second")).length, 1);
});
