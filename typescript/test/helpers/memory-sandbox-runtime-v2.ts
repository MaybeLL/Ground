import {
  SandboxRuntimeError,
  type ForkResult,
  type ForkTarget,
  type JobLaunchSpec,
  type JobObservation,
  type LogChunk,
  type RuntimeDescriptor,
  type RuntimeInstance,
  type RuntimeOwner,
  type SandboxLaunchSpec,
  type SandboxRuntimeV2,
  type TerminalEvent,
  type TerminalSession,
} from "../../src/work/ports/index.js";

type StoredJob = {
  jobId: string;
  spec: JobLaunchSpec;
  observation: JobObservation;
  logs: LogChunk[];
  stdinReceived: Uint8Array[];
  resizes: { rows: number; cols: number }[];
  detachedCount: number;
};

type StoredInstance = {
  ownerKey: string;
  owner: RuntimeOwner;
  instance: RuntimeInstance;
  spec: SandboxLaunchSpec;
  files: Map<string, Uint8Array>;
  jobs: Map<string, StoredJob>;
  shellsOpened: number;
};

const ownerKey = (owner: RuntimeOwner) => `${owner.ledgerId}::${owner.sandboxId}`;

export interface MemorySandboxRuntimeOptions {
  descriptor?: Partial<RuntimeDescriptor>;
}

/**
 * Deterministic in-memory reference implementation of `SandboxRuntimeV2`.
 * Supports simulating both `microsandbox` (microvm + fork + secret proxy) and
 * `docker` (shared-kernel + devcontainer) capability profiles, plus crash/lost faults.
 */
export class MemorySandboxRuntimeV2 implements SandboxRuntimeV2 {
  private readonly descriptor: RuntimeDescriptor;
  private readonly byOwner = new Map<string, StoredInstance>();
  private readonly byId = new Map<string, StoredInstance>();
  private seq = 0;

  constructor(options: MemorySandboxRuntimeOptions = {}) {
    const d = options.descriptor ?? {};
    this.descriptor = {
      backend: d.backend ?? "microsandbox",
      location: d.location ?? { hostId: "test-host", runtimeId: d.backend === "docker" ? "docker-local" : "microsandbox-local" },
      capabilities: d.capabilities ?? (d.backend === "docker"
        ? { isolation: "shared-kernel", supportsLiveFork: false, supportsSecretProxy: false, supportsDevcontainer: true, supportsDetachedJobAttach: true }
        : { isolation: "microvm", supportsLiveFork: true, supportsSecretProxy: true, supportsDevcontainer: false, supportsDetachedJobAttach: true }),
    };
  }

  async describe(): Promise<RuntimeDescriptor> {
    return this.descriptor;
  }

