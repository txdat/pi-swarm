/** A rejected swarm request: validation, authorization, roster loading, or persistence. */
export class SwarmError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "SwarmError";
  }
}
