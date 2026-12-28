// Acceptance of ACP workers against the real CLIs. It spends the user's quota, so the file name keeps
// it out of `npm test`; run it with `npm run test:live`. Linux only: processes are read from /proc.
//
// `agy` runs from PATH. `claude` runs only when CLAUDE_ACP names the built claude-acp.js.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { SwarmSession } from "../../src/extension/session.ts";
import { type AcpAgentProfile, DEFAULT_ACP_AGENTS } from "../../src/runtime/acp-registry.ts";

interface Agent {
  name: string;
  profile: AcpAgentProfile | undefined;
  /** The cheapest model, without a thinking level. */
  model: string;
  /** A second cheap model of the same agent. */
  other: string;
  /** A reference of another agent, for the refused switch. */
  foreign: string;
}

const bridge = process.env.CLAUDE_ACP;
const AGENTS: Agent[] = [
  {
    name: "agy",
    profile: DEFAULT_ACP_AGENTS.agy,
    model: "gemini-4-hydrogen",
    other: "gemini-4-hydrogen-medium",
    foreign: "claude#haiku",
  },
  {
    name: "claude",
    profile:
      bridge === undefined
        ? undefined
        : { command: ["node", bridge], thinkingConfigId: "effort", steer: "inject" },
    model: "haiku",
    other: "claude-haiku-4-5-20251001",
    foreign: "agy#gemini-4-hydrogen",
  },
];

const TURN_MS = 180_000;

const until = async <T>(what: string, probe: () => T | undefined | false, ms = TURN_MS) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const pids = (): number[] =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number);
const alive = (pid: number): boolean => /^State:\s+[^Z]/m.test(read(`/proc/${pid}/status`));
const descendants = (pid: number): number[] => {
  const children = pids().filter(
    (child) => Number(/^PPid:\s+(\d+)/m.exec(read(`/proc/${child}/status`))?.[1]) === pid,
  );
  return children.flatMap((child) => [child, ...descendants(child)]);
};
const sleepers = (seconds: string): number[] =>
  pids().filter((pid) => read(`/proc/${pid}/cmdline`) === `sleep\0${seconds}\0`);
/** A sleep of about `seconds` that no other process uses. */
const sleepOf = (seconds: number): string => `${seconds}.${process.pid}${Date.now() % 100_000}`;

interface WireMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string };
}

