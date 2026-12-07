// Explicit opt-in host runtime implementing SandboxRuntimeV2 (ADR 0007 §1.2).
// Intended for QA / Skill / MCP evaluations and containerless fallback.
// Always declares isolation: "host", never accepts OCI secret proxy or network allowlist.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { KeyedMutex } from "../keyed-mutex.js";
import {
  SandboxRuntimeError,
  type JobLaunchSpec,
  type JobObservation,
  type LogChunk,
  type RuntimeDescriptor,
  type RuntimeInstance,
  type RuntimeOwner,
  type SandboxLaunchSpec,
  type SandboxRuntimeV2,
  type TerminalSession,
} from "../../ports/index.js";

interface HostJob {
  readonly jobId: string;
  readonly child: ChildProcess;
  state: JobObservation["state"];
  exitCode?: number;
  timedOut?: boolean;
  detail?: string;
  readonly chunks: LogChunk[];
  readonly waiters: Array<() => void>;
}

interface HostInstance {
  readonly ownerKey: string;
  readonly instanceId: string;
  readonly workdir: string;
  readonly ownsDir: boolean;
  readonly env: Record<string, string>;
  state: RuntimeInstance["state"];
  readonly jobs: Map<string, HostJob>;
}

export async function probeHostRuntime(): Promise<{ available: true }> {
  return { available: true };
}

export class HostRuntimeAdapter implements SandboxRuntimeV2 {
  private readonly hostId = hostname();
  private readonly instances = new Map<string, HostInstance>();
  private readonly mutex = new KeyedMutex();

  private keyOf(owner: RuntimeOwner): string {
    return `${owner.ledgerId}\0${owner.sandboxId}`;
  }

  async describe(): Promise<RuntimeDescriptor> {
    return {
      backend: "host",
      location: { hostId: this.hostId, runtimeId: "host-local" },
      capabilities: {
        isolation: "host",
        supportsLiveFork: false,
        supportsSecretProxy: false,
        supportsDevcontainer: false,
        supportsDetachedJobAttach: false,
      },
    };
  }

  async exclusive<T>(owner: RuntimeOwner, fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(this.keyOf(owner), fn);
  }

