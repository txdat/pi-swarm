import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

/** How much of the child's stderr an exit error keeps. */
const STDERR_TAIL_LIMIT = 4096;

/** How long stdio may drain after the child exits before the close is settled. */
const EXIT_DRAIN_MS = 50;

export interface AcpExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export interface AcpClientHandlers {
  onNotification(method: string, params: unknown): void;
  onRequest(method: string, params: unknown): Promise<unknown> | unknown;
  onExit(info: AcpExitInfo): void;
}

/** A JSON-RPC error returned by the ACP server. */
export class AcpRpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
  }
}

/** The ACP process could not be started, was not writable, or exited. */
export class AcpProcessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpProcessError";
  }
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/**
 * One ACP process over stdio: NDJSON framing, request matching, incoming-request replies, and close.
 * Kept apart from the session so framing and process exit are reasoned about separately from Pi's
 * event mapping, on Node built-ins alone (`dependencies` stays empty).
 */
export class AcpClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #commandName: string;
  readonly #handlers: AcpClientHandlers;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #exitPromise: Promise<AcpExitInfo>;
  #resolveExit: (info: AcpExitInfo) => void = () => undefined;
  #nextId = 1;
  #buffer = "";
  #stderr = "";
  #exited = false;
  #exitCode: number | null | undefined;
  #exitSignal: NodeJS.Signals | null | undefined;
  #exitInfo: AcpExitInfo | undefined;
  #closing: Promise<void> | undefined;
  #drainTimer: ReturnType<typeof setTimeout> | undefined;
  #forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  #forceKillAt: number | undefined;
  #closeDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  #closeDeadlineAt: number | undefined;

  static spawn(
    argv: readonly string[],
    cwd: string,
    handlers: AcpClientHandlers,
  ): Promise<AcpClient> {
    return new Promise((resolve, reject) => {
      const [bin, ...args] = argv;
      if (bin === undefined) {
        reject(new Error("the ACP command is empty"));
        return;
      }
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
      } catch (error) {
        reject(new Error(`failed to start ACP process "${bin}": ${detail(error)}`));
        return;
      }
      const onSpawnError = (error: Error): void => {
        reject(new Error(`failed to start ACP process "${bin}": ${error.message}`));
      };
      child.once("error", onSpawnError);
      const client = new AcpClient(child, bin, handlers);
      child.once("spawn", () => {
        child.off("error", onSpawnError);
        resolve(client);
      });
    });
  }

  constructor(
    child: ChildProcessWithoutNullStreams,
    commandName: string,
    handlers: AcpClientHandlers,
  ) {
    this.#child = child;
    this.#commandName = commandName;
    this.#handlers = handlers;
    // A child that exits before its stdin drains emits EPIPE here; the pending requests are
    // rejected by the close handler below.
    child.stdin.on("error", () => undefined);
    child.on("error", () => undefined);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.#receive(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    child.on("exit", (code, signal) => {
      this.#exited = true;
      if (this.#exitCode === undefined) {
        this.#exitCode = code;
        this.#exitSignal = signal;
      }
      // A grandchild that inherited stdout/stderr keeps the pipes open after this child exits, so
      // "close" may never fire. Drain briefly, then finish with the recorded exit status.
      if (this.#exitInfo === undefined && this.#drainTimer === undefined) {
        this.#drainTimer = setTimeout(() => {
          this.#drainTimer = undefined;
          this.#finish(this.#exitCode ?? null, this.#exitSignal ?? null);
        }, EXIT_DRAIN_MS);
      }
    });
    this.#exitPromise = new Promise<AcpExitInfo>((resolve) => {
      this.#resolveExit = resolve;
    });
    child.on("close", (code, signal) => {
      this.#exited = true;
      if (this.#exitCode === undefined) {
        this.#exitCode = code;
        this.#exitSignal = signal;
      }
      this.#finish(this.#exitCode ?? code, this.#exitSignal ?? signal);
    });
  }

  #finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#exitInfo !== undefined) return;
    this.#exited = true;
    if (this.#drainTimer !== undefined) {
      clearTimeout(this.#drainTimer);
      this.#drainTimer = undefined;
    }
    if (this.#forceKillTimer !== undefined) {
      clearTimeout(this.#forceKillTimer);
      this.#forceKillTimer = undefined;
    }
    this.#forceKillAt = undefined;
    if (this.#closeDeadlineTimer !== undefined) {
      clearTimeout(this.#closeDeadlineTimer);
      this.#closeDeadlineTimer = undefined;
    }
    this.#closeDeadlineAt = undefined;
    const info: AcpExitInfo = { code, signal, stderr: this.#stderr };
    this.#exitInfo = info;
    try {
      this.#handlers.onExit(info);
    } catch {
      // A listener failure must not leave the process lifecycle unsettled.
    }
    this.#rejectPending(new AcpProcessError(this.exitMessage(info)));
    // Destroy our pipe ends so a background grandchild holding the inherited stdio cannot keep
    // the parent's event loop alive.
    for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr]) {
      try {
        stream.destroy();
      } catch {
        // The stream may already be closed.
      }
    }
    try {
      this.#child.unref();
    } catch {
      // The child may already be reaped.
    }
    this.#resolveExit(info);
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  get exited(): boolean {
    return this.#exited;
  }

  /** Human-readable exit status with the bounded stderr tail. */
  exitMessage(info: AcpExitInfo): string {
    const status =
      info.signal !== null
        ? `exited with signal ${info.signal}`
        : `exited with exit code ${String(info.code)}`;
    const tail = info.stderr.trim();
    return `${this.#commandName} ${status}${tail.length > 0 ? `: ${tail}` : ""}`;
  }

  /**
   * Send a request and resolve with its result. A synchronous write failure throws immediately,
   * so callers can tell an unwritten request from a failure after acceptance.
   */
  request(method: string, params?: unknown): Promise<unknown> {
    const id = this.#nextId;
    this.#nextId += 1;
    const message = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };
    let resolveRequest: (value: unknown) => void = () => undefined;
    let rejectRequest: (error: Error) => void = () => undefined;
    const pending = new Promise<unknown>((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this.#pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
    try {
      this.#writeLine(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.#pending.delete(id);
      throw error instanceof Error ? error : new Error(String(error));
    }
    return pending;
  }

  /** Send a JSON-RPC notification, ignoring a closed process. */
  notify(method: string, params?: unknown): void {
    const message = {
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    };
    try {
      this.#writeLine(`${JSON.stringify(message)}\n`);
    } catch {
      // The process exit reports the failure.
    }
  }

  /**
   * Close stdin, wait for exit, and send SIGKILL 100 ms before graceMs elapses (at once when less
   * remains). Idempotent; a later call with a tighter grace pulls the deadlines in. Resolves after
   * the child has exited; the grace deadline only settles post-exit when inherited pipes stay open.
   */
  close(graceMs = 2000): Promise<void> {
    if (this.#closing !== undefined) {
      this.#scheduleClose(graceMs);
      return this.#closing;
    }
    const closing = this.#close(graceMs);
    this.#closing = closing;
    this.#scheduleClose(graceMs);
    return closing;
  }

  async #close(graceMs: number): Promise<void> {
    // Closing stdin lets agy stop running commands cleanly on every platform; SIGKILL is only the
    // last resort because it orphans them.
    if (!this.#exited) {
      try {
        this.#child.stdin.end();
      } catch {
        // The process may already be gone; exit is awaited below.
      }
    }
    await this.#exitPromise;
    void graceMs;
  }

  #scheduleClose(graceMs: number): void {
    if (this.#exitInfo !== undefined) return;
    const now = performance.now();
    const killAt = now + Math.max(0, graceMs - 100);
    if (this.#forceKillAt === undefined || killAt < this.#forceKillAt) {
      if (this.#forceKillTimer !== undefined) clearTimeout(this.#forceKillTimer);
      this.#forceKillAt = killAt;
      const delay = Math.max(0, killAt - now);
      if (delay <= 0) {
        this.#forceKillTimer = undefined;
        this.#forceKillAt = undefined;
        this.#kill();
      } else {
        this.#forceKillTimer = setTimeout(() => {
          this.#forceKillTimer = undefined;
          this.#forceKillAt = undefined;
          this.#kill();
        }, delay);
      }
    }
    const deadlineAt = now + Math.max(0, graceMs);
    if (this.#closeDeadlineAt === undefined || deadlineAt < this.#closeDeadlineAt) {
      if (this.#closeDeadlineTimer !== undefined) clearTimeout(this.#closeDeadlineTimer);
      this.#closeDeadlineAt = deadlineAt;
      const delay = Math.max(0, deadlineAt - now);
      if (delay <= 0) {
        this.#closeDeadlineTimer = undefined;
        this.#closeDeadlineAt = undefined;
        this.#finishDeadline();
      } else {
        this.#closeDeadlineTimer = setTimeout(() => {
          this.#closeDeadlineTimer = undefined;
          this.#closeDeadlineAt = undefined;
          this.#finishDeadline();
        }, delay);
      }
    }
  }

  #finishDeadline(): void {
    if (this.#exitInfo !== undefined) return;
    if (!this.#exited) {
      // Never report an exit before the OS does: send SIGKILL and keep waiting for exit, so a
      // caller resolving close(0) finds the child already gone.
      this.#kill();
      return;
    }
    // The child has exited; finish with its recorded status so inherited pipes held by a
    // grandchild cannot extend close past graceMs.
    this.#finish(this.#exitCode ?? null, this.#exitSignal ?? null);
  }

  #kill(): void {
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // The process already exited.
    }
  }

  #writeLine(line: string): void {
    if (this.#exited || this.#child.stdin.destroyed || this.#child.stdin.writableEnded) {
      throw new AcpProcessError(
        this.#exitInfo !== undefined
          ? this.exitMessage(this.#exitInfo)
          : `${this.#commandName} ACP process is not running`,
      );
    }
    this.#child.stdin.write(line, (error) => {
      if (error !== null && error !== undefined) {
        // A write failure is followed by the process exit; pending requests reject there.
      }
    });
  }

  #receive(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) break;
      let line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length === 0) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      this.#dispatch(message);
    }
  }

  #dispatch(message: unknown): void {
    if (typeof message !== "object" || message === null) return;
    const record = message as Record<string, unknown>;
    const id = record.id;
    const method = record.method;
    if (typeof method === "string") {
      if (typeof id === "number" || typeof id === "string") {
        void this.#answerRequest(id, method, record.params);
      } else {
        try {
          this.#handlers.onNotification(method, record.params);
        } catch {
          // A notification listener failure must not break framing for later messages.
        }
      }
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    const error = record.error;
    if (typeof error === "object" && error !== null) {
      const failure = error as { code?: unknown; message?: unknown };
      const code = typeof failure.code === "number" ? failure.code : -32603;
      const messageText =
        typeof failure.message === "string" ? failure.message : "the ACP request failed";
      pending.reject(new AcpRpcError(code, messageText));
      return;
    }
    pending.resolve(record.result);
  }

  async #answerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.#handlers.onRequest(method, params);
      try {
        this.#writeLine(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      } catch {
        // The process closed before the reply could be written.
      }
    } catch (error) {
      const code = error instanceof AcpRpcError ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      try {
        this.#writeLine(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
      } catch {
        // The process closed before the reply could be written.
      }
    }
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      pending.reject(error);
    }
    this.#pending.clear();
  }
}
