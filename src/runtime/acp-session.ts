import type { WorkerSession, WorkerThinkingLevel } from "./worker-session.ts";

export interface AcpSessionConfig {
  sessionDir: string;
  workerThinkingLevel?: WorkerThinkingLevel;
  command?: readonly string[];
}

export interface StartAcpSessionInput {
  cwd: string;
  model: string;
  thinkingLevel?: WorkerThinkingLevel;
}

export interface ReopenAcpSessionInput extends StartAcpSessionInput {
  sessionFile: string;
}

export async function startAcpSession(
  _config: AcpSessionConfig,
  _input: StartAcpSessionInput,
): Promise<WorkerSession> {
  throw new Error("startAcpSession is not implemented");
}

export async function reopenAcpSession(
  _config: AcpSessionConfig,
  _input: ReopenAcpSessionInput,
): Promise<WorkerSession> {
  throw new Error("reopenAcpSession is not implemented");
}
