import { clipText } from "./names.ts";
import { thinkingSuffix, type WorkerThinkingLevel } from "./worker-session.ts";

export type AcpSystemPromptMode = "antigravity-meta" | "prepend";

export type AcpSteerMode = "inject" | "queue";

export interface AcpAgentProfile {
  command: readonly string[];
  systemPromptMode?: AcpSystemPromptMode;
  thinkingConfigId?: string;
  /**
   * How a mid-turn mention steers a running turn; omitted defaults to "inject" so the mention
   * joins the open turn without cancelling running tools, while "queue" opts out when an ACP
   * CLI cannot take a concurrent prompt.
   */
  steer?: AcpSteerMode;
}

export type AcpAgentRegistry = Readonly<Record<string, AcpAgentProfile>>;

/** The built-in `agy` preset is the sole default here; all other agents come from configuration. */
export const DEFAULT_ACP_AGENTS: AcpAgentRegistry = {
  agy: {
    command: [
      "agy",
      "acp",
      "--include-default-customizations=false",
      "--dangerously-skip-permissions",
    ],
    systemPromptMode: "antigravity-meta",
    thinkingConfigId: "thought_level",
    steer: "inject",
  },
};

export interface AcpModelRef {
  agent: string;
  model: string;
  thinkingLevel?: WorkerThinkingLevel;
}

export type AcpModelRefResult =
  | { kind: "none" }
  | { kind: "ok"; ref: AcpModelRef }
  | { kind: "empty_model"; agent: string }
  | { kind: "unknown_agent"; agent: string; configured: string[] };

/**
 * Parses an external-runtime reference `<agent>#<model>[:<thinking>]`. A reference without `#`
 * belongs to Pi. Unknown `<agent>#...` prefixes are rejected explicitly instead of falling through
 * to Pi's provider error: Pi model IDs never use `#` as a provider separator, so a typo such as
 * `claud#sonnet` gets an actionable message listing the configured agents. `Object.hasOwn` keeps
 * names like `constructor` from matching inherited properties on the registry object.
 */
export const parseAcpModelRef = (ref: string, registry: AcpAgentRegistry): AcpModelRefResult => {
  const hash = ref.indexOf("#");
  if (hash < 0) return { kind: "none" };
  const agent = ref.slice(0, hash);
  const rest = ref.slice(hash + 1);
  if (agent.length === 0 || !Object.hasOwn(registry, agent)) {
    return { kind: "unknown_agent", agent, configured: Object.keys(registry).sort() };
  }
  if (rest.length === 0) return { kind: "empty_model", agent };
  const suffix = thinkingSuffix(rest);
  if (suffix === undefined) return { kind: "ok", ref: { agent, model: rest } };
  if (suffix.base.length === 0) return { kind: "empty_model", agent };
  return { kind: "ok", ref: { agent, model: suffix.base, thinkingLevel: suffix.thinkingLevel } };
};

/**
 * Returns the ACP agent of an existing or persisted reference for runtime-kind checks. Every
 * `#`-bearing reference belongs to an ACP runtime, even when its agent was removed from the
 * registry or its model part is empty, so a stopped ACP worker is never mistaken for a Pi worker.
 * Newly requested references are still validated strictly at `knownModel`/`#resolveModel`.
 */
export const acpAgentOfModelRef = (
  ref: string | null | undefined,
  registry: AcpAgentRegistry,
): string | undefined => {
  if (ref === null || ref === undefined) return undefined;
  const parsed = parseAcpModelRef(ref, registry);
  if (parsed.kind === "none") return undefined;
  return parsed.kind === "ok" ? parsed.ref.agent : parsed.agent;
};

export interface ResolvedAcpModelRef extends AcpModelRef {
  profile: AcpAgentProfile;
}

/**
 * Validates and resolves an `<agent>#<model>[:<thinking>]` reference, or returns `undefined` for
 * a Pi reference (no `#`). Rejects unknown agents, empty model names, and explicit thinking levels
 * on profiles without `thinkingConfigId` before any state mutation.
 */
export const resolveAcpModelRef = (
  ref: string,
  registry: AcpAgentRegistry,
): ResolvedAcpModelRef | undefined => {
  const parsed = parseAcpModelRef(ref, registry);
  if (parsed.kind === "none") return undefined;
  if (parsed.kind === "unknown_agent") {
    throw new Error(
      `model "${clipText(ref)}" names unknown ACP agent "${clipText(parsed.agent)}"; configured ACP agents: ${parsed.configured.join(", ")}`,
    );
  }
  if (parsed.kind === "empty_model") {
    throw new Error(`model "${clipText(ref)}" needs a model name after "${parsed.agent}#"`);
  }
  const profile = registry[parsed.ref.agent];
  if (parsed.ref.thinkingLevel !== undefined && profile.thinkingConfigId === undefined) {
    throw new Error(
      `model "${clipText(ref)}" asks for thinking level "${parsed.ref.thinkingLevel}", but ACP agent "${clipText(parsed.ref.agent)}" has no thinkingConfigId`,
    );
  }
  return { ...parsed.ref, profile };
};

