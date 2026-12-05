import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthorizationRequest } from "../../src/runtime/authorization.ts";
import { authorize, DEFAULT_MAX_DEPTH } from "../../src/runtime/authorization.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import { coordinator, member } from "./fixture.ts";

const scope = {
  coordinator: coordinator({ model: "anthropic/claude-sonnet-4" }),
  boss: member("boss", { role: "coordinator", spawner: null, depth: 0 }),
  w1: member("w1"),
  monitor: member("monitor", { role: "monitor" }),
  h1: member("h1", { spawner: "w1", depth: 2 }),
};

const decide = (request: AuthorizationRequest) =>
  authorize({ maxDepth: DEFAULT_MAX_DEPTH, ...request });

function allowed(request: AuthorizationRequest): void {
  assert.deepEqual(decide(request), { allowed: true }, JSON.stringify(request));
}

function denied(request: AuthorizationRequest, ...fragments: string[]): void {
  const decision = decide(request);
  assert.equal(decision.allowed, false, JSON.stringify(request));
  if (decision.allowed) return;
  for (const fragment of fragments) {
    assert.ok(decision.reason.includes(fragment), `"${decision.reason}" names ${fragment}`);
  }
}

test("the coordinator may do anything to anyone", () => {
  const caller: RosterMember = scope.coordinator;
  for (const action of ["status", "models", "title"] as const) allowed({ action, caller });
  allowed({ action: "add", caller, spawnName: "w1" });
  allowed({ action: "add", caller, spawnName: "monitor" });
  allowed({ action: "model", caller, target: scope.w1 });
  allowed({ action: "model", caller, target: scope.monitor });
  allowed({ action: "model", caller });
  allowed({ action: "kill", caller, target: scope.w1 });
  allowed({ action: "kill", caller, target: scope.h1 });

  const byRole: RosterMember = scope.boss;
  allowed({ action: "title", caller: byRole });
  allowed({ action: "kill", caller: byRole, target: scope.w1 });
  allowed({ action: "add", caller: byRole, spawnName: "monitor" });
});

test("a worker may act on itself and its helpers only", () => {
  const caller: RosterMember = scope.w1;
  allowed({ action: "status", caller });
  allowed({ action: "models", caller });
  allowed({ action: "add", caller, spawnName: "h2" });
  allowed({ action: "model", caller });
  allowed({ action: "model", caller, target: scope.h1 });
  allowed({ action: "model", caller, target: scope.w1 });
  allowed({ action: "kill", caller, target: scope.h1 });

  denied({ action: "add", caller, spawnName: "monitor" }, "w1", "monitor");
  denied({ action: "title", caller }, "w1", "title");
  denied({ action: "model", caller, target: scope.monitor }, "w1", "monitor");
  denied({ action: "model", caller, target: scope.coordinator }, "w1", "coordinator");
  denied({ action: "kill", caller, target: scope.monitor }, "w1", "monitor");
  denied({ action: "kill", caller, target: scope.coordinator }, "w1", "coordinator");
  denied({ action: "kill", caller, target: scope.w1 }, "w1");
  denied({ action: "kill", caller }, "w1");
});

test("a monitor gets the worker decisions", () => {
  const caller: RosterMember = scope.monitor;
  allowed({ action: "status", caller });
  denied({ action: "title", caller }, "monitor", "title");
  denied({ action: "add", caller, spawnName: "monitor-2" }, "monitor", "monitor-2");
  denied({ action: "kill", caller, target: scope.h1 }, "monitor", "h1");
  denied({ action: "model", caller, target: scope.w1 }, "monitor", "w1");
});

test("max depth gates helper depth with a default of two", () => {
  const w1: RosterMember = scope.w1;
  const h1: RosterMember = scope.h1;

  allowed({ action: "add", caller: w1, spawnName: "w1" });
  denied({ action: "add", caller: h1, spawnName: "w1" }, "h1", "3", "2");
  allowed({ action: "add", caller: w1, spawnName: "w1", maxDepth: 2 });
  allowed({ action: "add", caller: h1, spawnName: "w1", maxDepth: 3 });
});