  async ensureUp(owner: RuntimeOwner, spec: SandboxLaunchSpec): Promise<RuntimeInstance> {
    if (spec.secrets?.length) {
      throw new SandboxRuntimeError("secret-proxy-unsupported", "host runtime does not support TLS secret proxy; use microsandbox");
    }
    if (spec.environment.format === "grounds.devcontainer/v1") {
      throw new SandboxRuntimeError("unsupported-environment", "host runtime does not support grounds.devcontainer/v1");
    }
    if (spec.environment.format === "grounds.oci/v1" && spec.environment.network.mode !== "default") {
      throw new SandboxRuntimeError(
        "unsupported-environment",
        `host runtime cannot enforce OCI network mode "${spec.environment.network.mode}"; use microsandbox or docker`,
      );
    }
    const key = this.keyOf(owner);
    const existing = this.instances.get(key);
    if (existing) {
      existing.state = "running";
      return { instanceId: existing.instanceId, state: existing.state, isolation: "host" };
    }

    const rwMount = spec.mounts.find(m => m.mode === "rw");
    let workdir: string;
    let ownsDir = false;
    if (rwMount) {
      workdir = resolve(rwMount.hostPath);
      mkdirSync(workdir, { recursive: true });
    } else if (spec.environment.format === "grounds.host/v1" && spec.environment.workdir) {
      workdir = resolve(spec.environment.workdir);
      mkdirSync(workdir, { recursive: true });
    } else {
      workdir = mkdtempSync(join(tmpdir(), "grounds-host-"));
      ownsDir = true;
    }

    const baseEnv: Record<string, string> = {};
    if (spec.environment.format === "grounds.host/v1" && spec.environment.inheritEnv) {
      for (const name of spec.environment.inheritEnv) {
        if (process.env[name] !== undefined) baseEnv[name] = process.env[name]!;
      }
      if (process.env.PATH && !baseEnv.PATH) baseEnv.PATH = process.env.PATH;
    } else {
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) baseEnv[k] = v;
      }
    }
    const env = { ...baseEnv, ...(spec.env ?? {}) };

    const instance: HostInstance = {
      ownerKey: key,
      instanceId: `host-${randomUUID()}`,
      workdir,
      ownsDir,
      env,
      state: "running",
      jobs: new Map(),
    };
    this.instances.set(key, instance);
    return { instanceId: instance.instanceId, state: "running", isolation: "host" };
  }

  async observe(owner: RuntimeOwner): Promise<RuntimeInstance | null> {
    const inst = this.instances.get(this.keyOf(owner));
    return inst ? { instanceId: inst.instanceId, state: inst.state, isolation: "host" } : null;
  }

  private require(owner: RuntimeOwner, instanceId: string): HostInstance {
    const inst = this.instances.get(this.keyOf(owner));
    if (!inst || inst.instanceId !== instanceId) {
      throw new SandboxRuntimeError("not-found", `host instance ${instanceId} not found for owner ${owner.sandboxId}`);
    }
    return inst;
  }

  async pause(owner: RuntimeOwner, instanceId: string): Promise<void> {
    this.require(owner, instanceId).state = "paused";
  }

  async resume(owner: RuntimeOwner, instanceId: string): Promise<void> {
    this.require(owner, instanceId).state = "running";
  }

  async stop(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const inst = this.require(owner, instanceId);
    for (const job of inst.jobs.values()) {
      if (job.state === "running" || job.state === "starting") {
        job.child.kill("SIGKILL");
      }
    }
    inst.state = "stopped";
  }

  async destroy(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const inst = this.require(owner, instanceId);
    await this.stop(owner, instanceId);
    this.instances.delete(inst.ownerKey);
    if (inst.ownsDir) rmSync(inst.workdir, { recursive: true, force: true });
  }

  private resolveGuestPath(inst: HostInstance, guestPath: string): string {
    const normalized = guestPath.startsWith("/workspace/")
      ? guestPath.slice("/workspace/".length)
      : guestPath === "/workspace"
        ? "."
        : guestPath.startsWith("/")
          ? guestPath.slice(1)
          : guestPath;
    const clean = posix.normalize(normalized);
    if (clean.startsWith("..") || isAbsolute(clean)) {
      throw new SandboxRuntimeError("invalid", `path escapes workspace: ${guestPath}`);
    }
    return join(inst.workdir, ...clean.split("/"));
  }

  async writeFiles(owner: RuntimeOwner, instanceId: string, files: readonly { guestPath: string; content: Uint8Array }[]): Promise<void> {
    const inst = this.require(owner, instanceId);
    for (const f of files) {
      const target = this.resolveGuestPath(inst, f.guestPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
    }
  }

  async readFiles(owner: RuntimeOwner, instanceId: string, guestPaths: readonly string[]): Promise<readonly { guestPath: string; content: Uint8Array }[]> {
    const inst = this.require(owner, instanceId);
    return guestPaths.map(guestPath => ({
      guestPath,
      content: new Uint8Array(readFileSync(this.resolveGuestPath(inst, guestPath))),
    }));
  }

  async startJob(owner: RuntimeOwner, instanceId: string, spec: JobLaunchSpec): Promise<{ readonly jobId: string }> {
    const inst = this.require(owner, instanceId);
    if (!spec.argv.length) throw new SandboxRuntimeError("invalid", "job argv must be non-empty");
    const cwd = spec.cwd && spec.cwd !== "/workspace" && spec.cwd !== "/tmp"
      ? (isAbsolute(spec.cwd) ? spec.cwd : join(inst.workdir, spec.cwd))
      : inst.workdir;
    const jobId = `host-job-${randomUUID()}`;
    const needsStdin = spec.mode !== "headless" || spec.stdinText !== undefined;
    const child = spawn(spec.argv[0]!, [...spec.argv.slice(1)], {
      cwd,
      stdio: [needsStdin ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...inst.env, ...(spec.env ?? {}) },
    });
    if (spec.mode === "headless" && spec.stdinText !== undefined) {
      child.stdin?.end(spec.stdinText, "utf8");
    }

    const job: HostJob = {
      jobId,
      child,
      state: "running",
      chunks: [],
      waiters: [],
    };
    const notify = () => {
      while (job.waiters.length) job.waiters.shift()!();
    };
    const push = (source: "stdout" | "stderr", buf: Buffer) => {
      job.chunks.push({
        cursor: String(job.chunks.length + 1),
        timestamp: Date.now(),
        source,
        data: new Uint8Array(buf),
      });
      notify();
    };

    const timer = spec.timeoutMs
      ? setTimeout(() => {
          job.timedOut = true;
          job.child.kill("SIGKILL");
        }, spec.timeoutMs)
      : undefined;

    child.stdout?.on("data", chunk => push("stdout", Buffer.from(chunk)));
    child.stderr?.on("data", chunk => push("stderr", Buffer.from(chunk)));
    child.on("error", err => {
      if (timer) clearTimeout(timer);
      job.state = "failed";
      job.detail = err.message;
      notify();
    });
    child.on("close", code => {
      if (timer) clearTimeout(timer);
      if (job.state === "running" || job.state === "starting") {
        job.exitCode = code ?? 1;
        job.state = job.timedOut ? "failed" : "exited";
        if (job.timedOut) job.detail = `timed out after ${spec.timeoutMs}ms`;
      }
      notify();
    });

    inst.jobs.set(jobId, job);
    return { jobId };
  }

  async inspectJob(owner: RuntimeOwner, instanceId: string, jobId: string): Promise<JobObservation> {
    const inst = this.require(owner, instanceId);
    const job = inst.jobs.get(jobId);
    if (!job) throw new SandboxRuntimeError("not-found", `host job ${jobId} not found`);
    return {
      jobId: job.jobId,
      state: job.state,
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      ...(job.timedOut ? { timedOut: true } : {}),
      ...(job.detail ? { detail: job.detail } : {}),
    };
  }

  async killJob(owner: RuntimeOwner, instanceId: string, jobId: string, force = false): Promise<void> {
    const inst = this.require(owner, instanceId);
    const job = inst.jobs.get(jobId);
    if (!job) throw new SandboxRuntimeError("not-found", `host job ${jobId} not found`);
    if (job.state === "running" || job.state === "starting") {
      job.child.kill(force ? "SIGKILL" : "SIGTERM");
    }
  }

  async *streamLogs(owner: RuntimeOwner, instanceId: string, jobId: string, opts?: { fromCursor?: string; follow?: boolean }): AsyncIterable<LogChunk> {
    const inst = this.require(owner, instanceId);
    const job = inst.jobs.get(jobId);
    if (!job) throw new SandboxRuntimeError("not-found", `host job ${jobId} not found`);
    let index = opts?.fromCursor ? Math.max(0, Number(opts.fromCursor) || 0) : 0;
    for (;;) {
      while (index < job.chunks.length) {
        yield job.chunks[index++]!;
      }
      if (!opts?.follow || (job.state !== "running" && job.state !== "starting")) break;
      await new Promise<void>(resolve => job.waiters.push(resolve));
    }
  }

  async attachJob(): Promise<TerminalSession> {
    throw new SandboxRuntimeError("unsupported-environment", "host runtime does not support detached PTY job attach; use microsandbox or docker");
  }

  async openInteractiveShell(): Promise<TerminalSession> {
    throw new SandboxRuntimeError("unsupported-environment", "host runtime has no container shell boundary; inspect the host workspace directly");
  }
}
