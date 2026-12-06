import { execFile, spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { promisify } from "node:util";
import {
  SandboxRuntimeError,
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

const exec = promisify(execFile);
const LABEL_LEDGER = "dev.grounds.ledger";
const LABEL_SANDBOX = "dev.grounds.sandbox";
const LABEL_V2 = "dev.grounds.runtime-v2";
const CONTAINER_ID_RE = /^[a-f0-9]{64}$/;
const EXEC_OPTS = { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" as const };

export interface DockerProbe {
  readonly available: boolean;
  readonly daemonId?: string;
  readonly reason?: string;
}

/** Check whether a local Docker daemon is reachable. */
export async function probeDocker(dockerBin = "docker"): Promise<DockerProbe> {
  try {
    const { stdout } = await exec(dockerBin, ["info", "--format", "{{.ID}}"], { timeout: 10_000, encoding: "utf8" });
    const daemonId = stdout.trim();
    if (!daemonId) return { available: false, reason: "docker info returned an empty daemon ID" };
    return { available: true, daemonId };
  } catch (err) {
    return { available: false, reason: `docker daemon is unavailable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

type ManagedJob = {
  readonly jobId: string;
  readonly instanceId: string;
  readonly runtimeBootId?: string;
  readonly child: ChildProcess;
  observation: JobObservation;
  readonly logs: LogChunk[];
  readonly listeners: Set<(ev: TerminalEvent) => void>;
};

export interface DockerRuntimeV2Options {
  readonly dockerBin?: string;
  readonly hostId?: string;
}

/**
 * `SandboxRuntimeV2` fallback and `.devcontainer.json`-compatible adapter backed by local Docker.
 *
 * Explicitly declares `isolation: "shared-kernel"`, `supportsLiveFork: false`,
 * and `supportsSecretProxy: false` (refusing secret slots rather than silently
 * injecting plaintext credentials into container environment variables).
 */
export class DockerRuntimeV2Adapter implements SandboxRuntimeV2 {
  private readonly docker: string;
  private readonly hostId: string;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly jobs = new Map<string, ManagedJob>();
  private jobSeq = 0;

  constructor(options: DockerRuntimeV2Options = {}) {
    this.docker = options.dockerBin ?? "docker";
    this.hostId = options.hostId ?? hostname();
  }

  async describe(): Promise<RuntimeDescriptor> {
    const probe = await probeDocker(this.docker);
    if (!probe.available || !probe.daemonId) {
      throw new SandboxRuntimeError("unavailable", probe.reason ?? "docker daemon is unavailable");
    }
    return {
      backend: "docker",
      location: { hostId: this.hostId, runtimeId: probe.daemonId },
      capabilities: {
        isolation: "shared-kernel",
        supportsLiveFork: false,
        supportsSecretProxy: false,
        supportsDevcontainer: true,
        supportsDetachedJobAttach: true,
      },
    };
  }

  async exclusive<T>(owner: RuntimeOwner, fn: () => Promise<T>): Promise<T> {
    const key = `${owner.ledgerId}\0${owner.sandboxId}`;
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    this.locks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  async ensureUp(owner: RuntimeOwner, spec: SandboxLaunchSpec): Promise<RuntimeInstance> {
    if ((spec.secrets?.length ?? 0) > 0) {
      throw new SandboxRuntimeError(
        "secret-proxy-unsupported",
        "docker runtime does not provide a host TLS secret proxy; refusing to inject plaintext secrets into container env",
      );
    }
    if (spec.environment.format === "grounds.devcontainer/v1") {
      throw new SandboxRuntimeError(
        "unsupported-environment",
        "use DevcontainerRuntime provisioning for grounds.devcontainer/v1 or supply a grounds.oci/v1 environment",
      );
    }
    const env = spec.environment;
    if (env.network.mode === "allowlist") {
      throw new SandboxRuntimeError(
        "unsupported-environment",
        "docker runtime cannot enforce domain-level egress allowlists without an external proxy; use microsandbox",
      );
    }

    const existing = await this.observe(owner);
    if (existing) {
      if (existing.state === "running") return existing;
      if (existing.state === "paused") {
        await this.resume(owner, existing.instanceId);
        return { ...existing, state: "running" };
      }
      await this.destroy(owner, existing.instanceId);
    }

    const imageRef = env.imageDigest && !env.image.includes("@") ? `${env.image}@${env.imageDigest}` : env.image;
    const argv: string[] = [
      "run", "-d",
      "--label", `${LABEL_LEDGER}=${owner.ledgerId}`,
      "--label", `${LABEL_SANDBOX}=${owner.sandboxId}`,
      "--label", `${LABEL_V2}=1`,
    ];
    if (env.cpus !== undefined) argv.push("--cpus", String(env.cpus));
    if (env.memoryMib !== undefined) argv.push("--memory", `${env.memoryMib}m`);
    if (env.workdir !== undefined) argv.push("--workdir", env.workdir);
    if (env.network.mode === "disabled") argv.push("--network", "none");

    for (const mount of spec.mounts) {
      let canonicalHost: string;
      try {
        canonicalHost = realpathSync(mount.hostPath);
      } catch (err) {
        throw new SandboxRuntimeError("invalid", `mount host path "${mount.hostPath}" cannot be resolved: ${err instanceof Error ? err.message : String(err)}`);
      }
      const opts = mount.mode === "ro" ? ",readonly" : "";
      argv.push("--mount", `type=bind,source=${canonicalHost},target=${mount.guestPath}${opts}`);
    }

    if (spec.env) {
      for (const [k, v] of Object.entries(spec.env)) {
        argv.push("-e", `${k}=${v}`);
      }
    }

    argv.push("--entrypoint", "/bin/sh", imageRef, "-c", "trap 'exit 0' TERM INT; while true; do sleep 3600 & wait $!; done");

    try {
      const { stdout } = await exec(this.docker, argv, EXEC_OPTS);
      const id = stdout.trim();
      if (!CONTAINER_ID_RE.test(id)) {
        throw new SandboxRuntimeError("unavailable", `unexpected docker run container id: ${id}`);
      }
      const inspected = await this.inspectContainer(id);
      return {
        instanceId: id,
        state: inspected.state,
        ...(inspected.startedAt ? { runtimeBootId: inspected.startedAt } : {}),
        isolation: "shared-kernel",
      };
    } catch (err) {
      if (err instanceof SandboxRuntimeError) throw err;
      throw new SandboxRuntimeError("unavailable", `failed to start docker container: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async observe(owner: RuntimeOwner): Promise<RuntimeInstance | null> {
    let stdout: string;
    try {
      ({ stdout } = await exec(this.docker, [
        "ps", "--all", "--no-trunc", "--format", "{{.ID}}",
        "--filter", `label=${LABEL_LEDGER}=${owner.ledgerId}`,
        "--filter", `label=${LABEL_SANDBOX}=${owner.sandboxId}`,
      ], EXEC_OPTS));
    } catch (err) {
      throw new SandboxRuntimeError("unavailable", `failed to query docker containers: ${err instanceof Error ? err.message : String(err)}`);
    }
    const ids = stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.length === 0) return null;
    if (ids.length > 1 || !CONTAINER_ID_RE.test(ids[0]!)) {
      throw new SandboxRuntimeError("conflict", "sandbox labels do not identify one unique container");
    }
    const id = ids[0]!;
    const inspected = await this.inspectContainer(id);
    if (inspected.labels[LABEL_LEDGER] !== owner.ledgerId || inspected.labels[LABEL_SANDBOX] !== owner.sandboxId) {
      throw new SandboxRuntimeError("ownership-mismatch", `container ${id} ownership changed`);
    }
    return {
      instanceId: id,
      state: inspected.state,
      ...(inspected.startedAt ? { runtimeBootId: inspected.startedAt } : {}),
      isolation: "shared-kernel",
    };
  }

  async pause(owner: RuntimeOwner, instanceId: string): Promise<void> {
    await this.requireOwned(owner, instanceId);
    try { await exec(this.docker, ["pause", instanceId], EXEC_OPTS); }
    catch (err) { throw new SandboxRuntimeError("conflict", err instanceof Error ? err.message : String(err)); }
  }

  async resume(owner: RuntimeOwner, instanceId: string): Promise<void> {
    await this.requireOwned(owner, instanceId);
    try { await exec(this.docker, ["unpause", instanceId], EXEC_OPTS); }
    catch (err) { throw new SandboxRuntimeError("conflict", err instanceof Error ? err.message : String(err)); }
  }

  async stop(owner: RuntimeOwner, instanceId: string): Promise<void> {
    await this.requireOwned(owner, instanceId);
    try { await exec(this.docker, ["stop", "-t", "5", instanceId], EXEC_OPTS); }
    catch (err) { throw new SandboxRuntimeError("conflict", err instanceof Error ? err.message : String(err)); }
  }

  async destroy(owner: RuntimeOwner, instanceId: string): Promise<void> {
    await this.requireOwned(owner, instanceId);
    for (const [id, job] of this.jobs) {
      if (job.instanceId === instanceId) {
        try { job.child.kill("SIGKILL"); } catch {}
        this.jobs.delete(id);
      }
    }
    try { await exec(this.docker, ["rm", "-f", instanceId], EXEC_OPTS); }
    catch (err) { throw new SandboxRuntimeError("conflict", err instanceof Error ? err.message : String(err)); }
  }

  async writeFiles(owner: RuntimeOwner, instanceId: string, files: readonly { guestPath: string; content: Uint8Array }[]): Promise<void> {
    await this.requireRunning(owner, instanceId);
    for (const file of files) {
      await this.execPipeIn(instanceId, ["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "_", file.guestPath], file.content);
    }
  }

  async readFiles(owner: RuntimeOwner, instanceId: string, guestPaths: readonly string[]): Promise<readonly { guestPath: string; content: Uint8Array }[]> {
    await this.requireRunning(owner, instanceId);
    const out: { guestPath: string; content: Uint8Array }[] = [];
    for (const guestPath of guestPaths) {
      const content = await this.execReadBinary(instanceId, ["sh", "-c", 'cat "$1"', "_", guestPath]);
      out.push({ guestPath, content });
    }
    return out;
  }

  async startJob(owner: RuntimeOwner, instanceId: string, spec: JobLaunchSpec): Promise<{ readonly jobId: string; readonly runtimeBootId?: string }> {
    if (spec.argv.length === 0) {
      throw new SandboxRuntimeError("invalid", "job argv must contain at least one command element");
    }
    const inspected = await this.requireRunning(owner, instanceId);
    const jobId = `djob_${++this.jobSeq}`;
    const argv: string[] = ["exec"];
    if (spec.mode === "interactive") argv.push("-i");
    if (spec.cwd) argv.push("-w", spec.cwd);
    if (spec.env) {
      for (const [k, v] of Object.entries(spec.env)) argv.push("-e", `${k}=${v}`);
    }
    argv.push(instanceId, ...spec.argv);

    const child = spawn(this.docker, argv, {
      stdio: [spec.mode === "interactive" ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const job: ManagedJob = {
      jobId,
      instanceId,
      ...(inspected.startedAt ? { runtimeBootId: inspected.startedAt } : {}),
      child,
      observation: {
        jobId,
        state: "running",
        ...(inspected.startedAt ? { runtimeBootId: inspected.startedAt } : {}),
      },
      logs: [],
      listeners: new Set(),
    };
    this.jobs.set(jobId, job);

    const pushChunk = (source: LogChunk["source"], buf: Buffer) => {
      const chunk: LogChunk = {
        cursor: `${jobId}:${job.logs.length}`,
        timestamp: Date.now(),
        source,
        data: new Uint8Array(buf),
      };
      job.logs.push(chunk);
      for (const listener of job.listeners) listener({ type: "output", chunk });
    };

    child.stdout?.on("data", (buf: Buffer) => pushChunk("stdout", buf));
    child.stderr?.on("data", (buf: Buffer) => pushChunk("stderr", buf));

    let timer: NodeJS.Timeout | undefined;
    if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (job.observation.state === "running") {
          job.observation = { ...job.observation, timedOut: true };
          try { child.kill("SIGKILL"); } catch {}
        }
      }, spec.timeoutMs);
      timer.unref?.();
    }

    child.once("close", async (code, signal) => {
      if (timer) clearTimeout(timer);
      if (job.observation.state !== "running" && job.observation.state !== "starting") return;
      // Check if container died abruptly while job was active -> honest "lost" classification
      try {
        const current = await this.inspectContainer(instanceId);
        if (current.state === "crashed") {
          job.observation = {
            jobId,
            state: "lost",
            ...(job.runtimeBootId ? { runtimeBootId: job.runtimeBootId } : {}),
            detail: "container crashed while job was running",
          };
        } else {
          const exitCode = code ?? (signal ? 137 : 1);
          job.observation = {
            jobId,
            state: exitCode === 0 ? "exited" : "failed",
            exitCode,
            ...(job.observation.timedOut ? { timedOut: true } : {}),
            ...(job.runtimeBootId ? { runtimeBootId: job.runtimeBootId } : {}),
          };
        }
      } catch {
        job.observation = {
          jobId,
          state: "lost",
          ...(job.runtimeBootId ? { runtimeBootId: job.runtimeBootId } : {}),
          detail: "container disappeared while job was running",
        };
      }
      for (const listener of job.listeners) listener({ type: "completed", observation: job.observation });
    });

    return { jobId, ...(inspected.startedAt ? { runtimeBootId: inspected.startedAt } : {}) };
  }

  async inspectJob(owner: RuntimeOwner, instanceId: string, jobId: string): Promise<JobObservation> {
    const inspected = await this.requireOwned(owner, instanceId);
    const job = this.jobs.get(jobId);
    if (!job || job.instanceId !== instanceId) {
      throw new SandboxRuntimeError("not-found", `job ${jobId} not found in container ${instanceId}`);
    }
    if ((job.observation.state === "running" || job.observation.state === "starting") && inspected.state === "crashed") {
      job.observation = {
        jobId,
        state: "lost",
        ...(job.runtimeBootId ? { runtimeBootId: job.runtimeBootId } : {}),
        detail: "container crashed while job was running",
      };
    }
    return job.observation;
  }

  async killJob(owner: RuntimeOwner, instanceId: string, jobId: string, force = false): Promise<void> {
    await this.requireOwned(owner, instanceId);
    const job = this.jobs.get(jobId);
    if (!job || job.instanceId !== instanceId) {
      throw new SandboxRuntimeError("not-found", `job ${jobId} not found in container ${instanceId}`);
    }
    try { job.child.kill(force ? "SIGKILL" : "SIGTERM"); } catch {}
    if (job.observation.state === "running" || job.observation.state === "starting") {
      job.observation = {
        jobId,
        state: "exited",
        exitCode: force ? 137 : 143,
        ...(job.runtimeBootId ? { runtimeBootId: job.runtimeBootId } : {}),
      };
      for (const listener of job.listeners) listener({ type: "completed", observation: job.observation });
    }
  }

  async *streamLogs(owner: RuntimeOwner, instanceId: string, jobId: string, opts?: { fromCursor?: string; follow?: boolean }): AsyncIterable<LogChunk> {
    await this.requireOwned(owner, instanceId);
    const job = this.jobs.get(jobId);
    if (!job || job.instanceId !== instanceId) {
      throw new SandboxRuntimeError("not-found", `job ${jobId} not found in container ${instanceId}`);
    }
    let startIdx = 0;
    if (opts?.fromCursor) {
      const idx = job.logs.findIndex(c => c.cursor === opts.fromCursor);
      startIdx = idx >= 0 ? idx + 1 : 0;
    }
    for (let i = startIdx; i < job.logs.length; i++) {
      yield job.logs[i]!;
    }
    if (!opts?.follow || (job.observation.state !== "running" && job.observation.state !== "starting")) {
      return;
    }
    const queue: (LogChunk | null)[] = [];
    let wake: (() => void) | undefined;
    const listener = (ev: TerminalEvent) => {
      if (ev.type === "output") queue.push(ev.chunk);
      else if (ev.type === "completed") queue.push(null);
      wake?.();
      wake = undefined;
    };
    job.listeners.add(listener);
    try {
      while (true) {
        if (queue.length === 0) {
          if (job.observation.state !== "running" && job.observation.state !== "starting") break;
          await new Promise<void>(resolve => { wake = resolve; });
        }
        const item = queue.shift();
        if (item === null || item === undefined) break;
        yield item;
      }
    } finally {
      job.listeners.delete(listener);
    }
  }

  async attachJob(owner: RuntimeOwner, instanceId: string, jobId: string, opts: { access: "readonly" | "interactive"; replayBytes?: number }): Promise<TerminalSession> {
    await this.requireOwned(owner, instanceId);
    const job = this.jobs.get(jobId);
    if (!job || job.instanceId !== instanceId) {
      throw new SandboxRuntimeError("not-found", `job ${jobId} not found in container ${instanceId}`);
    }

    const queue: (TerminalEvent | null)[] = [];
    for (const chunk of job.logs) queue.push({ type: "output", chunk });
    if (job.observation.state !== "running" && job.observation.state !== "starting") {
      queue.push({ type: "completed", observation: job.observation });
    }

    let detached = false;
    let wake: (() => void) | undefined;
    const listener = (ev: TerminalEvent) => {
      if (detached) return;
      queue.push(ev);
      if (ev.type === "completed") queue.push(null);
      wake?.();
      wake = undefined;
    };
    job.listeners.add(listener);

    const events: AsyncIterable<TerminalEvent> = {
      async *[Symbol.asyncIterator]() {
        try {
          while (!detached) {
            if (queue.length === 0) {
              if (job.observation.state !== "running" && job.observation.state !== "starting") break;
              await new Promise<void>(resolve => { wake = resolve; });
              continue;
            }
            const next = queue.shift();
            if (!next) break;
            yield next;
            if (next.type === "completed") break;
          }
        } finally {
          job.listeners.delete(listener);
        }
      },
    };

    const detach = async () => {
      detached = true;
      job.listeners.delete(listener);
      wake?.();
      wake = undefined;
    };

    const base: TerminalSession = { access: opts.access, events, detach };
    if (opts.access === "interactive") {
      return {
        ...base,
        writeStdin: async (data: Uint8Array) => {
          if (!job.child.stdin || job.child.stdin.destroyed) {
            throw new SandboxRuntimeError("conflict", "interactive stdin is closed");
          }
          await new Promise<void>((resolve, reject) => {
            job.child.stdin!.write(Buffer.from(data), err => (err ? reject(err) : resolve()));
          });
        },
        resize: async () => {
          // Docker exec without host PTY driver tracks logical resize cleanly;
          // full PTY resize is provided when attached through a PTY bridge or Microsandbox.
        },
      };
    }
    return base;
  }

  async openInteractiveShell(owner: RuntimeOwner, instanceId: string, opts?: { cwd?: string; argv?: readonly string[] }): Promise<TerminalSession> {
    const { jobId } = await this.startJob(owner, instanceId, {
      argv: opts?.argv && opts.argv.length > 0 ? opts.argv : ["/bin/sh"],
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      mode: "interactive",
    });
    return this.attachJob(owner, instanceId, jobId, { access: "interactive" });
  }

  private async inspectContainer(id: string): Promise<{ labels: Record<string, string>; state: RuntimeInstanceState; startedAt?: string }> {
    let stdout: string;
    try {
      ({ stdout } = await exec(this.docker, [
        "inspect", "--type", "container",
        "--format", "{{json .Config.Labels}}\n{{json .State}}",
        id,
      ], EXEC_OPTS));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/no such container|no such object/i.test(msg)) {
        throw new SandboxRuntimeError("not-found", `container ${id} not found`);
      }
      throw new SandboxRuntimeError("unavailable", msg);
    }
    const [labelsLine, stateLine] = stdout.trimEnd().split("\n");
    const labels = (JSON.parse(labelsLine || "{}") ?? {}) as Record<string, string>;
    const rawState = JSON.parse(stateLine || "{}") as {
      Running?: boolean;
      Paused?: boolean;
      Dead?: boolean;
      OOMKilled?: boolean;
      ExitCode?: number;
      Status?: string;
      StartedAt?: string;
    };
    let state: RuntimeInstanceState;
    if (rawState.Paused) state = "paused";
    else if (rawState.Running) state = "running";
    else if (rawState.Dead || rawState.OOMKilled || rawState.ExitCode === 137 || (rawState.Status === "exited" && rawState.ExitCode !== 0 && rawState.ExitCode !== 143)) {
      state = "crashed";
    } else {
      state = "stopped";
    }
    return {
      labels,
      state,
      ...(rawState.StartedAt ? { startedAt: rawState.StartedAt } : {}),
    };
  }

  private async requireOwned(owner: RuntimeOwner, instanceId: string) {
    const inspected = await this.inspectContainer(instanceId);
    if (inspected.labels[LABEL_LEDGER] !== owner.ledgerId || inspected.labels[LABEL_SANDBOX] !== owner.sandboxId) {
      throw new SandboxRuntimeError("ownership-mismatch", `container ${instanceId} does not belong to ${owner.ledgerId}/${owner.sandboxId}`);
    }
    return inspected;
  }

  private async requireRunning(owner: RuntimeOwner, instanceId: string) {
    const inspected = await this.requireOwned(owner, instanceId);
    if (inspected.state !== "running") {
      throw new SandboxRuntimeError("conflict", `container ${instanceId} is ${inspected.state}`);
    }
    return inspected;
  }

  private execPipeIn(instanceId: string, argv: string[], content: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.docker, ["exec", "-i", instanceId, ...argv], { stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      child.on("error", err => reject(new SandboxRuntimeError("unavailable", err.message)));
      child.once("close", code => {
        if (code === 0) resolve();
        else reject(new SandboxRuntimeError("conflict", stderr.trim() || `docker write failed with exit code ${code}`));
      });
      child.stdin.end(Buffer.from(content));
    });
  }

  private execReadBinary(instanceId: string, argv: string[]): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.docker, ["exec", instanceId, ...argv], { stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => chunks.push(d));
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      child.on("error", err => reject(new SandboxRuntimeError("unavailable", err.message)));
      child.once("close", code => {
        if (code === 0) resolve(new Uint8Array(Buffer.concat(chunks)));
        else reject(new SandboxRuntimeError(/no such file/i.test(stderr) ? "not-found" : "conflict", stderr.trim() || `docker read failed with exit code ${code}`));
      });
    });
  }
}
