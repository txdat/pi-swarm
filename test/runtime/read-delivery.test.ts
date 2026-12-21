import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type BoardMember, type BoardPost, BoardStore } from "../../src/board/board-store.ts";
import { createSwarmActions, type SwarmActionsDeps } from "../../src/extension/session.ts";

interface DeliveryHarness {
  board: BoardStore;
  actions: ReturnType<typeof createSwarmActions>;
  cleanup: () => Promise<void>;
}

const mentionPost = (seq: number, text: string, mentions: string[]): BoardPost => ({
  seq,
  ts: "2025-01-01T00:00:00.000Z",
  member: "coordinator",
  text,
  mentions,
});

const openDelivery = async (posts: readonly BoardPost[]): Promise<DeliveryHarness> => {
  const swarmDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-delivery-"));
  const boardFile = path.join(swarmDir, "board.jsonl");
  await writeFile(boardFile, `${posts.map((post) => JSON.stringify(post)).join("\n")}\n`);
  const members: BoardMember[] = [
    {
      name: "coordinator",
      state: "waiting",
      model: null,
      workspace: { mode: "inherit", path: "/tmp" },
      spawner: null,
      depth: 0,
    },
    {
      name: "w1",
      state: "working",
      model: "faux/faux-1",
      workspace: { mode: "inherit", path: "/tmp" },
      spawner: "coordinator",
      depth: 1,
    },
  ];
  const board = await BoardStore.open({ swarmDir, members: () => members });
  const active = { name: "w1", status: "active", state: "working" } as const;
  const deps = {
    roster: { get: (name: string) => (name === "w1" ? active : undefined) },
    board,
    runtime: { endCatchUp: () => undefined },
    availableModels: () => [],
    allModels: () => [],
    scopedModels: () => [],
    setCoordinatorModel: async () => true,
  } as unknown as SwarmActionsDeps;
  const actions = createSwarmActions(deps);
  return {
    board,
    actions,
    cleanup: async () => {
      await board.close();
      await rm(swarmDir, { recursive: true, force: true });
    },
  };
};

const seqs = (posts: readonly BoardPost[]): number[] => posts.map((post) => post.seq);

test("a tail or seqs read returning a later mention never re-delivers it on swarm_wait (F83)", async (t) => {
  const posts: BoardPost[] = Array.from({ length: 10 }, (_, index) => {
    const seq = index + 1;
    const mention = seq === 2 || seq === 8;
    return mentionPost(seq, mention ? `@w1 ping ${seq}` : `post ${seq}`, mention ? ["w1"] : []);
  });

  const tail = await openDelivery(posts);
  t.after(tail.cleanup);
  const tailRead = tail.actions.read("w1", { limit: 5 });
  assert.deepEqual(seqs(tailRead.posts), [6, 7, 8, 9, 10]);
  const tailWait = tail.actions.wait("w1", undefined, true);
  assert.equal(tailWait.status, "unread");
  assert.deepEqual(seqs(tailWait.posts), [2]);
  assert.equal(tail.board.counters("w1").readSeq, 2);
  const afterWait = tail.actions.wait("w1", undefined, true);
  assert.equal(afterWait.status, "parked");
  assert.equal(tail.board.counters("w1").readSeq, 10);

  const seqRead = await openDelivery(posts);
  t.after(seqRead.cleanup);
  assert.deepEqual(seqs(seqRead.actions.read("w1", { seqs: [8] }).posts), [8]);
  const seqWait = seqRead.actions.wait("w1", undefined, true);
  assert.equal(seqWait.status, "unread");
  assert.deepEqual(seqs(seqWait.posts), [2]);
  assert.equal(seqRead.board.counters("w1").readSeq, 2);
});

test("a capped swarm_wait advances the cursor and a later wait parks instead of repeating it (F83)", async (t) => {
  const posts = Array.from({ length: 30 }, (_, index) =>
    mentionPost(index + 1, `@w1 m${index + 1}`, ["w1"]),
  );
  const delivery = await openDelivery(posts);
  t.after(delivery.cleanup);

  const first = delivery.actions.wait("w1", undefined, true);
  assert.equal(first.status, "unread");
  assert.deepEqual(
    seqs(first.posts),
    Array.from({ length: 25 }, (_, index) => index + 6),
  );
  assert.equal(first.omitted, 5);
  assert.equal(delivery.board.counters("w1").readSeq, 30);
  const second = delivery.actions.wait("w1", undefined, true);
  assert.equal(second.status, "parked");
  assert.equal(delivery.board.counters("w1").readSeq, 30);
});

test("out-of-order reads advance readSeq past already-delivered mentions so reload never replays them (F88)", async (t) => {
  const posts: BoardPost[] = [
    mentionPost(1, "post 1", []),
    mentionPost(2, "@w1 first", ["w1"]),
    mentionPost(3, "post 3", []),
    mentionPost(4, "@w1 second", ["w1"]),
    mentionPost(5, "post 5", []),
  ];
  const swarmDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-f88-"));
  await writeFile(
    path.join(swarmDir, "board.jsonl"),
    `${posts.map((post) => JSON.stringify(post)).join("\n")}\n`,
  );
  const members: BoardMember[] = [
    {
      name: "coordinator",
      state: "waiting",
      model: null,
      workspace: { mode: "inherit", path: "/tmp" },
      spawner: null,
      depth: 0,
    },
    {
      name: "w1",
      state: "working",
      model: "faux/faux-1",
      workspace: { mode: "inherit", path: "/tmp" },
      spawner: "coordinator",
      depth: 1,
    },
  ];
  const board = await BoardStore.open({ swarmDir, members: () => members });
  t.after(async () => {
    await board.close();
    await rm(swarmDir, { recursive: true, force: true });
  });

  board.readPosts({ member: "w1", seqs: [4] });
  assert.equal(board.counters("w1").readSeq, 1);
  board.readPosts({ member: "w1", seqs: [2] });
  assert.equal(board.counters("w1").readSeq, 2);
  board.readPosts({ member: "w1", seqs: [5] });
  assert.equal(board.counters("w1").readSeq, 5);
  assert.equal(board.isDelivered("w1", 4), false);

  const persistedReadSeq = board.counters("w1").readSeq;
  await board.close();

  const reopened = await BoardStore.open({ swarmDir, members: () => members });
  t.after(() => reopened.close());
  reopened.advanceReadSeq("w1", persistedReadSeq);
  const wait = reopened.wait({ member: "w1", since: persistedReadSeq, mentionsOnly: true });
  assert.equal(wait.status, "parked");
});