  async exclusive<T>(_owner: RuntimeOwner, fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  async ensureUp(owner: RuntimeOwner, spec: SandboxLaunchSpec): Promise<RuntimeInstance> {
    if (spec.environment.format === "grounds.devcontainer/v1" && !this.descriptor.capabilities.supportsDevcontainer) {
      throw new SandboxRuntimeError("unsupported-environment", `${this.descriptor.backend} does not support grounds.devcontainer/v1`);
    }
    if ((spec.secrets?.length ?? 0) > 0 && !this.descriptor.capabilities.supportsSecretProxy) {
      throw new SandboxRuntimeError("secret-proxy-unsupported", `${this.descriptor.backend} cannot protect secrets with a host TLS proxy`);
    }
    const key = ownerKey(owner);
    const existing = this.byOwner.get(key);
    if (existing && existing.instance.state === "running") {
      return existing.instance;
    }
    const id = `inst_${++this.seq}`;
    const bootId = `boot_${this.seq}`;
    const instance: RuntimeInstance = {
      instanceId: id,
      state: "running",
      runtimeBootId: bootId,
      isolation: this.descriptor.capabilities.isolation,
    };
    const stored: StoredInstance = {
      ownerKey: key,
      owner,
      instance,
      spec,
      files: new Map(),
      jobs: new Map(),
      shellsOpened: 0,
    };
    this.byOwner.set(key, stored);
    this.byId.set(id, stored);
    return instance;
  }

  async observe(owner: RuntimeOwner): Promise<RuntimeInstance | null> {
    return this.byOwner.get(ownerKey(owner))?.instance ?? null;
  }

  async pause(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const s = this.requireOwned(owner, instanceId);
    s.instance = { ...s.instance, state: "paused" };
  }

  async resume(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const s = this.requireOwned(owner, instanceId);
    s.instance = { ...s.instance, state: "running" };
  }

  async stop(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const s = this.requireOwned(owner, instanceId);
    s.instance = { ...s.instance, state: "stopped" };
  }

  async destroy(owner: RuntimeOwner, instanceId: string): Promise<void> {
    const s = this.requireOwned(owner, instanceId);
    this.byOwner.delete(s.ownerKey);
    this.byId.delete(s.instance.instanceId);
  }

  async forkMany(sourceOwner: RuntimeOwner, sourceInstanceId: string, targets: readonly ForkTarget[]): Promise<readonly ForkResult[]> {
    if (!this.descriptor.capabilities.supportsLiveFork) {
      throw new SandboxRuntimeError("conflict", `${this.descriptor.backend} does not support live forking`);
    }
    const source = this.requireOwned(sourceOwner, sourceInstanceId);
    if (source.instance.state !== "running") {
      throw new SandboxRuntimeError("conflict", "live fork requires a running source sandbox");
    }
    return targets.map(target => {
      const id = `inst_${++this.seq}`;
      const instance: RuntimeInstance = {
        instanceId: id,
        state: "running",
        runtimeBootId: `boot_${this.seq}`,
        isolation: this.descriptor.capabilities.isolation,
      };
      const clonedFiles = new Map<string, Uint8Array>();
      for (const [k, v] of source.files) clonedFiles.set(k, new Uint8Array(v));
      const stored: StoredInstance = {
        ownerKey: ownerKey(target.owner),
        owner: target.owner,
        instance,
        spec: source.spec,
        files: clonedFiles,
        jobs: new Map(),
        shellsOpened: 0,
      };
      this.byOwner.set(stored.ownerKey, stored);
      this.byId.set(id, stored);
      return { owner: target.owner, instance };
    });
  }

  async writeFiles(owner: RuntimeOwner, instanceId: string, files: readonly { guestPath: string; content: Uint8Array }[]): Promise<void> {
    const s = this.requireRunning(owner, instanceId);
    for (const file of files) {
      const roMount = s.spec.mounts.find(m => m.mode === "ro" && (file.guestPath === m.guestPath || file.guestPath.startsWith(m.guestPath + "/")));
      if (roMount) throw new SandboxRuntimeError("conflict", `cannot write under read-only mount ${roMount.guestPath}`);
      s.files.set(file.guestPath, new Uint8Array(file.content));
    }
  }

  async readFiles(owner: RuntimeOwner, instanceId: string, guestPaths: readonly string[]): Promise<readonly { guestPath: string; content: Uint8Array }[]> {
    const s = this.requireOwned(owner, instanceId);
    return guestPaths.map(guestPath => {
      const content = s.files.get(guestPath);
      if (!content) throw new SandboxRuntimeError("not-found", `guest file ${guestPath} not found`);
      return { guestPath, content: new Uint8Array(content) };
    });
  }

  async startJob(owner: RuntimeOwner, instanceId: string, spec: JobLaunchSpec): Promise<{ readonly jobId: string; readonly runtimeBootId?: string }> {
    const s = this.requireRunning(owner, instanceId);
    const jobId = `job_${++this.seq}`;
    const bootId = s.instance.runtimeBootId;
    const chunk: LogChunk = {
      cursor: `${jobId}:0`,
      timestamp: Date.now(),
      source: "stdout",
      data: new TextEncoder().encode(`started:${spec.argv.join(" ")}\n`),
    };
    const job: StoredJob = {
      jobId,
      spec,
      observation: { jobId, state: "running", runtimeBootId: bootId },
      logs: [chunk],
      stdinReceived: spec.stdinText !== undefined ? [new TextEncoder().encode(spec.stdinText)] : [],
      resizes: [],
      detachedCount: 0,
    };
    s.jobs.set(jobId, job);
    return { jobId, ...(bootId ? { runtimeBootId: bootId } : {}) };
  }

  async inspectJob(owner: RuntimeOwner, instanceId: string, jobId: string): Promise<JobObservation> {
    return this.requireJob(owner, instanceId, jobId).observation;
  }

  async killJob(owner: RuntimeOwner, instanceId: string, jobId: string): Promise<void> {
    const job = this.requireJob(owner, instanceId, jobId);
    if (job.observation.state === "running" || job.observation.state === "starting") {
      job.observation = { ...job.observation, state: "exited", exitCode: 137 };
    }
  }

  async *streamLogs(owner: RuntimeOwner, instanceId: string, jobId: string, opts?: { fromCursor?: string; follow?: boolean }): AsyncIterable<LogChunk> {
    const job = this.requireJob(owner, instanceId, jobId);
    let startIdx = 0;
    if (opts?.fromCursor) {
      const idx = job.logs.findIndex(c => c.cursor === opts.fromCursor);
      startIdx = idx >= 0 ? idx + 1 : 0;
    }
    for (let i = startIdx; i < job.logs.length; i++) {
      yield job.logs[i]!;
    }
  }

  async attachJob(owner: RuntimeOwner, instanceId: string, jobId: string, opts: { access: "readonly" | "interactive"; replayBytes?: number }): Promise<TerminalSession> {
    const job = this.requireJob(owner, instanceId, jobId);
    return this.makeSession(job, opts.access);
  }

  async openInteractiveShell(owner: RuntimeOwner, instanceId: string, opts?: { cwd?: string; argv?: readonly string[] }): Promise<TerminalSession> {
    const s = this.requireRunning(owner, instanceId);
    s.shellsOpened++;
    const { jobId } = await this.startJob(owner, instanceId, {
      argv: opts?.argv ?? ["/bin/sh"],
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      mode: "interactive",
    });
    const job = s.jobs.get(jobId)!;
    return this.makeSession(job, "interactive");
  }

  // ---- Fault injection helpers for deterministic crash/loss tests ---------

  simulateVmCrash(owner: RuntimeOwner): void {
    const s = this.byOwner.get(ownerKey(owner));
    if (!s) return;
    s.instance = { ...s.instance, state: "crashed" };
    for (const job of s.jobs.values()) {
      if (job.observation.state === "running" || job.observation.state === "starting") {
        job.observation = { ...job.observation, state: "lost", exitCode: undefined, detail: "microVM terminated unexpectedly" };
      }
    }
  }

  appendJobLog(owner: RuntimeOwner, instanceId: string, jobId: string, text: string, source: LogChunk["source"] = "stdout"): LogChunk {
    const job = this.requireJob(owner, instanceId, jobId);
    const chunk: LogChunk = {
      cursor: `${jobId}:${job.logs.length}`,
      timestamp: Date.now(),
      source,
      data: new TextEncoder().encode(text),
    };
    job.logs.push(chunk);
    return chunk;
  }

  completeJob(owner: RuntimeOwner, instanceId: string, jobId: string, exitCode = 0): void {
    const job = this.requireJob(owner, instanceId, jobId);
    job.observation = { ...job.observation, state: exitCode === 0 ? "exited" : "failed", exitCode };
  }

  inspectStoredJob(owner: RuntimeOwner, instanceId: string, jobId: string): Readonly<StoredJob> {
    return this.requireJob(owner, instanceId, jobId);
  }

  private makeSession(job: StoredJob, access: "readonly" | "interactive"): TerminalSession {
    const events: AsyncIterable<TerminalEvent> = {
      async *[Symbol.asyncIterator]() {
        for (const chunk of job.logs) yield { type: "output", chunk };
        if (job.observation.state !== "running" && job.observation.state !== "starting") {
          yield { type: "completed", observation: job.observation };
        }
      },
    };
    const base: TerminalSession = {
      access,
      events,
      detach: async () => {
        job.detachedCount++;
      },
    };
    if (access === "interactive") {
      return {
        ...base,
        writeStdin: async (data: Uint8Array) => {
          job.stdinReceived.push(new Uint8Array(data));
          job.logs.push({
            cursor: `${job.jobId}:${job.logs.length}`,
            timestamp: Date.now(),
            source: "output",
            data: new Uint8Array(data),
          });
        },
        resize: async (rows: number, cols: number) => {
          job.resizes.push({ rows, cols });
        },
      };
    }
    return base;
  }

  private requireOwned(owner: RuntimeOwner, instanceId: string): StoredInstance {
    const s = this.byId.get(instanceId);
    if (!s) throw new SandboxRuntimeError("not-found", `sandbox instance ${instanceId} does not exist`);
    if (s.ownerKey !== ownerKey(owner)) {
      throw new SandboxRuntimeError("ownership-mismatch", `sandbox instance ${instanceId} does not belong to ${owner.sandboxId}`);
    }
    return s;
  }

  private requireRunning(owner: RuntimeOwner, instanceId: string): StoredInstance {
    const s = this.requireOwned(owner, instanceId);
    if (s.instance.state !== "running") {
      throw new SandboxRuntimeError("conflict", `sandbox instance ${instanceId} is ${s.instance.state}`);
    }
    return s;
  }

  private requireJob(owner: RuntimeOwner, instanceId: string, jobId: string): StoredJob {
    const s = this.requireOwned(owner, instanceId);
    const job = s.jobs.get(jobId);
    if (!job) throw new SandboxRuntimeError("not-found", `job ${jobId} not found in instance ${instanceId}`);
    return job;
  }
}
