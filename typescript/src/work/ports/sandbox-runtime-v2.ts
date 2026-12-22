import type { AnyEnvironmentContent, IsolationLevel, RuntimeBackend, RuntimePolicy, SecretSlotSpec } from "../domain/index.js";
import type { RuntimeOwner } from "./sandbox-runtime.js";

export type { RuntimePolicy };

/**
 * Deep sandbox runtime contract for Grounds v2 (ADR 0005).
 *
 * Hides backend-specific mechanics (Microsandbox libkrun microVMs, host path
 * canonicalization, detached Job streams, Docker/devcontainer orchestration)
 * behind four orthogonal capabilities:
 *   1. Backend identity & explicit capabilities (`describe`)
 *   2. Instance lifecycle & optional live forking (`ensureUp`/`observe`/...)
 *   3. Non-Git file I/O alongside RW/RO mounts (`writeFiles`/`readFiles`)
 *   4. Durable job observation & on-demand PTY intervention (`startJob`/`attachJob`/`openInteractiveShell`)
 */

export type SandboxRuntimeErrorCode =
  | "ownership-mismatch"
  | "secret-proxy-unsupported"
  | "unsupported-environment"
  | "not-found"
  | "conflict"
  | "invalid"
  | "unavailable";

export class SandboxRuntimeError extends Error {
  constructor(readonly code: SandboxRuntimeErrorCode, message: string) {
    super(message);
    this.name = "SandboxRuntimeError";
  }
}

export interface RuntimeCapabilities {
  readonly isolation: IsolationLevel;
  readonly supportsLiveFork: boolean;
  readonly supportsSecretProxy: boolean;
  readonly supportsDevcontainer: boolean;
  readonly supportsDetachedJobAttach: boolean;
}

export interface RuntimeDescriptor {
  readonly backend: RuntimeBackend;
  readonly location: { readonly hostId: string; readonly runtimeId: string };
  readonly capabilities: RuntimeCapabilities;
}

export interface MountSpec {
  readonly hostPath: string;
  readonly guestPath: string;
  readonly mode: "rw" | "ro";
}

/**
 * Resolved secret passed strictly in memory at launch time.
 * Adapters must never write `value` to logs, ledger records, or plaintext guest env.
 */
export interface ResolvedSecret {
  readonly slot: SecretSlotSpec;
  readonly value: string;
  /** Defaults to true (strict TLS identity). Set false only for host-loopback HTTP proxies. */
  readonly requireTlsIdentity?: boolean;
}

export interface SandboxLaunchSpec {
  readonly environment: AnyEnvironmentContent;
  readonly mounts: readonly MountSpec[];
  readonly env?: Readonly<Record<string, string>>;
  readonly secrets?: readonly ResolvedSecret[];
  /** Allow egress to host loopback (`host.microsandbox.internal`) under `network.mode === "default"`. */
  readonly allowHostLoopback?: boolean;
  readonly detached: boolean;
}

export type RuntimeInstanceState = "running" | "paused" | "stopped" | "crashed";

export interface RuntimeInstance {
  readonly instanceId: string;
  readonly state: RuntimeInstanceState;
  readonly runtimeBootId?: string;
  readonly isolation: IsolationLevel;
}

export interface JobLaunchSpec {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /**
   * "headless" runs non-interactively; when `stdinText` is omitted, adapters MUST bind
   * stdin to null (`/dev/null` / `stdinNull()`) so non-interactive agents (e.g. `pi --print`)
   * never hang waiting for EOF.
   */
  readonly mode: "headless" | "interactive";
  /**
   * Optional UTF-8 payload fed to stdin and immediately closed (EOF) in `headless` mode
   * (used by providers such as `codex` and `claude-code` that read prompts from stdin).
   */
  readonly stdinText?: string;
  readonly timeoutMs?: number;
}

export type JobState = "starting" | "running" | "exited" | "failed" | "lost";

