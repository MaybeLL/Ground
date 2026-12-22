// SandboxRuntimeV2-backed managed task execution driver (ADR 0005 & ADR 0007 S2).
// Drives `grounds.oci/v1` (Microsandbox microVM preferred / Docker v2 fallback)
// and `grounds.host/v1` (opt-in host execution) runs end-to-end without touching
// legacy DevcontainerRuntime.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  attachSandbox,
  isTerminal,
  markReady,
  parseEnvironmentContent,
  requestSandbox,
  type AnyEnvironmentContent,
  type IsolationLevel,
  type RuntimeBackend,
  type RuntimePolicy,
} from "../domain/index.js";
import { finalMessageSlot, parseManagedDeclaration } from "../domain/managed-delivery.js";
import {
  blobChunkBytes,
  collectJobOutput,
  decodeProviderJsonl,
  SandboxRuntimeError,
  type AgentProvider,
  type BlobSource,
  type CapturedTrace,
  type CodeArchivePort,
  type ContainerPiPrepInput,
  type ContainerPiPrepResult,
  type MountSpec,
  type ProviderName,
  type ResolvedSecret,
  type WorkUnitOfWork,
} from "../ports/index.js";
import type { ManagedContext, ManagedWorkers } from "../application/managed-workers.js";
import { fail, fromRejection, succeed, type Outcome } from "../application/outcome.js";
import type { RuntimeRouter } from "../application/runtime-router.js";

const execFileAsync = promisify(execFile);

export interface SandboxV2TaskRunnerDeps {
  readonly units: WorkUnitOfWork;
  readonly workers: ManagedWorkers;
  readonly router: RuntimeRouter;
  readonly providers: Record<ProviderName, AgentProvider>;
  readonly archive?: CodeArchivePort;
  readonly ledgerId: () => Promise<string>;
  readonly now: () => string;
  readonly newId: () => string;
  /** Optional secret resolver (defaults to reading declared slot envVar from process.env in memory only). */
  readonly resolveSecret?: (envVar: string) => string | undefined;
  /** Optional command override (useful for tests or custom provider binaries). */
  readonly commandOverride?: (ctx: {
    provider: ProviderName;
    model?: string;
    prompt: string;
    defaultArgv: readonly string[];
    backend: RuntimeBackend;
  }) => readonly string[];
  /** Optional container preparation hook for bundled `pi` CLI + sanitized proxy secrets. */
  readonly prepareContainerPi?: (input: ContainerPiPrepInput) => ContainerPiPrepResult;
}

export interface SandboxV2RunResult {
  readonly runId: string;
  readonly executionId: string;
  readonly sandboxId: string;
  readonly backend: RuntimeBackend;
  readonly isolation: IsolationLevel;
  readonly fallbackFrom?: { readonly backend: RuntimeBackend; readonly reason: string };
  readonly status: "delivered" | "failed" | "cancelled";
  readonly stage: string;
}

