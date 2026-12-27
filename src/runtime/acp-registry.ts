import type { WorkerThinkingLevel } from "./worker-session.ts";

export type AcpSystemPromptMode = "antigravity-meta" | "prepend";

export interface AcpAgentProfile {
  command: readonly string[];
  systemPromptMode?: AcpSystemPromptMode;
  thinkingConfigId?: string;
}

export type AcpAgentRegistry = Readonly<Record<string, AcpAgentProfile>>;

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

export interface AcpAgentsValidation {
  agents: AcpAgentRegistry;
  warnings: string[];
}

export function parseAcpModelRef(
  _ref: string,
  _registry: AcpAgentRegistry,
): AcpModelRefResult {
  throw new Error("not implemented");
}

export function mergeAcpAgents(..._overrides: (AcpAgentRegistry | undefined)[]): AcpAgentRegistry {
  throw new Error("not implemented");
}

export function validateAcpAgents(_value: unknown): AcpAgentsValidation {
  throw new Error("not implemented");
}