export interface JobObservation {
  readonly jobId: string;
  readonly state: JobState;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly runtimeBootId?: string;
  readonly detail?: string;
}

export interface LogChunk {
  readonly cursor: string;
  readonly timestamp: number;
  readonly source: "stdout" | "stderr" | "output";
  readonly data: Uint8Array;
}

export type TerminalEvent =
  | { readonly type: "output"; readonly chunk: LogChunk }
  | { readonly type: "gap"; readonly cursor: string }
  | { readonly type: "completed"; readonly observation: JobObservation };

export interface ContainerPiPrepInput {
  readonly backend: RuntimeBackend;
  readonly image?: string;
  readonly networkMode: "default" | "disabled" | "allowlist";
  readonly baseArgv: readonly string[];
  readonly existingSecretEnvVars?: ReadonlySet<string>;
}

export interface ContainerPiPrepResult {
  readonly mounts: readonly MountSpec[];
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: readonly ResolvedSecret[];
  readonly argv: readonly string[];
  readonly allowHostLoopback: boolean;
  cleanup(): void;
}

export interface TerminalSession {
  readonly access: "readonly" | "interactive";
  readonly events: AsyncIterable<TerminalEvent>;
  /** Present only when `access === "interactive"`. */
  writeStdin?(data: Uint8Array): Promise<void>;
  /** Present only when `access === "interactive"`. */
  resize?(rows: number, cols: number): Promise<void>;
  /** Detach without terminating the underlying job or sandbox instance. */
  detach(): Promise<void>;
}

export interface ForkTarget {
  readonly owner: RuntimeOwner;
  readonly name: string;
}

export interface ForkResult {
  readonly owner: RuntimeOwner;
  readonly instance?: RuntimeInstance;
  readonly error?: string;
}

export interface SandboxRuntimeV2 {
  describe(): Promise<RuntimeDescriptor>;
  exclusive<T>(owner: RuntimeOwner, fn: () => Promise<T>): Promise<T>;

  // 1. Instance lifecycle
  ensureUp(owner: RuntimeOwner, spec: SandboxLaunchSpec): Promise<RuntimeInstance>;
  observe(owner: RuntimeOwner): Promise<RuntimeInstance | null>;
  pause(owner: RuntimeOwner, instanceId: string): Promise<void>;
  resume(owner: RuntimeOwner, instanceId: string): Promise<void>;
  stop(owner: RuntimeOwner, instanceId: string): Promise<void>;
  destroy(owner: RuntimeOwner, instanceId: string): Promise<void>;
  forkMany?(sourceOwner: RuntimeOwner, sourceInstanceId: string, targets: readonly ForkTarget[]): Promise<readonly ForkResult[]>;

  // 2. General non-Git file I/O
  writeFiles(owner: RuntimeOwner, instanceId: string, files: readonly { guestPath: string; content: Uint8Array }[]): Promise<void>;
  readFiles(owner: RuntimeOwner, instanceId: string, guestPaths: readonly string[]): Promise<readonly { guestPath: string; content: Uint8Array }[]>;

  // 3. Durable job observation & on-demand intervention
  startJob(owner: RuntimeOwner, instanceId: string, spec: JobLaunchSpec): Promise<{ readonly jobId: string; readonly runtimeBootId?: string }>;
  inspectJob(owner: RuntimeOwner, instanceId: string, jobId: string): Promise<JobObservation>;
  killJob(owner: RuntimeOwner, instanceId: string, jobId: string, force?: boolean): Promise<void>;
  streamLogs(owner: RuntimeOwner, instanceId: string, jobId: string, opts?: { fromCursor?: string; follow?: boolean }): AsyncIterable<LogChunk>;
  attachJob(owner: RuntimeOwner, instanceId: string, jobId: string, opts: { access: "readonly" | "interactive"; replayBytes?: number }): Promise<TerminalSession>;
  openInteractiveShell(owner: RuntimeOwner, instanceId: string, opts?: { cwd?: string; argv?: readonly string[] }): Promise<TerminalSession>;
}