function bytesBlobSource(bytes: Buffer): BlobSource {
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  return {
    digest,
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

function stagingRoot(): string {
  if (platform() === "darwin") {
    const dir = join(homedir(), ".cache", "grounds-v2-workspaces");
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  return tmpdir();
}

function buildWorkerPrompt(ctx: ManagedContext): string {
  const finalSlot = finalMessageSlot(ctx.task.kind, ctx.task.outputs ?? []);
  if (finalSlot) {
    return JSON.stringify({
      task: ctx.task.summary,
      criteria: ctx.task.criteria,
      context: ctx.task.context ?? "",
      outputContract: {
        type: "working",
        capture: "final-message",
        slot: finalSlot.key,
        instructions: "Answer the task directly in natural language or Markdown. Your final message will be archived automatically as answer.md.",
      },
    });
  }
  return JSON.stringify({
    task: ctx.task.summary,
    criteria: ctx.task.criteria,
    context: ctx.task.context ?? "",
    outputContract: {
      ...(ctx.task.outputs?.length
        ? { slots: ctx.task.outputs, artifacts: "Return artifacts as an array of {slot,files:[{path,source}]} relative to the workspace." }
        : {}),
      ...(ctx.task.kind === "working"
        ? { type: "working", instructions: "Write files in the current workspace directory and declare them in a final JSON object." }
        : { type: "coding", instructions: "Implement the task in /workspace, commit locally, and return JSON {candidate:{commit:\"<full-oid>\"}}." }),
    },
  });
}

function decodeProviderOutput(provider: AgentProvider, rawStdout: Buffer): {
  finalMessage: string;
  providerFailed: boolean;
  trace: CapturedTrace;
} {
  const decoded = decodeProviderJsonl(provider, rawStdout.toString("utf8"));
  const rawSource = bytesBlobSource(rawStdout);
  const eventsBuf = Buffer.from(decoded.normalizedLines.join("\n") + (decoded.normalizedLines.length ? "\n" : ""), "utf8");
  const eventsSource = bytesBlobSource(eventsBuf);

  const trace: CapturedTrace = {
    raw: rawSource,
    events: eventsSource,
    descriptor: {
      format: "grounds.provider-trace/v1",
      provider: provider.name,
      raw: { digest: rawSource.digest, byteLength: rawSource.byteLength, chunkCount: Math.ceil(rawSource.byteLength / blobChunkBytes) },
      events: { digest: eventsSource.digest, byteLength: eventsSource.byteLength, chunkCount: Math.ceil(eventsSource.byteLength / blobChunkBytes) },
      records: decoded.records,
      convertedRecords: decoded.convertedRecords,
      eventCount: decoded.eventCount,
      omissions: {
        invalidUtf8: 0,
        invalidJson: decoded.invalidJson,
        oversized: 0,
        unknownRecords: decoded.unknownRecords,
        unknownParts: decoded.unknownParts,
        unserializableParts: 0,
      },
      usage: decoded.usage,
    },
    async dispose() {},
  };

  return { finalMessage: decoded.finalMessage, providerFailed: decoded.providerFailed, trace };
}

function declaredCommitFromMessage(text: string): string | undefined {
  try {
    const trimmed = text.trim();
    const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
    const parsed = JSON.parse(fence ? fence[1]!.trim() : trimmed) as { candidate?: { commit?: unknown } };
    const oid = parsed?.candidate?.commit;
    return typeof oid === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ? oid : undefined;
  } catch {
    return undefined;
  }
}

async function prepareCodingClone(repositoryPath: string, baseline: string, targetDir: string): Promise<void> {
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  await execFileAsync("git", ["clone", "--no-hardlinks", "--quiet", repositoryPath, targetDir], { env: gitEnv });
  await execFileAsync("git", ["-C", targetDir, "checkout", "--quiet", baseline], { env: gitEnv });
}

async function verifyCodingCommit(workspaceDir: string, baseline: string, commit: string): Promise<boolean> {
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  try {
    const { stdout } = await execFileAsync("git", ["-C", workspaceDir, "rev-parse", "--verify", `${commit}^{commit}`], { env: gitEnv });
    if (stdout.trim() !== commit) return false;
    await execFileAsync("git", ["-C", workspaceDir, "merge-base", "--is-ancestor", baseline, commit], { env: gitEnv });
    return true;
  } catch {
    return false;
  }
}

export class SandboxV2TaskRunner {
  constructor(private readonly deps: SandboxV2TaskRunnerDeps) {}

  /** True when the run's resolved environment uses `grounds.oci/v1` or `grounds.host/v1` (handled by SandboxRuntimeV2). */
  async supports(runId: string): Promise<boolean> {
    const ctx = await this.deps.workers.context(runId);
    if (!ctx.ok || !ctx.value.run.environment) return false;
    const rev = ctx.value.run.environment.revision;
    const envRev = await this.deps.units.run("read", r => r.definitions.getRevision(rev.definitionId, rev.revisionId));
    const parsed = parseEnvironmentContent(envRev?.content);
    return parsed.ok && (parsed.value.format === "grounds.oci/v1" || parsed.value.format === "grounds.host/v1");
  }

  async run(input: {
    readonly runId: string;
    readonly policy?: RuntimePolicy;
    readonly timeoutMs?: number;
    readonly workspaceHostDir?: string;
    readonly extraEnv?: Readonly<Record<string, string>>;
  }): Promise<Outcome<SandboxV2RunResult>> {
    const contextRes = await this.deps.workers.context(input.runId);
    if (!contextRes.ok) return contextRes;
    const ctx = contextRes.value;

    if (isTerminal(ctx.run)) {
      return fail("conflict", `task run ${input.runId} is already ${ctx.run.status}`);
    }
    if (!ctx.run.environment) {
      return fail("invalid", "managed task run requires a resolved environment revision");
    }

    const envRev = await this.deps.units.run("read", r =>
      r.definitions.getRevision(ctx.run.environment!.revision.definitionId, ctx.run.environment!.revision.revisionId),
    );
    const parsedEnv = parseEnvironmentContent(envRev?.content);
    if (!envRev || !parsedEnv.ok) {
      return fail("conflict", "resolved environment revision cannot be parsed");
    }
    const environment: AnyEnvironmentContent = parsedEnv.value;
    if (environment.format === "grounds.devcontainer/v1") {
      return fail("unsupported", "grounds.devcontainer/v1 runs through legacy ManagedTaskDriver; use grounds.oci/v1 or grounds.host/v1 for SandboxRuntimeV2");
    }

    const selectedRes = await this.deps.router.select({
      policy: input.policy ?? "auto",
      environment,
    });
    if (!selectedRes.ok) return selectedRes;
    const selected = selectedRes.value;

    // Resolve declared OCI secret slots strictly in memory for Microsandbox TLS proxy.
    const secrets: ResolvedSecret[] = [];
    if (environment.format === "grounds.oci/v1" && environment.secretSlots?.length) {
      const resolver = this.deps.resolveSecret ?? ((name: string) => process.env[name]);
      for (const slot of environment.secretSlots) {
        const value = resolver(slot.envVar);
        if (!value) {
          return fail("invalid", `required secret slot "${slot.name}" (env ${slot.envVar}) is not set on the host`);
        }
        secrets.push({ slot, value });
      }
    }

    const provider = this.deps.providers[ctx.agent.provider];
    if (!provider) return fail("unsupported", `provider ${ctx.agent.provider} is not registered`);

    const ledgerId = await this.deps.ledgerId();
    const descriptor = await selected.runtime.describe();
    const ownsTempWorkspace = !input.workspaceHostDir;
    const workspaceDir = input.workspaceHostDir ?? mkdtempSync(join(stagingRoot(), "run-"));

    // For coding tasks, clone a self-contained Git checkout at the frozen baseline
    // so `/workspace/.git` works identically inside microVMs, Docker containers, and host.
    if (ctx.task.kind === "coding" && ownsTempWorkspace) {
      const baseline = ctx.job.baseline ?? ctx.baseline;
      if (!baseline || !ctx.job.repositoryPath) {
        rmSync(workspaceDir, { recursive: true, force: true });
        return fail("conflict", "managed coding run is missing repositoryPath or baseline commit");
      }
      // Remove empty temp dir so git clone can populate it cleanly
      rmSync(workspaceDir, { recursive: true, force: true });
      try {
        await prepareCodingClone(ctx.job.repositoryPath, baseline, workspaceDir);
      } catch (err) {
        rmSync(workspaceDir, { recursive: true, force: true });
        return fail("unavailable", `failed to prepare coding workspace clone: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 1. Provision Sandbox aggregate + start runtime instance
    let sandboxId = ctx.sandbox?.id;
    let instanceId = ctx.sandbox?.runtime?.instanceId;
    const owner = () => ({ ledgerId, sandboxId: sandboxId! });

    const prompt = buildWorkerPrompt(ctx);
    const promptInput = provider.promptInput ?? (ctx.agent.provider === "pi" ? "arg" : "stdin");
    const defaultArgv = promptInput === "arg"
      ? [...provider.command(ctx.agent.model), prompt]
      : [...provider.command(ctx.agent.model)];

    let piPrep: ContainerPiPrepResult | undefined;
    if (
      ctx.agent.provider === "pi" &&
      selected.backend !== "host" &&
      !this.deps.commandOverride &&
      this.deps.prepareContainerPi &&
      environment.format === "grounds.oci/v1"
    ) {
      piPrep = this.deps.prepareContainerPi({
        backend: selected.backend,
        image: environment.image,
        networkMode: environment.network.mode,
        baseArgv: defaultArgv,
        existingSecretEnvVars: new Set(secrets.map(s => s.slot.envVar)),
      });
    }

    const effectiveSecrets: ResolvedSecret[] = [...secrets, ...(piPrep?.secrets ?? [])];
    const effectiveEnv: Record<string, string> = { ...(piPrep?.env ?? {}), ...(input.extraEnv ?? {}) };
    const hasEffectiveEnv = Object.keys(effectiveEnv).length > 0;

    try {
      if (!sandboxId) {
        sandboxId = this.deps.newId();
        const at = this.deps.now();
        const created = requestSandbox({
          id: sandboxId,
          owner: { type: "task_run", id: ctx.run.id },
          retention: ctx.run.retention,
          location: {
            hostId: descriptor.location.hostId,
            daemonId: descriptor.location.runtimeId,
            runtimeId: descriptor.location.runtimeId,
          },
          at,
        });
        if (!created.ok) return fromRejection(created.error);
        const persisted = await this.deps.units.run("write", async r => {
          const run = await r.taskRuns.get(ctx.run.id, { lock: true });
          if (!run) return fail("not-found", "task run disappeared");
          const attached = attachSandbox(run, { sandboxId: sandboxId! });
          if (!attached.ok) return fromRejection(attached.error);
          await r.sandboxes.create(created.value.state);
          await r.taskRuns.save(attached.value.state, run.version);
          return succeed({});
        });
        if (!persisted.ok) return persisted;
      }

      if (!instanceId) {
        const mounts: MountSpec[] = [
          { hostPath: workspaceDir, guestPath: "/workspace", mode: "rw" },
          ...(piPrep?.mounts ?? []),
        ];
        const instance = await selected.runtime.ensureUp(owner(), {
          environment,
          mounts,
          ...(hasEffectiveEnv ? { env: effectiveEnv } : {}),
          ...(effectiveSecrets.length ? { secrets: effectiveSecrets } : {}),
          ...(piPrep?.allowHostLoopback ? { allowHostLoopback: true } : {}),
          detached: true,
        });
        instanceId = instance.instanceId;

        const marked = await this.deps.units.run("write", async r => {
          const sb = await r.sandboxes.get(sandboxId!, { lock: true });
          if (!sb) return fail("not-found", "sandbox disappeared");
          if (sb.phase === "ready" && sb.runtime) return succeed({});
          const ready = markReady(sb, {
            workspace: { ref: workspaceDir, origin: "own" },
            runtime: {
              instanceId: instanceId!,
              environmentRevisionId: envRev.id,
              backend: selected.backend,
              isolation: selected.isolation,
            },
            at: this.deps.now(),
          });
          if (!ready.ok) return fromRejection(ready.error);
          await r.sandboxes.save(ready.value.state, sb.version);
          return succeed({});
        });
        if (!marked.ok) return marked;
      }

      // 2. Reserve lease + launch headless provider job
      const runnerId = `v2-${ctx.exec.id}`;
      const reserved = await this.deps.workers.reserve(ctx.run.id, runnerId, ledgerId);
      if (!reserved.ok) return reserved;

      const argv = this.deps.commandOverride
        ? [...this.deps.commandOverride({
            provider: ctx.agent.provider,
            ...(ctx.agent.model ? { model: ctx.agent.model } : {}),
            prompt,
            defaultArgv,
            backend: selected.backend,
          })]
        : (piPrep?.argv ?? defaultArgv);

      const workdir = environment.format === "grounds.oci/v1"
        ? (environment.workdir ?? "/workspace")
        : "/workspace";

      let job: { readonly jobId: string; readonly runtimeBootId?: string };
      try {
        job = await selected.runtime.startJob(owner(), instanceId, {
          argv,
          cwd: workdir,
          mode: "headless",
          ...(promptInput === "stdin" ? { stdinText: prompt } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(hasEffectiveEnv ? { env: effectiveEnv } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof SandboxRuntimeError || /exec_failed|ENOENT|No such file/i.test(msg)) {
          const hint = /No such file|ENOENT/i.test(msg)
            ? ` (command "${argv[0]}" is not installed in the container image)`
            : "";
          return fail("unavailable", `failed to launch container job: ${msg}${hint}`);
        }
        throw err;
      }

      const begun = await this.deps.workers.begin(ctx.run.id, runnerId, job.jobId);
      if (!begun.ok) return begun;

      // 3. Stream logs until job finishes
      const collected = await collectJobOutput(selected.runtime, owner(), instanceId, job.jobId, input.timeoutMs ?? 60_000);
      const obs = collected.observation;
      const rawStdout = Buffer.from(collected.stdout);
      const rawStderr = Buffer.from(collected.stderr);
      const decoded = decodeProviderOutput(provider, rawStdout);
      const exitCode = obs.exitCode ?? (obs.state === "exited" ? 0 : 1);
      const outcome: "succeeded" | "failed" = exitCode === 0 && !decoded.providerFailed && obs.state === "exited" ? "succeeded" : "failed";

      // 4. Freeze output, metrics, and artifacts / Git candidate commit
      const finalSlot = finalMessageSlot(ctx.task.kind, ctx.task.outputs ?? []);
      let rejected = false;
      let commit: string | undefined;
      let artifactEntries: { slot: string; files: { path: string; source: BlobSource }[] }[] = [];

      if (finalSlot) {
        const hasAnswer = outcome === "succeeded" && decoded.finalMessage.trim().length > 0;
        rejected = !hasAnswer;
        if (hasAnswer) {
          artifactEntries = [{
            slot: finalSlot.key,
            files: [{ path: "answer.md", source: bytesBlobSource(Buffer.from(decoded.finalMessage, "utf8")) }],
          }];
        }
      } else {
        const decl = parseManagedDeclaration(decoded.finalMessage, ctx.task.kind, ctx.task.outputs ?? []);
        commit = decl?.commit ?? (!ctx.task.outputs?.length && ctx.task.kind === "coding" ? declaredCommitFromMessage(decoded.finalMessage) : undefined);
        if (ctx.task.kind === "coding" && !commit) {
          rejected = true;
        }
        if (ctx.task.outputs?.length && !decl) {
          rejected = true;
        }
        if (!rejected && decl?.artifacts.length) {
          try {
            for (const entry of decl.artifacts) {
              const guestPaths = entry.files.map(f => `/workspace/${f.source}`);
              const read = await selected.runtime.readFiles(owner(), instanceId, guestPaths);
              artifactEntries.push({
                slot: entry.slot,
                files: entry.files.map((f, idx) => ({
                  path: f.path,
                  source: bytesBlobSource(Buffer.from(read[idx]!.content)),
                })),
              });
            }
          } catch {
            rejected = true;
            artifactEntries = [];
          }
        }
      }

      const outSource = bytesBlobSource(Buffer.from(decoded.finalMessage, "utf8"));
      const errSource = bytesBlobSource(rawStderr);
      const frozen = await this.deps.workers.freezeOutput(
        ctx.run.id,
        job.jobId,
        decoded.trace,
        outSource,
        errSource,
        outcome,
        commit,
        rejected,
        artifactEntries,
      );
      if (!frozen.ok) return frozen;

      // 5. Publish verified coding candidate commit to GitTagArchive (after freezing output/trace)
      let candidate: { id: string; receipt: string } | undefined;
      if (ctx.task.kind === "coding" && commit && !rejected) {
        const baseline = ctx.job.baseline ?? ctx.baseline;
        const remote = ctx.job.remote;
        if (!baseline || !remote || !this.deps.archive) {
          rejected = true;
        } else {
          const validCommit = await verifyCodingCommit(workspaceDir, baseline, commit);
          if (!validCommit) {
            rejected = true;
          } else {
            const deliveryId = this.deps.newId();
            const archived = await this.deps.archive.archive({
              repositoryPath: workspaceDir,
              remote,
              deliveryId,
              commit,
            });
            if (archived.status === "confirmed") {
              candidate = { id: deliveryId, receipt: archived.receipt };
            } else if (archived.status === "unavailable") {
              const blocked = await this.deps.workers.archiveUnavailable(ctx.run.id, archived.reason);
              if (!blocked.ok) return blocked;
              return fail("unavailable", archived.reason);
            } else {
              rejected = true;
            }
          }
        }
      }

      const finished = await this.deps.workers.finish(ctx.run.id, job.jobId, candidate, rejected);
      if (!finished.ok) return finished;

      return succeed({
        runId: finished.value.runId,
        executionId: finished.value.executionId,
        sandboxId: sandboxId!,
        backend: selected.backend,
        isolation: selected.isolation,
        ...(selected.fallbackFrom ? { fallbackFrom: selected.fallbackFrom } : {}),
        status: finished.value.status as "delivered" | "failed" | "cancelled",
        stage: finished.value.stage,
      });
    } finally {
      if (ctx.run.retention === "release") {
        if (instanceId && sandboxId) {
          await selected.runtime.destroy(owner(), instanceId).catch(() => {});
        }
        if (ownsTempWorkspace) {
          rmSync(workspaceDir, { recursive: true, force: true });
        }
      }
      piPrep?.cleanup();
    }
  }
}