const world = (t: TestContext, agent: Agent) => {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-swarm-live-${agent.name}-`));
  const cwd = path.join(dir, "repo");
  const log = path.join(dir, "wire.jsonl");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q", "--initial-branch=main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");

  let session: SwarmSession | undefined;
  t.after(async () => {
    const left = descendants(process.pid);
    await session?.close({ discard: true }).catch(() => undefined);
    for (const pid of left) if (alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    // Claude Code keeps a transcript directory per workspace, named after its path.
    const projects = path.join(
      process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"),
      "projects",
    );
    const prefix = dir.replace(/[^A-Za-z0-9]/g, "-");
    if (existsSync(projects))
      for (const name of readdirSync(projects))
        if (name.startsWith(prefix)) rmSync(path.join(projects, name), { recursive: true });
  });

  const usage: UsageRecord[] = [];
  /** Opens the swarm; `wire` records the ACP traffic through `tee`, which changes the process tree. */
  const open = async ({ wire = false, level }: { wire?: boolean; level?: "low" } = {}) => {
    const profile = agent.profile as AcpAgentProfile;
    const command = wire
      ? ["sh", "-c", 'tee -a "$0" | "$@" | tee -a "$0"', log, ...profile.command]
      : profile.command;
    const pi = [{ provider: "faux", id: "faux-1" }];
    session = await SwarmSession.open({
      agentDir: path.join(dir, "agent"),
      cwd,
      sessionId: "live",
      availableModels: () => pi,
      allModels: () => pi,
      scopedModels: () => [],
      coordinatorModel: "faux/faux-1",
      setCoordinatorModel: async () => true,
      shutdownTimeoutMs: 5000,
      recordUsage: (record) => usage.push(record),
      notify: () => undefined,
      wakeCoordinator: () => undefined,
      acpAgents: {
        [agent.name]: { ...profile, command },
        // Configured so a cross-agent switch is refused as one, not as an unknown agent.
        [agent.foreign.split("#")[0] as string]: { command: ["false"], thinkingConfigId: "x" },
      },
      ...(level === undefined ? {} : { workerThinkingLevel: level }),
    });
    return session;
  };
  const messages = (): WireMessage[] =>
    read(log)
      .split("\n")
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as WireMessage];
        } catch {
          return [];
        }
      });
  /** Sent requests of one method, each with whether the CLI accepted it. */
  const sent = (method: string) => {
    const all = messages();
    return all
      .filter((message) => message.method === method)
      .map((request) => {
        const answer = all.find((m) => m.method === undefined && m.id === request.id);
        return { params: request.params ?? {}, ok: answer?.result !== undefined };
      });
  };
  return { cwd, git, open, sent, usage };
};

const postsOf = (session: SwarmSession, name: string) =>
  session.board.recentPosts(1000).filter((post) => post.member === name);
const settled = (session: SwarmSession, name: string, posts: number) =>
  until(
    `post ${posts} of ${name}`,
    () => session.roster.get(name)?.state === "waiting" && postsOf(session, name).length >= posts,
  );
const sleeping = (seconds: string) =>
  until(`sleep ${seconds}`, () => {
    const own = descendants(process.pid);
    return sleepers(seconds).some((pid) => own.includes(pid));
  });

for (const agent of AGENTS) {
  const ref = `${agent.name}#${agent.model}`;
  const options = {
    timeout: 10 * 60_000,
    skip: agent.profile === undefined ? "set CLAUDE_ACP to the built claude-acp.js" : false,
  };

  test(
    `${agent.name}: runs at its model and level, switches model, and revives with its context`,
    options,
    async (t) => {
      const w = world(t, agent);
      let s = await w.open({ wire: true, level: "low" });
      await s.actions.add("coordinator", {
        name: "w",
        model: `${ref}:medium`,
        workspace: "inherit",
        brief:
          "Remember the code word PELICAN. Run the shell command `echo LIVE-$((6*7))` with your shell tool, then reply with only its output.",
      });
      await settled(s, "w", 1);
      const [reply] = postsOf(s, "w");
      assert.match(reply?.text ?? "", /LIVE-42/);
      assert.deepEqual(reply?.mentions, ["coordinator"]);
      assert.deepEqual(
        w.sent("session/set_model").map((r) => [r.params.modelId, r.ok]),
        [[agent.model, true]],
      );
      const levels = () => w.sent("session/set_config_option").map((r) => [r.params.value, r.ok]);
      assert.deepEqual(levels(), [["medium", true]]);

      const messages = s.runtime.transcript("w")?.messages ?? [];
      const result = messages.find((message) => message.role === "toolResult");
      assert.match(JSON.stringify(result), /LIVE-42/);
      assert.equal(w.usage.length, 1);
      assert.equal(w.usage[0]?.provider, agent.name);
      assert.ok((w.usage[0]?.usage.output ?? 0) > 0);

      // Refused before anything changes.
      for (const model of [agent.foreign, "faux/faux-1"])
        await assert.rejects(
          s.actions.model("coordinator", { name: "w", model }),
          /not interchangeable/,
        );
      assert.equal(s.roster.get("w")?.model, `${ref}:medium`);

      await s.actions.model("coordinator", { name: "w", model: `${agent.name}#${agent.other}` });
      assert.equal(w.sent("session/set_model").at(-1)?.params.modelId, agent.other);
      assert.equal(w.sent("session/set_model").at(-1)?.ok, true);
      // A switch prompts the worker with a notice, so it answers once before the next step.
      await settled(s, "w", 2);
      // Without a level in the reference, the configured default is applied to a model that has it.
      await s.actions.model("coordinator", { name: "w", model: ref });
      assert.deepEqual(levels().at(-1), ["low", true]);
      await settled(s, "w", 3);

      await s.close();
      s = await w.open({ level: "low" });
      assert.equal(s.roster.get("w")?.state, "stopped");
      await s.actions.post("coordinator", "@w Reply with only the code word I gave you.");
      await settled(s, "w", 4);
      assert.match(postsOf(s, "w").at(-1)?.text ?? "", /PELICAN/);
    },
  );

  test(
    `${agent.name}: an unknown model or level fails add and leaves nothing behind`,
    options,
    async (t) => {
      const w = world(t, agent);
      const s = await w.open();
      for (const [model, cause] of [
        [`${agent.name}#no-such-model`, /no-such-model/],
        [`${ref}:minimal`, /minimal/],
      ] as const) {
        await assert.rejects(
          s.actions.add("coordinator", {
            name: "w",
            model,
            workspace: "inherit",
            brief: "Say hi.",
          }),
          cause,
        );
        assert.notEqual(s.roster.get("w")?.status, "active");
        await until("no process", () => descendants(process.pid).length === 0, 5000);
      }
    },
  );

  test(
    `${agent.name}: a mid-turn mention joins the running turn, which replies once`,
    options,
    async (t) => {
      const w = world(t, agent);
      const s = await w.open({ wire: true });
      const seconds = sleepOf(15);
      await s.actions.add("coordinator", {
        name: "w",
        model: `${ref}:low`,
        workspace: "inherit",
        brief: `Run exactly this in the foreground with your shell tool and wait for it: \`sleep ${seconds}; echo CMD-$((40+2))\`. Then reply with its output, plus anything a later message asks you to add.`,
      });
      await sleeping(seconds);
      await s.actions.post("coordinator", "@w Also add the word BANANA to your reply.");
      await until("the injected prompt", () => w.sent("session/prompt").length === 2, 5000);
      assert.ok(sleepers(seconds).length > 0, "the command kept running");
      await settled(s, "w", 1);
      // A second reply would follow at once; give it time to show.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      assert.equal(postsOf(s, "w").length, 1);
      assert.match(postsOf(s, "w")[0]?.text ?? "", /CMD-42/);
      assert.match(postsOf(s, "w")[0]?.text ?? "", /BANANA/);
      assert.equal(w.sent("session/cancel").length, 0);
      assert.equal(w.sent("session/prompt").length, 2);
    },
  );

  for (const workspace of ["share", "branch"] as const)
    test(
      `${agent.name}: kill during a command leaves no process and no ${workspace} workspace`,
      options,
      async (t) => {
        const w = world(t, agent);
        const s = await w.open();
        const seconds = sleepOf(300);
        await s.actions.add("coordinator", {
          name: "w",
          model: `${ref}:low`,
          workspace,
          brief: `Run exactly this in the foreground with your shell tool and wait for it: \`sleep ${seconds}\`.`,
        });
        await sleeping(seconds);
        const target = s.roster.get("w")?.workspaceRecord?.path as string;
        assert.ok(existsSync(target));
        const running = descendants(process.pid);
        t.after(() => {
          for (const pid of sleepers(seconds)) process.kill(pid, "SIGKILL");
        });
        await s.actions.kill("coordinator", "w");
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.deepEqual(sleepers(seconds), [], "the command is gone");
        assert.deepEqual(running.filter(alive), [], "the agent's processes are gone");
        assert.equal(existsSync(target), false);
        assert.equal(w.git("worktree", "list").trim().split("\n").length, 1);
      },
    );
}