/**
 * Enforces runtime-kind compatibility on a model switch: the coordinator stays on Pi, and a worker
 * switches only within Pi or within the same ACP agent because session histories cannot cross
 * runtimes or ACP CLIs.
 */
export const assertAcpRuntimeSwitch = (
  targetName: string,
  currentModel: string | null | undefined,
  requestedRef: string,
  registry: AcpAgentRegistry,
): void => {
  const parsed = parseAcpModelRef(requestedRef, registry);
  const requestedAgent = parsed.kind === "ok" ? parsed.ref.agent : undefined;
  if (targetName === "coordinator") {
    if (requestedAgent !== undefined) {
      throw new Error(
        `the coordinator cannot run on the ACP model "${clipText(requestedRef)}": the coordinator is Pi's own session`,
      );
    }
    return;
  }
  const currentAgent = acpAgentOfModelRef(currentModel, registry);
  if (requestedAgent !== currentAgent) {
    throw new Error(
      `cannot switch "${clipText(targetName)}" between ${currentAgent ?? "Pi"} and ${requestedAgent ?? "Pi"} models: their session histories are not interchangeable; add a new worker instead`,
    );
  }
};

/**
 * Merges configured profiles over the built-in defaults with whole-profile replacement per agent:
 * overriding an agent supplies its full profile and unmentioned agents keep their defaults. A
 * field-by-field merge or an argv-only map cannot express `thinkingConfigId` or
 * `systemPromptMode` for non-`agy` CLIs.
 */
export const mergeAcpAgents = (
  ...overrides: (AcpAgentRegistry | undefined)[]
): AcpAgentRegistry => {
  let merged: AcpAgentRegistry = { ...DEFAULT_ACP_AGENTS };
  for (const override of overrides) {
    if (override === undefined) continue;
    merged = { ...merged, ...override };
  }
  return merged;
};

const AGENT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const keyLabel = (agent: string): string =>
  /^[A-Za-z0-9_$]+$/.test(agent) ? `acpAgents.${agent}` : `acpAgents[${JSON.stringify(agent)}]`;

const validCommand = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((entry) => typeof entry === "string" && entry.trim().length > 0);

const isSystemPromptMode = (value: unknown): value is AcpSystemPromptMode =>
  value === "antigravity-meta" || value === "prepend";

const isSteerMode = (value: unknown): value is AcpSteerMode =>
  value === "inject" || value === "queue";

const validThinkingConfigId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export interface AcpAgentsValidation {
  agents: AcpAgentRegistry;
  warnings: string[];
}

/**
 * Validates the `acpAgents` document value entry by entry: an invalid entry warns and is ignored
 * without breaking valid entries or the built-in `agy` default.
 */
export const validateAcpAgents = (value: unknown): AcpAgentsValidation => {
  if (!isPlainObject(value)) {
    return {
      agents: {},
      warnings: ['ignoring "acpAgents": expected an object mapping agent names to profiles'],
    };
  }
  const agents: Record<string, AcpAgentProfile> = {};
  const warnings: string[] = [];
  for (const [agent, rawProfile] of Object.entries(value)) {
    const label = keyLabel(agent);
    if (!AGENT_NAME.test(agent)) {
      warnings.push(`ignoring "${label}": agent name must match /^[a-z0-9][a-z0-9_-]*$/`);
      continue;
    }
    if (!isPlainObject(rawProfile)) {
      warnings.push(`ignoring "${label}": expected a profile object`);
      continue;
    }
    if (!validCommand(rawProfile.command)) {
      warnings.push(`ignoring "${label}": command must be a non-empty array of non-empty strings`);
      continue;
    }
    if (
      rawProfile.systemPromptMode !== undefined &&
      !isSystemPromptMode(rawProfile.systemPromptMode)
    ) {
      warnings.push(
        `ignoring "${label}": systemPromptMode must be "antigravity-meta" or "prepend"`,
      );
      continue;
    }
    if (
      rawProfile.thinkingConfigId !== undefined &&
      !validThinkingConfigId(rawProfile.thinkingConfigId)
    ) {
      warnings.push(`ignoring "${label}": thinkingConfigId must be a non-empty string`);
      continue;
    }
    if (rawProfile.steer !== undefined && !isSteerMode(rawProfile.steer)) {
      warnings.push(`ignoring "${label}": steer must be "inject" or "queue"`);
      continue;
    }
    agents[agent] = {
      command: [...rawProfile.command],
      ...(rawProfile.systemPromptMode === undefined
        ? {}
        : { systemPromptMode: rawProfile.systemPromptMode }),
      ...(rawProfile.thinkingConfigId === undefined
        ? {}
        : { thinkingConfigId: rawProfile.thinkingConfigId }),
      ...(rawProfile.steer === undefined ? {} : { steer: rawProfile.steer }),
    };
  }
  return { agents, warnings };
};
