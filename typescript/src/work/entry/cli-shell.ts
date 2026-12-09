// Native CLI interactive PTY bridge for `grounds work shell --run <id>` (ADR 0006).
// Bridges local terminal stdin (raw mode when TTY), stdout, and resize events to
// `ContainerIntervention.openShell()`, automatically recording and closing the audited
// `container-shell` intervention and detaching without stopping the container.
import type { Outcome, WorkApplication } from "../application/index.js";

export interface CliTerminalInput extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): void;
}

export interface CliTerminalOutput extends NodeJS.WritableStream {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
}

export interface CliTerminalIO {
  readonly stdin: CliTerminalInput;
  readonly stdout: CliTerminalOutput;
  readonly stderr: NodeJS.WritableStream;
  readonly signal?: AbortSignal;
  readonly onSignal?: (sig: "SIGINT" | "SIGTERM", listener: () => void) => () => void;
}

export interface RunCliShellOptions {
  readonly app: WorkApplication;
  readonly requestId: string;
  readonly runId: string;
  readonly actor: string;
  readonly reason: string;
  readonly cwd?: string;
  readonly argv?: readonly string[];
  readonly terminal?: CliTerminalIO;
}

export interface CliShellResult {
  readonly runId: string;
  readonly executionId: string;
  readonly interventionId: string;
  readonly autonomy: string;
  readonly instanceId: string;
  readonly backend: string;
  readonly detached: true;
  readonly state?: string;
  readonly exitCode?: number;
}

export function defaultCliTerminalIO(signal?: AbortSignal): CliTerminalIO {
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    ...(signal ? { signal } : {}),
    onSignal(sig, listener) {
      process.on(sig, listener);
      return () => {
        process.off(sig, listener);
      };
    },
  };
}

export async function runCliContainerShell(options: RunCliShellOptions): Promise<Outcome<CliShellResult>> {
  const { app, requestId, runId, actor, reason, cwd, argv } = options;
  const io = options.terminal ?? defaultCliTerminalIO();

  // 1. Hard-reject experiment runs BEFORE resolving or touching any container runtime (ADR 0006).
  const inspected = await app.intervention.inspect(runId);
  if (!inspected.ok) return inspected;
  if (inspected.value.inExperiment) {
    return { ok: false, error: { code: "forbidden", message: "evaluation batches forbid interactive container shells" } };
  }

  // 2. Resolve the SandboxRuntimeV2 backend and running container instance for this run.
  const target = await app.workbench.resolveRuntimeTarget(runId);
  if (!target.ok) return target;

  // 3. Open the audited interactive shell via ContainerIntervention (verifies running state first).
  const opened = await app.intervention.openShell({
    requestId,
    runId,
    actor,
    reason,
    runtime: target.value.runtime,
    ...(cwd ? { cwd } : {}),
    ...(argv && argv.length > 0 ? { argv } : {}),
  });
  if (!opened.ok) return opened;

  const { intervention, session } = opened.value;
  const encoder = new TextEncoder();

  let detached = false;
  let resolveDetachSignal!: () => void;
  const detachSignal = new Promise<void>(resolve => {
    resolveDetachSignal = resolve;
  });
  const detachOnce = async () => {
    if (detached) return;
    detached = true;
    resolveDetachSignal();
    try {
      await session.detach();
    } catch {
      // Best-effort detach on exit/abort.
    }
  };

  io.stderr.write(
    `Attached to ${target.value.backend} container ${target.value.instanceId} ` +
      `(intervention ${intervention.interventionId}, autonomy=${intervention.autonomy}). ` +
      `Exit the shell to detach without stopping the container.\n`,
  );

  let rawEnabled = false;
  const isRawCapable = Boolean(io.stdin.isTTY && typeof io.stdin.setRawMode === "function");

  const onData = (chunk: Buffer | string) => {
    if (detached || !session.writeStdin) return;
    const bytes = typeof chunk === "string"
      ? encoder.encode(chunk)
      : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    void session.writeStdin(bytes).catch(() => {});
  };

  const syncSize = () => {
    if (detached || !session.resize) return;
    const rows = io.stdout.rows;
    const cols = io.stdout.columns;
    if (typeof rows === "number" && typeof cols === "number" && rows > 0 && cols > 0) {
      void session.resize(Math.floor(rows), Math.floor(cols)).catch(() => {});
    }
  };

  const onAbort = () => {
    void detachOnce();
  };

  const cleanups: Array<() => void> = [];
  let finalState: string | undefined;
  let finalExitCode: number | undefined;

  try {
    if (isRawCapable) {
      io.stdin.setRawMode!(true);
      rawEnabled = true;
    }

    syncSize();
    io.stdout.on("resize", syncSize);
    cleanups.push(() => io.stdout.off("resize", syncSize));

    io.stdin.on("data", onData);
    io.stdin.resume();
    cleanups.push(() => {
      io.stdin.off("data", onData);
      io.stdin.pause();
    });

    if (io.signal) {
      if (io.signal.aborted) {
        await detachOnce();
      } else {
        io.signal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => io.signal!.removeEventListener("abort", onAbort));
      }
    }

    if (io.onSignal) {
      cleanups.push(io.onSignal("SIGTERM", onAbort));
      // When stdin is in raw TTY mode, Ctrl+C travels as 0x03 inside the container instead of SIGINT;
      // still handle external SIGINT cleanly so we detach and restore terminal state.
      cleanups.push(io.onSignal("SIGINT", onAbort));
    }

    if (!detached) {
      const iterator = session.events[Symbol.asyncIterator]();
      const abortResult = detachSignal.then(() => ({ done: true as const, value: undefined }));
      try {
        while (!detached) {
          const next = await Promise.race([iterator.next(), abortResult]);
          if (detached || next.done) break;
          const ev = next.value;
          if (ev.type === "output") {
            io.stdout.write(Buffer.from(ev.chunk.data));
          } else if (ev.type === "completed") {
            finalState = ev.observation.state;
            finalExitCode = ev.observation.exitCode;
            break;
          }
        }
      } finally {
        void iterator.return?.().catch(() => {});
      }
    }
  } finally {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (rawEnabled && typeof io.stdin.setRawMode === "function") {
      try {
        io.stdin.setRawMode(false);
      } catch {
        // Ignore terminal restore error if stream already closed.
      }
    }
    await detachOnce();
  }

  return {
    ok: true,
    value: {
      runId,
      executionId: intervention.executionId,
      interventionId: intervention.interventionId,
      autonomy: intervention.autonomy,
      instanceId: target.value.instanceId,
      backend: target.value.backend,
      detached: true,
      ...(finalState !== undefined ? { state: finalState } : {}),
      ...(finalExitCode !== undefined ? { exitCode: finalExitCode } : {}),
    },
  };
}
