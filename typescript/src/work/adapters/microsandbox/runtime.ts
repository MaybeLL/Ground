import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { posix } from "node:path";
import type * as MicrosandboxModule from "microsandbox";
import { KeyedMutex } from "../keyed-mutex.js";
import {
  SandboxRuntimeError,
  type ForkResult,
  type ForkTarget,
  type JobLaunchSpec,
  type JobObservation,
  type LogChunk,
  type RuntimeDescriptor,
  type RuntimeInstance,
  type RuntimeInstanceState,
  type RuntimeOwner,
  type SandboxLaunchSpec,
  type SandboxRuntimeV2,
  type TerminalEvent,
  type TerminalSession,
} from "../../ports/index.js";

const LABEL_LEDGER = "grounds.ledger_id";
const LABEL_SANDBOX = "grounds.sandbox_id";
const LABEL_FORKED_FROM = "grounds.forked_from";

type Sdk = typeof MicrosandboxModule;
type MsbSandbox = MicrosandboxModule.Sandbox;
type MsbStatus = MicrosandboxModule.SandboxStatus;

let cachedSdk: Promise<Sdk> | undefined;

async function loadMicrosandboxSdk(): Promise<Sdk> {
  if (!cachedSdk) {
    cachedSdk = import("microsandbox").catch(err => {
      cachedSdk = undefined;
      throw new SandboxRuntimeError(
        "unavailable",
        `microsandbox optional runtime is not installed or failed to load: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  return cachedSdk;
}

export interface MicrosandboxProbe {
  readonly available: boolean;
  readonly reason?: string;
}

/**
 * Check whether the host can run Microsandbox hardware microVMs
 * (Apple Silicon on macOS or KVM on Linux) and whether the optional package is installed.
 */
export async function probeMicrosandbox(): Promise<MicrosandboxProbe> {
  if (process.platform === "darwin") {
    if (process.arch !== "arm64") {
      return { available: false, reason: "microsandbox requires Apple Silicon (arm64) on macOS" };
    }
    try {
      const hvSupport = execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_support"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (hvSupport !== "1") {
        return { available: false, reason: `microsandbox requires macOS Hypervisor.framework support (kern.hv_support=${hvSupport || "0"})` };
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { available: false, reason: `microsandbox requires macOS Hypervisor.framework support (kern.hv_support unavailable: ${detail})` };
    }
  } else if (process.platform === "linux") {
    try {
      accessSync("/dev/kvm", fsConstants.R_OK | fsConstants.W_OK);
    } catch {
      return { available: false, reason: "microsandbox requires accessible /dev/kvm on Linux" };
    }
  } else {
    return { available: false, reason: `microsandbox is unsupported on platform ${process.platform}` };
  }
  try {
    await loadMicrosandboxSdk();
    return { available: true };
  } catch (err) {
    return { available: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function mapSandboxState(status: MsbStatus): RuntimeInstanceState {
  switch (status) {
    case "running":
    case "starting":
    case "draining":
      return "running";
    case "paused":
      return "paused";
    case "crashed":
      return "crashed";
    case "created":
    case "stopped":
      return "stopped";
  }
}

function safeSlug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "sb";
}

function mapSdkError(err: unknown, fallbackCode: SandboxRuntimeError["code"] = "unavailable"): SandboxRuntimeError {
  if (err instanceof SandboxRuntimeError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string } | null)?.code;
  if (code === "sandbox_not_found" || /not found|enoent|no such file/i.test(msg)) {
    return new SandboxRuntimeError("not-found", msg);
  }
  if (/read-only file system|erofs|permission denied|already exists|not running|conflict/i.test(msg)) {
    return new SandboxRuntimeError("conflict", msg);
  }
  if (/invalid/i.test(msg)) {
    return new SandboxRuntimeError("invalid", msg);
  }
  return new SandboxRuntimeError(fallbackCode, msg);
}

export interface MicrosandboxAdapterOptions {
  readonly hostId?: string;
  readonly runtimeId?: string;
  /** Optional prefix to isolate test sandboxes without colliding with user sandboxes. */
  readonly namePrefix?: string;
}

/**
 * `SandboxRuntimeV2` implementation backed by `microsandbox` (libkrun hardware microVMs).
 *
 * Enforces ADR 0004 & 0005 invariants at the adapter boundary:
 * - Resolves host mount paths with `realpathSync` (defending against symlink traversal).
 * - Binds `stdinNull()` for all `headless` jobs so non-interactive agents never hang on EOF.
 * - Injects resolved secrets strictly through Microsandbox's host TLS proxy (never plaintext env).
 * - Verifies ledger/sandbox ownership before every mutation, file I/O, or job operation.
 */
export class MicrosandboxAdapter implements SandboxRuntimeV2 {
  private readonly hostId: string;
  private readonly runtimeId: string;
  private readonly namePrefix: string;
  private readonly mutex = new KeyedMutex();
  /** Tracks live forked child owners created in this process whose config labels inherited parent metadata. */
  private readonly forkedLedger = new Map<string, string>();

  constructor(options: MicrosandboxAdapterOptions = {}) {
    this.hostId = options.hostId ?? hostname();
    this.runtimeId = options.runtimeId ?? "microsandbox-local";
    this.namePrefix = options.namePrefix ?? "grounds";
  }

  /** Deterministic, <= 64-char Microsandbox name scoped to `(ledgerId, sandboxId)`. */
  sandboxName(owner: RuntimeOwner): string {
    const digest = createHash("sha256").update(`${owner.ledgerId}\0${owner.sandboxId}`).digest("hex").slice(0, 16);
    const prefix = safeSlug(this.namePrefix).slice(0, 14);
    return `${prefix}-${digest}-${safeSlug(owner.sandboxId)}`;
  }

  async describe(): Promise<RuntimeDescriptor> {
    return {
      backend: "microsandbox",
      location: { hostId: this.hostId, runtimeId: this.runtimeId },
      capabilities: {
        isolation: "microvm",
        supportsLiveFork: true,
        supportsSecretProxy: true,
        supportsDevcontainer: false,
        supportsDetachedJobAttach: true,
      },
    };
  }

  async exclusive<T>(owner: RuntimeOwner, fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(this.sandboxName(owner), fn);
  }

  async ensureUp(owner: RuntimeOwner, spec: SandboxLaunchSpec): Promise<RuntimeInstance> {
    if (spec.environment.format !== "grounds.oci/v1") {
      throw new SandboxRuntimeError("unsupported-environment", `microsandbox does not support ${spec.environment.format}; use docker runtime for devcontainer.json`);
    }
    const sdk = await loadMicrosandboxSdk();
    const name = this.sandboxName(owner);

    // If an owned instance is already running, return it idempotently.
    const existing = await this.findOwnedSandbox(sdk, owner, name);
    if (existing) {
      const info = await existing.info();
      if (mapSandboxState(info.status) === "running") {
        return { instanceId: existing.id, state: "running", isolation: "microvm" };
      }
      if (info.status === "paused") {
        await existing.resume();
        return { instanceId: existing.id, state: "running", isolation: "microvm" };
      }
    }

    const env = spec.environment;
    const imageRef = env.imageDigest && !env.image.includes("@") ? `${env.image}@${env.imageDigest}` : env.image;

    let builder = sdk.Sandbox.builder(name)
      .image(imageRef)
      .detached(spec.detached)
      .label(LABEL_LEDGER, owner.ledgerId)
      .label(LABEL_SANDBOX, owner.sandboxId)
      .replace();

    if (env.cpus !== undefined) builder = builder.cpus(env.cpus);
    if (env.memoryMib !== undefined) builder = builder.memory(env.memoryMib);
    if (env.workdir !== undefined) builder = builder.workdir(env.workdir);

    // Canonicalize every bind-mount host path so macOS /var -> /private/var symlinks work cleanly.
    for (const mount of spec.mounts) {
      let canonicalHost: string;
      try {
        canonicalHost = realpathSync(mount.hostPath);
      } catch (err) {
        throw new SandboxRuntimeError("invalid", `mount host path "${mount.hostPath}" cannot be resolved: ${err instanceof Error ? err.message : String(err)}`);
      }
      builder = builder.volume(mount.guestPath, m => {
        const bound = m.bind(canonicalHost);
        return mount.mode === "ro" ? bound.readonly() : bound;
      });
    }

    // Plaintext environment variables (never secrets).
    if (spec.env && Object.keys(spec.env).length > 0) {
      builder = builder.envs({ ...spec.env });
    }

    // Network policy mapping.
    if (env.network.mode === "disabled") {
      builder = builder.disableNetwork();
    } else if (env.network.mode === "allowlist") {
      const allowHosts = env.network.allowHosts;
      builder = builder.network(nb => {
        const pb = new sdk.NetworkPolicyBuilder()
          .defaultDeny()
          .egress(r => {
            // Allow DNS resolution so domain-based allowlist rules can resolve.
            r.udp().port(53).allow(d => d.any());
            r.tcp().port(53).allow(d => d.any());
            return r;
          })
          .egress(r => {
            for (const host of allowHosts) {
              if (host.startsWith("*.")) r.allowDomainSuffix(host.slice(2));
              else r.allowDomain(host);
            }
            return r;
          });
        return nb.policyFromBuilder(pb);
      });
    } else if (spec.allowHostLoopback) {
      builder = builder.network(nb => nb.policy(sdk.NetworkPolicy.fromProfiles(["public", "host"])));
    }

    // Host secret proxy (real values never enter guest env or filesystem).
    if (spec.secrets && spec.secrets.length > 0) {
      for (const secret of spec.secrets) {
        builder = builder.secret(s => {
          let sb = s
            .env(secret.slot.envVar)
            .value(secret.value)
            .requireTlsIdentity(secret.requireTlsIdentity ?? true)
            .substituteInHeaders(true);
          for (const host of secret.slot.allowedHosts) {
            sb = sb.allow(host);
          }
          if (secret.slot.headerFields && secret.slot.headerFields.length > 0) {
            sb = sb.substituteInHeaderFields([...secret.slot.headerFields]);
          }
          return sb;
        });
      }
    }

    try {
      const sb = await builder.create();
      const info = await sb.info();
      return {
        instanceId: sb.id,
        state: mapSandboxState(info.status),
        isolation: "microvm",
      };
    } catch (err) {
      throw mapSdkError(err, "unavailable");
    }
  }

  async observe(owner: RuntimeOwner): Promise<RuntimeInstance | null> {
    const sdk = await loadMicrosandboxSdk();
    const sb = await this.findOwnedSandbox(sdk, owner, this.sandboxName(owner));
    if (!sb) return null;
    try {
      const info = await sb.info();
      return {
        instanceId: sb.id,
        state: mapSandboxState(info.status),
        isolation: "microvm",
      };
    } catch (err) {
      throw mapSdkError(err);
    }
  }

  async pause(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const sb = await this.requireOwned(owner, instanceId);
    try { await sb.pause(); } catch (err) { throw mapSdkError(err); }
  }

  async resume(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const sb = await this.requireOwned(owner, instanceId);
    try { await sb.resume(); } catch (err) { throw mapSdkError(err); }
  }

  async stop(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const sb = await this.requireOwned(owner, instanceId);
    try { await sb.stopWithTimeout(10_000); } catch {
      try { await sb.killWithTimeout(5_000); } catch (err) { throw mapSdkError(err); }
    }
  }

  async destroy(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const sdk = await loadMicrosandboxSdk();
    const sb = await this.requireOwned(owner, instanceId);
    const name = this.sandboxName(owner);
    try {
      await sb.destroy();
    } catch {
      try { await sdk.Sandbox.remove(name); } catch (err) { throw mapSdkError(err); }
    } finally {
      this.forkedLedger.delete(name);
    }
  }

  /**
   * Live-fork a running Microsandbox rootfs into parallel isolated children.
   * Note (microsandbox 0.8.4): upstream refuses to fork sandboxes configured with
   * host-backed secrets, TLS interception, or non-default network policies.
   */
  async forkMany(sourceOwner: RuntimeOwner, sourceInstanceId: string, targets: readonly ForkTarget[]): Promise<readonly ForkResult[]> {
    const source = await this.requireOwned(sourceOwner, sourceInstanceId);
    const childNames = targets.map(t => this.sandboxName(t.owner));
    let outcomes;
    try {
      outcomes = await source.forkMany(childNames);
    } catch (err) {
      throw mapSdkError(err, "conflict");
    }
    const results: ForkResult[] = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      const outcome = outcomes[i];
      if (!outcome || outcome.error || !outcome.sandbox) {
        results.push({ owner: target.owner, error: outcome?.error?.message ?? "fork failed" });
        continue;
      }
      this.forkedLedger.set(childNames[i]!, target.owner.ledgerId);
      const info = await outcome.sandbox.info();
      results.push({
        owner: target.owner,
        instance: {
          instanceId: outcome.sandbox.id,
          state: mapSandboxState(info.status),
          isolation: "microvm",
        },
      });
    }
    return results;
  }

  async writeFiles(owner: RuntimeOwner, instanceId: string, files: readonly { guestPath: string; content: Uint8Array }[]): Promise<void> {
    const sb = await this.requireOwned(owner, instanceId);
    const fsOps = sb.fs();
    for (const file of files) {
      try {
        const dir = posix.dirname(file.guestPath);
        if (dir && dir !== "/" && dir !== ".") {
          await fsOps.mkdir(dir).catch(() => {});
        }
        await fsOps.write(file.guestPath, file.content);
      } catch (err) {
        throw mapSdkError(err, "conflict");
      }
    }
  }

  async readFiles(owner: RuntimeOwner, instanceId: string, guestPaths: readonly string[]): Promise<readonly { guestPath: string; content: Uint8Array }[]> {
    const sb = await this.requireOwned(owner, instanceId);
    const fsOps = sb.fs();
    const out: { guestPath: string; content: Uint8Array }[] = [];
    for (const guestPath of guestPaths) {
      try {
        const bytes = await fsOps.read(guestPath);
        out.push({ guestPath, content: new Uint8Array(bytes) });
      } catch (err) {
        throw mapSdkError(err, "not-found");
      }
    }
    return out;
  }

  async startJob(owner: RuntimeOwner, instanceId: string, spec: JobLaunchSpec): Promise<{ readonly jobId: string; readonly runtimeBootId?: string }> {
    if (spec.argv.length === 0) {
      throw new SandboxRuntimeError("invalid", "job argv must contain at least one command element");
    }
    const sb = await this.requireOwned(owner, instanceId);
    const [cmd, ...args] = spec.argv as [string, ...string[]];
    try {
      const job = await sb.execDetachedWith(cmd, b => {
        let next = args.length > 0 ? b.args(args) : b;
        if (spec.cwd) next = next.cwd(spec.cwd);
        if (spec.env && Object.keys(spec.env).length > 0) next = next.envs({ ...spec.env });
        if (spec.timeoutMs !== undefined) next = next.timeoutMilliseconds(spec.timeoutMs);
        // Critical ADR 0004/0005 invariant: headless jobs MUST bind stdinNull()
        // when no stdinText is provided so non-interactive agents (like `pi --print`)
        // never block waiting for EOF; stdin-fed providers (`codex`, `claude-code`)
        // receive bounded stdinBytes with immediate EOF.
        return spec.mode === "headless"
          ? (spec.stdinText !== undefined ? next.stdinBytes(Buffer.from(spec.stdinText, "utf8")) : next.stdinNull())
          : next.tty(true).stdinPipe();
      });
      const info = await job.inspect();
      return {
        jobId: job.id,
        ...(info.runtimeBootId ? { runtimeBootId: info.runtimeBootId } : {}),
      };
    } catch (err) {
      throw mapSdkError(err, "unavailable");
    }
  }

  async inspectJob(owner: RuntimeOwner, instanceId: string, jobId: string): Promise<JobObservation> {
    const sb = await this.requireOwned(owner, instanceId);
    try {
      const job = await sb.getJob(jobId);
      const info = await job.inspect();
      return toJobObservation(info);
    } catch (err) {
      throw mapSdkError(err, "not-found");
    }
  }

  async killJob(owner: RuntimeOwner, instanceId: string, jobId: string, force = false): Promise<void> {
    const sb = await this.requireOwned(owner, instanceId);
    try {
      const job = await sb.getJob(jobId);
      if (force) await job.kill();
      else await job.signal(15);
    } catch (err) {
      throw mapSdkError(err, "conflict");
    }
  }

  async *streamLogs(owner: RuntimeOwner, instanceId: string, jobId: string, opts?: { fromCursor?: string; follow?: boolean }): AsyncIterable<LogChunk> {
    const sb = await this.requireOwned(owner, instanceId);
    const job = await sb.getJob(jobId);
    if (opts?.follow) {
      const stream = await job.followLogs({ ...(opts.fromCursor ? { fromCursor: opts.fromCursor } : {}) });
      try {
        for await (const entry of stream) {
          yield toLogChunk(entry);
        }
      } finally {
        await stream.close().catch(() => {});
      }
      return;
    }
    const entries = await job.logs({ ...(opts?.fromCursor ? { fromCursor: opts.fromCursor } : {}) });
    for (const entry of entries) {
      yield toLogChunk(entry);
    }
  }

  async attachJob(owner: RuntimeOwner, instanceId: string, jobId: string, opts: { access: "readonly" | "interactive"; replayBytes?: number }): Promise<TerminalSession> {
    const sb = await this.requireOwned(owner, instanceId);
    try {
      const job = await sb.getJob(jobId);
      const attachment = await job.attachWith(b => {
        let next = b.readOnly(opts.access === "readonly");
        if (opts.replayBytes !== undefined) next = next.replayRecent(opts.replayBytes);
        return next;
      });
      return wrapAttachment(attachment, opts.access);
    } catch (err) {
      throw mapSdkError(err, "conflict");
    }
  }

  async openInteractiveShell(owner: RuntimeOwner, instanceId: string, opts?: { cwd?: string; argv?: readonly string[] }): Promise<TerminalSession> {
    const { jobId } = await this.startJob(owner, instanceId, {
      argv: opts?.argv && opts.argv.length > 0 ? opts.argv : ["/bin/sh"],
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      mode: "interactive",
    });
    return this.attachJob(owner, instanceId, jobId, { access: "interactive", replayBytes: 4096 });
  }

  private async findOwnedSandbox(sdk: Sdk, owner: RuntimeOwner, name: string): Promise<MsbSandbox | null> {
    let sb: MsbSandbox;
    try {
      sb = await sdk.Sandbox.get(name);
    } catch (err) {
      const mapped = mapSdkError(err, "unavailable");
      if (mapped.code === "not-found") return null;
      throw mapped;
    }
    try {
      const cfg = await sb.config();
      const labels = cfg.spec.labels ?? {};
      const ledgerMatches = labels[LABEL_LEDGER] === owner.ledgerId || this.forkedLedger.get(name) === owner.ledgerId;
      const sandboxMatches = labels[LABEL_SANDBOX] === owner.sandboxId || this.forkedLedger.has(name) || Boolean(labels[LABEL_FORKED_FROM]);
      if (!ledgerMatches || !sandboxMatches) return null;
      return sb;
    } catch (err) {
      const mapped = mapSdkError(err, "unavailable");
      if (mapped.code === "not-found") return null;
      throw mapped;
    }
  }

  private async requireOwned(owner: RuntimeOwner, instanceId: string): Promise<MsbSandbox> {
    const sdk = await loadMicrosandboxSdk();
    const name = this.sandboxName(owner);
    const sb = await this.findOwnedSandbox(sdk, owner, name);
    if (sb && sb.id === instanceId) return sb;

    // Distinguish ownership mismatch from missing instance cleanly.
    try {
      const page = await sdk.Sandbox.list();
      if (page.sandboxes.some(other => other.id === instanceId)) {
        throw new SandboxRuntimeError("ownership-mismatch", `sandbox instance ${instanceId} does not belong to ${owner.ledgerId}/${owner.sandboxId}`);
      }
    } catch (err) {
      if (err instanceof SandboxRuntimeError) throw err;
    }
    throw new SandboxRuntimeError("not-found", `sandbox instance ${instanceId} not found`);
  }
}

function toJobObservation(info: MicrosandboxModule.JobInfo): JobObservation {
  return {
    jobId: info.id,
    state: info.state,
    ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
    ...(info.timedOut ? { timedOut: true } : {}),
    ...(info.runtimeBootId ? { runtimeBootId: info.runtimeBootId } : {}),
    ...(info.error ? { detail: info.error } : {}),
  };
}

function toLogChunk(entry: MicrosandboxModule.JobLogEntry): LogChunk {
  const source: LogChunk["source"] =
    entry.source === "stderr" ? "stderr" : entry.source === "output" ? "output" : "stdout";
  return {
    cursor: entry.cursor,
    timestamp: entry.timestamp,
    source,
    data: new Uint8Array(entry.data),
  };
}

function wrapAttachment(attachment: MicrosandboxModule.JobAttachment, access: "readonly" | "interactive"): TerminalSession {
  const events: AsyncIterable<TerminalEvent> = {
    async *[Symbol.asyncIterator]() {
      for await (const ev of attachment) {
        if (ev.type === "output") {
          yield { type: "output", chunk: toLogChunk(ev.value) };
        } else if (ev.type === "gap") {
          yield { type: "gap", cursor: ev.value.cursor };
        } else if (ev.type === "completed") {
          yield { type: "completed", observation: toJobObservation(ev.value) };
          break;
        }
      }
    },
  };
  const base: TerminalSession = {
    access,
    events,
    detach: () => attachment.detach(),
  };
  if (access === "interactive") {
    return {
      ...base,
      writeStdin: data => attachment.writeStdin(data),
      resize: (rows, cols) => attachment.resize(rows, cols),
    };
  }
  return base;
}
