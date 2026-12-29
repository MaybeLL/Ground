// Concrete PiJudgePort implementation for both isolation tiers:
// 1. text-no-tools: runs `pi --print --mode json --offline --no-extensions --no-mcp --no-skills --no-context-files --no-tools`
//    with stdin closed (`ignore`) and decodes structured JSONL events + token usage.
// 2. container-readonly: acquires a SandboxRuntimeV2 container (Microsandbox preferred / Docker fallback),
//    mounts delivery and hidden grader materials with `readonly: true`, executes `pi --tools read,grep,find,ls`
//    in headless mode (`.stdinNull()`), collects JSONL events + usage, and always removes the ephemeral container.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { canonicalizeManagedRoot, dataLayout } from "../../../data-layout.js";
import { flockSync, lockContended } from "../../../native-binding.js";
import { ensureManagedSubdir, privateDirectory } from "../../../runtime-files.js";
import type {
  IsolationLevel,
  MaterialRepository,
  OciEnvironmentContent,
  RuntimeBackend,
  RuntimePolicy,
} from "../../domain/index.js";
import {
  collectJobOutput,
  decodeProviderJsonl,
  type CodeArchivePort,
  type JobObservation,
  type PiJudgeCandidateDelivery,
  type PiJudgeCheckCommandOutcome,
  type PiJudgeChecksRequest,
  type PiJudgeChecksResult,
  type PiJudgeContainerRequest,
  type PiJudgeExecutionResult,
  type PiJudgeFileEntry,
  type PiJudgeLockHandle,
  type PiJudgeOrphanCleanupRequest,
  type PiJudgePort,
  type PiJudgeTextRequest,
  type ResolvedSecret,
  type SandboxRuntimeV2,
} from "../../ports/index.js";
import { inspectionEnvironment } from "../git/inspection-environment.js";
import { exportVerificationTree } from "../git/material-workspaces.js";
import { decodeReceipt, deliveryIdOf, GitTagArchive } from "../git/tag-archive.js";
import { piProvider, piTextJudgeCommand } from "./pi.js";
import { DEFAULT_PI_OCI_IMAGE, resolveHostPiBundle, sanitizeHostPiConfig } from "./pi-container-support.js";

export { resolveHostPiBundle };

const execFileAsync = promisify(execFile);
const DEFAULT_JUDGE_IMAGE = DEFAULT_PI_OCI_IMAGE;
const MATERIAL_REPO_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const FULL_COMMIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_CHECK_STREAM_BYTES = 4 * 1024 * 1024;
const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const KILL_AWAIT_CAP_MS = 250;

type TreeArchive = {
  withTree<T>(
    repositoryPath: string,
    item: { id: string; receipt: string },
    read: (scratch: string, commit: string) => Promise<T>,
  ): Promise<T | { readonly status: "missing" | "unavailable" | "invalid"; readonly reason: string }>;
};

export interface PiJudgeRuntimeSelection {
  readonly backend: RuntimeBackend;
  readonly isolation: IsolationLevel;
  readonly runtime: SandboxRuntimeV2;
}

export interface PiJudgeRunnerOptions {
  /** Override `pi` executable path (e.g. for tests or custom installations). Defaults to `"pi"`. */
  readonly piBinary?: string;
  /** Extra args inserted before pi flags (e.g. `["/path/to/cli.js"]` when `piBinary` is `node`). */
  readonly piPrefixArgs?: readonly string[];
  /** Override command invoked inside `container-readonly` (defaults to `piProvider.command(...)`). */
  readonly containerPiCommand?: (opts: { provider?: string; model?: string; prompt: string }) => readonly string[];
  /** Runtime selector injected from composition root (`RuntimeRouter.select`). */
  readonly selectRuntime?: (env: OciEnvironmentContent, policy?: RuntimePolicy) => Promise<PiJudgeRuntimeSelection>;
  /** Optional orphan sandbox cleanup callback injected from composition root (`RuntimeRouter`). */
  readonly cleanupSandbox?: (
    owner: { ledgerId: string; sandboxId: string },
    runtimeBackend?: RuntimeBackend,
  ) => Promise<boolean>;
  /** Optional directory for cross-process liveness locks (defaults to `<dataRoot>/runtime/pi-judge-locks`). */
  readonly lockDir?: string;
  /** Optional base directory for container-mounted judge/checks staging trees (defaults to `<dataRoot>/cache/pi-judge`). */
  readonly stagingDir?: string;
  /** Optional extra environment variables passed into text-no-tools or container executions. */
  readonly env?: Record<string, string>;
  /** Optional explicit path to pure-JS Pi CLI bundle (overrides GROUNDS_PI_CLI / bundled lookup). */
  readonly bundledPiCliPath?: string;
  /** Optional Git archive port used to verify and export frozen coding candidate commits. */
  readonly archive?: CodeArchivePort;
  /** Optional secret resolver for OCI `secretSlots` (defaults to reading `process.env[envVar]` in memory only). */
  readonly resolveSecret?: (envVar: string) => string | undefined;
}

function abortError(signal: AbortSignal, context: string): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason.trim() ? reason : `${context} aborted`);
  err.name = "AbortError";
  return err;
}

function resolveSafePath(root: string, entryPath: string, label: string): string {
  if (!entryPath || typeof entryPath !== "string" || entryPath.length > 4096) {
    throw new Error(`invalid ${label} path: must be a non-empty relative path`);
  }
  if (/[\x00-\x1f\\]/.test(entryPath)) {
    throw new Error(`invalid ${label} path "${entryPath}": control characters and backslashes are forbidden`);
  }
  if (entryPath.startsWith("/") || posix.isAbsolute(entryPath) || isAbsolute(entryPath)) {
    throw new Error(`invalid ${label} path "${entryPath}": absolute paths are forbidden`);
  }
  const segments = entryPath.split("/");
  if (segments.some(part => !part || part === "." || part === "..")) {
    throw new Error(`invalid ${label} path "${entryPath}": path traversal segments are forbidden`);
  }
  const normalizedPosix = posix.normalize(entryPath);
  if (
    !normalizedPosix ||
    normalizedPosix === "." ||
    normalizedPosix === ".." ||
    normalizedPosix.startsWith("../") ||
    posix.isAbsolute(normalizedPosix)
  ) {
    throw new Error(`invalid ${label} path "${entryPath}": path escapes target directory`);
  }
  const base = resolve(root);
  const target = resolve(base, ...segments);
  const rel = relative(base, target);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`invalid ${label} path "${entryPath}": path escapes target directory`);
  }
  return target;
}

async function checkoutFrozenCandidate(
  candidate: PiJudgeCandidateDelivery,
  destDir: string,
  archive?: CodeArchivePort,
): Promise<void> {
  const decoded = decodeReceipt(candidate.receipt);
  if (!decoded) {
    throw new Error(`invalid frozen delivery receipt for candidate commit ${candidate.commit}`);
  }
  const receiptDeliveryId = deliveryIdOf(decoded);
  const deliveryId = candidate.id ?? receiptDeliveryId;
  if (deliveryId !== receiptDeliveryId) {
    throw new Error(
      `frozen candidate delivery id mismatch: expected ${deliveryId}, receipt records ${receiptDeliveryId}`,
    );
  }
  if (decoded.commit !== candidate.commit) {
    throw new Error(
      `frozen candidate commit mismatch: expected ${candidate.commit}, receipt records ${decoded.commit}`,
    );
  }

  const treeArchive: TreeArchive =
    archive && typeof (archive as Partial<TreeArchive>).withTree === "function"
      ? (archive as unknown as TreeArchive)
      : new GitTagArchive();

  let emptyRepoDir: string | undefined;
  const repoPath = candidate.repositoryPath?.trim()
    ? candidate.repositoryPath
    : (emptyRepoDir = mkdtempSync(join(tmpdir(), "grounds-pi-judge-repo-")));

  let exportError: unknown;
  try {
    const result = await treeArchive.withTree(
      repoPath,
      { id: deliveryId, receipt: candidate.receipt },
      async (scratch, verifiedCommit) => {
        if (verifiedCommit !== candidate.commit) {
          exportError = new Error(
            `verified candidate commit mismatch: expected ${candidate.commit}, got ${verifiedCommit}`,
          );
          throw exportError;
        }
        try {
          mkdirSync(dirname(destDir), { recursive: true });
          await exportVerificationTree(scratch, verifiedCommit, destDir);
          return { status: "exported" as const };
        } catch (err) {
          exportError = err;
          throw err;
        }
      },
    );
    if (exportError) throw exportError;
    if (result.status !== "exported") {
      throw new Error(`failed to verify and export frozen candidate commit ${candidate.commit}: ${result.reason}`);
    }
  } finally {
    if (emptyRepoDir) {
      rmSync(emptyRepoDir, { recursive: true, force: true });
    }
  }
}

async function exportMaterialRepositoriesInto(
  materialsRoot: string,
  repositories: readonly MaterialRepository[],
): Promise<void> {
  mkdirSync(materialsRoot, { recursive: true });
  const seenNames = new Set<string>();
  for (const repo of repositories) {
    if (!MATERIAL_REPO_NAME.test(repo.name)) {
      throw new Error(`invalid material repository name "${repo.name}"`);
    }
    const lowerName = repo.name.toLowerCase();
    if (seenNames.has(lowerName)) {
      throw new Error(`duplicate material repository name "${repo.name}"`);
    }
    seenNames.add(lowerName);
    if (!FULL_COMMIT_OID.test(repo.commit)) {
      throw new Error(`invalid material repository commit "${repo.commit}" for "${repo.name}"`);
    }
    const targetDir = resolveSafePath(materialsRoot, repo.name, "material repository");
    if (existsSync(targetDir)) {
      throw new Error(`material repository target already exists: "${repo.name}"`);
    }
    if (isAbsolute(repo.repository)) {
      await exportVerificationTree(repo.repository, repo.commit, targetDir);
    } else if (/^(?:https?|ssh|git|file):\/\//i.test(repo.repository)) {
      const scratch = mkdtempSync(join(tmpdir(), "grounds-pi-judge-mat-"));
      try {
        const env = inspectionEnvironment();
        const objectFormat = repo.commit.length === 64 ? "sha256" : "sha1";
        await execFileAsync(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.ext.allow=never",
            "init",
            "--bare",
            "--quiet",
            "--template=",
            `--object-format=${objectFormat}`,
          ],
          { cwd: scratch, env },
        );
        await execFileAsync(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "fetch.fsckObjects=true",
            "fetch",
            "--quiet",
            "--no-tags",
            "--depth=1",
            "--",
            repo.repository,
            repo.commit,
          ],
          { cwd: scratch, env },
        );
        await exportVerificationTree(scratch, repo.commit, targetDir);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    } else {
      throw new Error(`material repository "${repo.name}" requires an absolute path or remote URL`);
    }
  }
}

async function exportMaterialRepositories(
  graderDir: string,
  repositories: readonly MaterialRepository[],
): Promise<void> {
  await exportMaterialRepositoriesInto(join(graderDir, "materials"), repositories);
}

function resolveCheckWorkdir(workdir: string | undefined): string {
  if (workdir === undefined) return "/workspace";
  if (!workdir || workdir.length > 512 || /[\x00-\x1f\\]/.test(workdir) || workdir.startsWith("/")) {
    throw new Error(`invalid verification command workdir "${workdir}": must be a safe relative POSIX path`);
  }
  const segments = workdir.split("/");
  if (segments.some(part => !part || part === "." || part === "..")) {
    throw new Error(`invalid verification command workdir "${workdir}": path traversal segments are forbidden`);
  }
  return posix.join("/workspace", workdir);
}

class BoundedStreamBuffer {
  private readonly chunks: Uint8Array[] = [];
  private storedBytes = 0;
  private observed = 0;
  private isComplete = true;

  constructor(private readonly maxBytes: number) {}

  append(data: Uint8Array): void {
    const len = data.byteLength;
    this.observed += len;
    if (len === 0) return;
    if (this.storedBytes >= this.maxBytes) {
      this.isComplete = false;
      return;
    }
    const remaining = this.maxBytes - this.storedBytes;
    if (len <= remaining) {
      this.chunks.push(data);
      this.storedBytes += len;
    } else {
      this.chunks.push(data.subarray(0, remaining));
      this.storedBytes += remaining;
      this.isComplete = false;
    }
  }

  get observedBytes(): number {
    return this.observed;
  }

  get complete(): boolean {
    return this.isComplete;
  }

  toUint8Array(): Uint8Array {
    if (this.chunks.length === 0) return new Uint8Array(0);
    if (this.chunks.length === 1) return new Uint8Array(this.chunks[0]!);
    const out = new Uint8Array(this.storedBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}

function sleepCancellable(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

function decodePiJsonl(rawStdout: Buffer, wallDurationMs: number): {
  finalMessage: string;
  providerFailed: boolean;
  normalizedEventsJsonl: Uint8Array;
  metrics: PiJudgeExecutionResult["metrics"];
  observedModel?: string;
  observedToolCalls: number;
} {
  const decoded = decodeProviderJsonl(piProvider, rawStdout.toString("utf8"));
  return {
    finalMessage: decoded.finalMessage,
    providerFailed: decoded.providerFailed,
    normalizedEventsJsonl: Buffer.from(decoded.normalizedLines.join("\n") + (decoded.normalizedLines.length ? "\n" : ""), "utf8"),
    metrics: {
      wallDurationMs,
      ...decoded.usage,
    },
    ...(decoded.observedModel ? { observedModel: decoded.observedModel } : {}),
    observedToolCalls: decoded.observedToolCalls,
  };
}

function materializeFiles(root: string, entries: readonly PiJudgeFileEntry[], label: string): void {
  mkdirSync(root, { recursive: true });
  const realBase = realpathSync(root);
  for (const entry of entries) {
    const target = resolveSafePath(root, entry.path, label);
    const parent = dirname(target);
    mkdirSync(parent, { recursive: true });
    const realParent = realpathSync(parent);
    const parentRel = relative(realBase, realParent);
    if (parentRel === ".." || parentRel.startsWith(`..${sep}`) || isAbsolute(parentRel)) {
      throw new Error(`invalid ${label} path "${entry.path}": resolved directory escapes target root`);
    }
    try {
      if (lstatSync(target).isSymbolicLink()) {
        throw new Error(`invalid ${label} path "${entry.path}": refuses to write through symlink`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    writeFileSync(target, entry.bytes);
    if (entry.executable) chmodSync(target, 0o755);
  }
}

function stagingBaseDir(override?: string): string {
  if (override !== undefined) {
    return privateDirectory(canonicalizeManagedRoot(override));
  }
  return ensureManagedSubdir(dataLayout().root, "cache", "pi-judge");
}

export class PiJudgeRunner implements PiJudgePort {
  constructor(private readonly options: PiJudgeRunnerOptions = {}) {}

  tryAcquireLock(gradingId: string): PiJudgeLockHandle | null {
    const dir = this.options.lockDir !== undefined
      ? privateDirectory(canonicalizeManagedRoot(this.options.lockDir))
      : ensureManagedSubdir(dataLayout().root, "runtime", "pi-judge-locks");
    const lockPath = join(dir, createHash("sha256").update(gradingId).digest("hex") + ".lock");
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      flockSync(fd, "exnb");
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      if (lockContended(err)) return null;
      throw err;
    }
    let released = false;
    return {
      release(): void {
        if (released) return;
        released = true;
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      },
    };
  }

  async cleanupOrphan(request: PiJudgeOrphanCleanupRequest): Promise<boolean> {
    if (!this.options.cleanupSandbox) return false;
    return this.options.cleanupSandbox(
      { ledgerId: request.ledgerId, sandboxId: request.sandboxId },
      request.runtimeBackend,
    );
  }

  async runTextNoTools(request: PiJudgeTextRequest): Promise<PiJudgeExecutionResult> {
    const signal = request.signal;
    if (signal?.aborted) {
      throw abortError(signal, "pi text-no-tools judge");
    }

    const started = Date.now();
    const baseCmd = piTextJudgeCommand(request.model);
    const flags = [
      ...baseCmd.slice(1),
      ...(request.provider ? ["--provider", request.provider] : []),
      request.prompt,
    ];
    const bin = this.options.piBinary ?? baseCmd[0]!;
    const argv = [...(this.options.piPrefixArgs ?? []), ...flags];

    const { exitCode, stdout, stderr } = await new Promise<{ exitCode: number; stdout: Buffer; stderr: Buffer }>((resolve, reject) => {
      const child = spawn(bin, argv, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...(this.options.env ?? {}) },
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let timedOut = false;
      let aborted = false;
      let killGraceTimer: ReturnType<typeof setTimeout> | undefined;

      const timer = request.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }, request.timeoutMs)
        : undefined;

      const onAbort = () => {
        if (aborted) return;
        aborted = true;
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        killGraceTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }, 500);
        killGraceTimer.unref?.();
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (killGraceTimer) clearTimeout(killGraceTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.stdout.on("data", chunk => outChunks.push(Buffer.from(chunk)));
      child.stderr.on("data", chunk => errChunks.push(Buffer.from(chunk)));
      child.on("error", err => {
        cleanup();
        if (aborted && signal) reject(abortError(signal, "pi text-no-tools judge"));
        else reject(err);
      });
      child.on("close", code => {
        cleanup();
        if (aborted && signal) reject(abortError(signal, "pi text-no-tools judge"));
        else if (timedOut) reject(new Error(`pi text-no-tools judge timed out after ${request.timeoutMs}ms`));
        else resolve({ exitCode: code ?? 1, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks) });
      });
    });

    const wallDurationMs = Math.max(0, Date.now() - started);
    const decoded = decodePiJsonl(stdout, wallDurationMs);
    const hostPiVersion = !this.options.piBinary
      ? resolveHostPiBundle({ ...(this.options.bundledPiCliPath ? { overridePath: this.options.bundledPiCliPath } : {}) })?.version
      : undefined;
    return {
      isolation: "text-no-tools",
      ...(hostPiVersion ? { piVersion: hostPiVersion } : {}),
      exitCode,
      providerFailed: decoded.providerFailed,
      finalMessage: decoded.finalMessage,
      rawStdout: stdout,
      rawStderr: stderr,
      normalizedEventsJsonl: decoded.normalizedEventsJsonl,
      metrics: decoded.metrics,
      ...(decoded.observedModel ? { observedModel: decoded.observedModel } : {}),
      observedToolCalls: decoded.observedToolCalls,
    };
  }

  async runContainerReadonly(request: PiJudgeContainerRequest): Promise<PiJudgeExecutionResult> {
    if (!this.options.selectRuntime) {
      throw new Error("container-readonly pi judge requires a SandboxRuntimeV2 selector");
    }
    const signal = request.signal;
    if (signal?.aborted) {
      throw abortError(signal, "pi container-readonly judge");
    }

    const started = Date.now();
    const selected = await this.options.selectRuntime(request.environment, request.runtimePolicy);
    if (signal?.aborted) {
      throw abortError(signal, "pi container-readonly judge");
    }

    const staging = mkdtempSync(join(stagingBaseDir(this.options.stagingDir), "judge-"));
    const deliveryDir = join(staging, "delivery");
    const graderDir = join(staging, "grader");
    const sandboxId = request.sandboxId ?? `pi-judge-${request.gradingId}`;
    const owner = { ledgerId: request.ledgerId, sandboxId };

    let instanceId: string | undefined;
    let activeJobId: string | undefined;
    let abortReject: ((err: Error) => void) | undefined;
    const abortPromise = signal
      ? new Promise<never>((_resolve, reject) => {
          abortReject = reject;
        })
      : undefined;
    abortPromise?.catch(() => {});

    const onAbort = () => {
      const err = abortError(signal!, "pi container-readonly judge");
      if (instanceId) {
        const inst = instanceId;
        const job = activeJobId;
        if (job) {
          void selected.runtime.killJob(owner, inst, job, true).catch(() => {});
        }
        void selected.runtime.destroy(owner, inst).catch(() => {});
      }
      abortReject?.(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const raceWithAbort = <T>(p: Promise<T>): Promise<T> => {
      if (!signal || !abortPromise) return p;
      if (signal.aborted) {
        p.catch(() => {});
        return Promise.reject(abortError(signal, "pi container-readonly judge"));
      }
      p.catch(() => {});
      return Promise.race([p, abortPromise]);
    };

    try {
      const candidates: readonly PiJudgeCandidateDelivery[] =
        request.deliveryCandidates && request.deliveryCandidates.length > 0
          ? request.deliveryCandidates
          : request.deliveryCandidate
            ? [request.deliveryCandidate]
            : [];

      if (candidates.length === 1 && !candidates[0]!.subdir) {
        await checkoutFrozenCandidate(candidates[0]!, deliveryDir, this.options.archive);
        if (request.deliveryFiles.length > 0) {
          materializeFiles(deliveryDir, request.deliveryFiles, "delivery file");
        }
      } else if (candidates.length > 0) {
        mkdirSync(deliveryDir, { recursive: true });
        const usedTargets: string[] = [];
        for (let i = 0; i < candidates.length; i++) {
          const candidate = candidates[i]!;
          const subdir = candidate.subdir ?? `candidate-${i + 1}`;
          const targetDir = resolveSafePath(deliveryDir, subdir, "candidate subdir");
          for (const existing of usedTargets) {
            if (
              targetDir === existing ||
              targetDir.startsWith(`${existing}${sep}`) ||
              existing.startsWith(`${targetDir}${sep}`)
            ) {
              throw new Error(`candidate delivery directories overlap: "${subdir}"`);
            }
          }
          usedTargets.push(targetDir);
          await checkoutFrozenCandidate(candidate, targetDir, this.options.archive);
        }
        if (request.deliveryFiles.length > 0) {
          materializeFiles(deliveryDir, request.deliveryFiles, "delivery file");
        }
      } else {
        materializeFiles(deliveryDir, request.deliveryFiles, "delivery file");
      }

      materializeFiles(graderDir, request.graderMaterials, "grader material");
      if (request.materialRepositories?.length) {
        await exportMaterialRepositories(graderDir, request.materialRepositories);
      }

      if (signal?.aborted) {
        throw abortError(signal, "pi container-readonly judge");
      }

      const bundle = this.options.containerPiCommand
        ? undefined
        : resolveHostPiBundle({
            ...(request.piSource ? { policy: request.piSource } : {}),
            ...(this.options.bundledPiCliPath ? { overridePath: this.options.bundledPiCliPath } : {}),
            image: request.environment.image,
          });
      if (!this.options.containerPiCommand && request.piSource === "override" && !bundle) {
        throw new Error("piSource is set to 'override' but GROUNDS_PI_CLI / bundledPiCliPath does not point to an existing file");
      }
      if (!this.options.containerPiCommand && request.piSource === "bundled" && !bundle) {
        throw new Error("piSource is set to 'bundled' but no local pure-JS Pi CLI bundle was found");
      }
      const resolvedPiSource: "bundled" | "image" | "override" = bundle ? bundle.source : "image";

      // Resolve declared OCI secretSlots strictly in memory for Microsandbox TLS proxy.
      const secrets: ResolvedSecret[] = [];
      if (request.environment.secretSlots?.length) {
        const resolver = this.options.resolveSecret ?? ((name: string) => process.env[name]);
        for (const slot of request.environment.secretSlots) {
          const value = resolver(slot.envVar);
          if (!value) {
            throw new Error(`required pi judge secret slot "${slot.name}" (env ${slot.envVar}) is not set on the host`);
          }
          secrets.push({ slot, value });
        }
      }

      const mounts: Array<{ hostPath: string; guestPath: string; mode: "ro" | "rw" }> = [
        { hostPath: deliveryDir, guestPath: "/grounds-delivery", mode: "ro" },
        { hostPath: graderDir, guestPath: "/grounds-grader", mode: "ro" },
      ];
      if (bundle) {
        mounts.push({ hostPath: bundle.bundleDir, guestPath: "/opt/grounds-pi", mode: "ro" });
      }

      const containerEnv: Record<string, string> = { ...(this.options.env ?? {}) };
      let allowHostLoopback = false;
      if (!this.options.containerPiCommand && selected.backend !== "host") {
        const hostAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
        const sanitized = sanitizeHostPiConfig({
          hostAgentDir,
          backend: selected.backend,
          networkMode: request.environment.network.mode,
          existingSecretEnvVars: new Set(secrets.map(s => s.slot.envVar)),
        });
        if (sanitized.settingsJson || sanitized.modelsJson) {
          const piAgentDir = join(staging, "pi-agent");
          mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });
          if (sanitized.settingsJson) {
            writeFileSync(join(piAgentDir, "settings.json"), JSON.stringify(sanitized.settingsJson, null, 2), { mode: 0o600 });
          }
          if (sanitized.modelsJson) {
            writeFileSync(join(piAgentDir, "models.json"), JSON.stringify(sanitized.modelsJson, null, 2), { mode: 0o600 });
          }
          mounts.push({ hostPath: piAgentDir, guestPath: "/grounds-pi-agent", mode: "rw" });
          containerEnv.PI_CODING_AGENT_DIR = "/grounds-pi-agent";
        }
        containerEnv.PI_OFFLINE = "1";
        containerEnv.PI_TELEMETRY = "0";
        secrets.push(...sanitized.secrets);
        allowHostLoopback = sanitized.allowHostLoopback;
      }

      const hasContainerEnv = Object.keys(containerEnv).length > 0;
      const ensureUpPromise = selected.runtime
        .ensureUp(owner, {
          environment: request.environment,
          mounts,
          detached: true,
          ...(hasContainerEnv ? { env: containerEnv } : {}),
          ...(secrets.length ? { secrets } : {}),
          ...(allowHostLoopback ? { allowHostLoopback: true } : {}),
        })
        .then(inst => {
          if (signal?.aborted) {
            void selected.runtime.destroy(owner, inst.instanceId).catch(() => {});
          }
          return inst;
        });
      const instance = await raceWithAbort(ensureUpPromise);
      instanceId = instance.instanceId;

      if (signal?.aborted) {
        throw abortError(signal, "pi container-readonly judge");
      }

      const basePiArgs = [
        ...piProvider.command(request.model, "evaluator").slice(1),
        ...(request.provider ? ["--provider", request.provider] : []),
        request.prompt,
      ];
      const cmd = this.options.containerPiCommand
        ? [...this.options.containerPiCommand({
            ...(request.provider ? { provider: request.provider } : {}),
            ...(request.model ? { model: request.model } : {}),
            prompt: request.prompt,
          })]
        : bundle
          ? ["node", `/opt/grounds-pi/${bundle.entryFile}`, ...basePiArgs]
          : ["pi", ...basePiArgs];

      const job = await raceWithAbort(
        selected.runtime.startJob(owner, instanceId, {
          argv: cmd,
          cwd: request.environment.workdir ?? "/tmp",
          mode: "headless",
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
          ...(hasContainerEnv ? { env: containerEnv } : {}),
        }),
      );
      activeJobId = job.jobId;

      const collected = await raceWithAbort(
        collectJobOutput(selected.runtime, owner, instanceId, job.jobId, request.timeoutMs ?? 60_000),
      );
      const status = collected.observation;
      const stdout = Buffer.from(collected.stdout);
      const stderr = Buffer.from(collected.stderr);
      const wallDurationMs = Math.max(0, Date.now() - started);
      const decoded = decodePiJsonl(stdout, wallDurationMs);
      return {
        isolation: "container-readonly",
        containerIsolation: selected.isolation,
        runtimeBackend: selected.backend,
        resolvedPiSource,
        ...(bundle?.version ? { piVersion: bundle.version } : {}),
        exitCode: status.exitCode ?? (status.state === "exited" ? 0 : 1),
        providerFailed: decoded.providerFailed || status.state === "failed" || status.state === "lost",
        finalMessage: decoded.finalMessage,
        rawStdout: stdout,
        rawStderr: stderr,
        normalizedEventsJsonl: decoded.normalizedEventsJsonl,
        metrics: decoded.metrics,
        ...(decoded.observedModel ? { observedModel: decoded.observedModel } : {}),
        observedToolCalls: decoded.observedToolCalls,
      };
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (instanceId) {
        if (activeJobId && signal?.aborted) {
          await selected.runtime.killJob(owner, instanceId, activeJobId, true).catch(() => {});
        }
        await selected.runtime.destroy(owner, instanceId).catch(() => {});
      } else {
        const orphan = await selected.runtime.observe(owner).catch(() => null);
        if (orphan) await selected.runtime.destroy(owner, orphan.instanceId).catch(() => {});
      }
      rmSync(staging, { recursive: true, force: true });
    }
  }

  async runVerificationChecks(request: PiJudgeChecksRequest): Promise<PiJudgeChecksResult> {
    if (!this.options.selectRuntime) {
      throw new Error("deterministic verification checks require a SandboxRuntimeV2 selector");
    }
    if (request.runtimePolicy === "host") {
      throw new Error("deterministic verification checks cannot run on host runtime");
    }

    // Validate all command workdirs up front purely as container-internal POSIX paths.
    const resolvedWorkdirs = request.commands.map(cmd => resolveCheckWorkdir(cmd.workdir));

    // Sanitize OCI environment: strip secretSlots and enforce zero-egress network mode.
    const sanitizedEnv: OciEnvironmentContent = {
      format: request.environment.format,
      image: request.environment.image,
      ...(request.environment.imageDigest !== undefined ? { imageDigest: request.environment.imageDigest } : {}),
      ...(request.environment.cpus !== undefined ? { cpus: request.environment.cpus } : {}),
      ...(request.environment.memoryMib !== undefined ? { memoryMib: request.environment.memoryMib } : {}),
      ...(request.environment.workdir !== undefined ? { workdir: request.environment.workdir } : {}),
      network: { mode: "disabled" },
    };

    const selected = await this.options.selectRuntime(sanitizedEnv, request.runtimePolicy);
    if (selected.backend === "host" || selected.isolation === "host") {
      throw new Error("deterministic verification checks cannot run on host runtime");
    }

    const signal = request.signal;
    if (signal?.aborted) {
      return {
        runtimeBackend: selected.backend,
        containerIsolation: selected.isolation,
        results: [],
        aborted: true,
      };
    }

    const staging = mkdtempSync(join(stagingBaseDir(this.options.stagingDir), "checks-"));
    const workspaceDir = join(staging, "workspace");
    const artifactsDir = join(staging, "artifacts");
    const materialsDir = join(staging, "materials");
    const owner = { ledgerId: request.ledgerId, sandboxId: request.sandboxId };

    let instanceId: string | undefined;
    let activeJobId: string | undefined;
    let aborted = false;

    try {
      const candidates = request.deliveryCandidates ?? [];
      let hasArtifactsMount = false;

      if (candidates.length === 1) {
        await checkoutFrozenCandidate(candidates[0]!, workspaceDir, this.options.archive);
        if (request.deliveryFiles.length > 0) {
          materializeFiles(artifactsDir, request.deliveryFiles, "delivery file");
          hasArtifactsMount = true;
        }
      } else if (candidates.length > 1) {
        mkdirSync(workspaceDir, { recursive: true });
        const usedTargets: string[] = [];
        for (let i = 0; i < candidates.length; i++) {
          const candidate = candidates[i]!;
          const subdir = candidate.subdir ?? `candidate-${i + 1}`;
          const targetDir = resolveSafePath(workspaceDir, subdir, "candidate subdir");
          for (const existing of usedTargets) {
            if (
              targetDir === existing ||
              targetDir.startsWith(`${existing}${sep}`) ||
              existing.startsWith(`${targetDir}${sep}`)
            ) {
              throw new Error(`candidate delivery directories overlap: "${subdir}"`);
            }
          }
          usedTargets.push(targetDir);
          await checkoutFrozenCandidate(candidate, targetDir, this.options.archive);
        }
        if (request.deliveryFiles.length > 0) {
          materializeFiles(artifactsDir, request.deliveryFiles, "delivery file");
          hasArtifactsMount = true;
        }
      } else {
        materializeFiles(workspaceDir, request.deliveryFiles, "delivery file");
      }

      const mounts: Array<{ hostPath: string; guestPath: string; mode: "ro" | "rw" }> = [
        { hostPath: workspaceDir, guestPath: "/workspace", mode: "rw" },
      ];
      if (hasArtifactsMount) {
        mounts.push({ hostPath: artifactsDir, guestPath: "/grounds-artifacts", mode: "ro" });
      }
      if (request.materialRepositories?.length) {
        await exportMaterialRepositoriesInto(materialsDir, request.materialRepositories);
        mounts.push({ hostPath: materialsDir, guestPath: "/grounds-materials", mode: "ro" });
      }

      if (signal?.aborted) {
        aborted = true;
        return {
          runtimeBackend: selected.backend,
          containerIsolation: selected.isolation,
          results: [],
          aborted: true,
        };
      }

      const ensureUpPromise = selected.runtime
        .ensureUp(owner, {
          environment: sanitizedEnv,
          mounts,
          detached: true,
        })
        .then(inst => {
          if (signal?.aborted) {
            void selected.runtime.destroy(owner, inst.instanceId).catch(() => {});
          }
          return inst;
        });

      let onEnsureUpAbort: (() => void) | undefined;
      let instance: { readonly instanceId: string } | null;
      if (signal) {
        ensureUpPromise.catch(() => {});
        const abortEnsureUp = new Promise<null>(resolve => {
          onEnsureUpAbort = () => resolve(null);
          if (signal.aborted) resolve(null);
          else signal.addEventListener("abort", onEnsureUpAbort, { once: true });
        });
        try {
          instance = await Promise.race([ensureUpPromise, abortEnsureUp]);
        } finally {
          if (onEnsureUpAbort) signal.removeEventListener("abort", onEnsureUpAbort);
        }
      } else {
        instance = await ensureUpPromise;
      }

      if (!instance || signal?.aborted) {
        if (instance) instanceId = instance.instanceId;
        aborted = true;
        return {
          runtimeBackend: selected.backend,
          containerIsolation: selected.isolation,
          results: [],
          aborted: true,
        };
      }
      instanceId = instance.instanceId;

      const results: PiJudgeCheckCommandOutcome[] = [];

      for (let i = 0; i < request.commands.length; i++) {
        const cmd = request.commands[i]!;
        if (signal?.aborted) {
          aborted = true;
          break;
        }

        const cwd = resolvedWorkdirs[i]!;
        const cmdTimeoutMs = cmd.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
        const cmdStarted = Date.now();
        const stdoutBuf = new BoundedStreamBuffer(MAX_CHECK_STREAM_BYTES);
        const stderrBuf = new BoundedStreamBuffer(MAX_CHECK_STREAM_BYTES);

        let timedOut = false;
        let cmdAborted = false;
        let killPromise: Promise<void> | undefined;
        let resolvedStop = false;
        let resolveStop!: (reason: "timeout" | "abort") => void;
        const stopPromise = new Promise<"timeout" | "abort">(resolve => {
          resolveStop = reason => {
            if (resolvedStop) return;
            resolvedStop = true;
            resolve(reason);
          };
        });

        const triggerKill = () => {
          if (!killPromise && instanceId && activeJobId) {
            const jobToKill = activeJobId;
            activeJobId = undefined;
            killPromise = selected.runtime.killJob(owner, instanceId, jobToKill, true).catch(() => {});
          }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          triggerKill();
          resolveStop("timeout");
        }, cmdTimeoutMs);

        const onCmdAbort = () => {
          cmdAborted = true;
          aborted = true;
          triggerKill();
          resolveStop("abort");
        };
        if (signal) {
          if (signal.aborted) {
            onCmdAbort();
          } else {
            signal.addEventListener("abort", onCmdAbort, { once: true });
          }
        }

        let obs: JobObservation | undefined;
        let infraError: string | undefined;

        try {
          const startPromise = selected.runtime.startJob(owner, instanceId, {
            argv: [...cmd.argv],
            cwd,
            mode: "headless",
            timeoutMs: cmdTimeoutMs,
          });
          startPromise.catch(() => {});

          const startedStep = await Promise.race([
            startPromise
              .then(job => ({ kind: "started" as const, job }))
              .catch(err => ({ kind: "error" as const, err })),
            stopPromise.then(reason => ({ kind: "stop" as const, reason })),
          ]);

          if (startedStep.kind === "stop") {
            void startPromise
              .then(job => {
                if (instanceId) return selected.runtime.killJob(owner, instanceId, job.jobId, true).catch(() => {});
                return undefined;
              })
              .catch(() => {});
          } else if (startedStep.kind === "error") {
            infraError = startedStep.err instanceof Error ? startedStep.err.message : String(startedStep.err);
          } else {
            const jobId = startedStep.job.jobId;
            activeJobId = jobId;

            if (timedOut || cmdAborted) {
              triggerKill();
            } else {
              const stream = selected.runtime.streamLogs(owner, instanceId, jobId, { follow: true });
              const iterator = stream[Symbol.asyncIterator]();
              try {
                while (!timedOut && !cmdAborted) {
                  const nextPromise = iterator.next();
                  nextPromise.catch(() => {});
                  const step = await Promise.race([
                    nextPromise.then(res => ({ kind: "step" as const, res })),
                    stopPromise.then(reason => ({ kind: "stop" as const, reason })),
                  ]);
                  if (step.kind === "stop") {
                    if (typeof iterator.return === "function") {
                      void iterator.return().catch(() => {});
                    }
                    break;
                  }
                  if (step.res.done) break;
                  const chunk = step.res.value;
                  if (chunk.source === "stderr") stderrBuf.append(chunk.data);
                  else stdoutBuf.append(chunk.data);
                }
              } catch (err) {
                if (!timedOut && !cmdAborted) {
                  infraError = err instanceof Error ? err.message : String(err);
                }
              }
            }

            // Inspect final job observation while still respecting the command timeout & abort signal.
            if (!timedOut && !cmdAborted && !infraError) {
              while (!timedOut && !cmdAborted) {
                const inspectPromise = selected.runtime.inspectJob(owner, instanceId, jobId);
                inspectPromise.catch(() => {});
                const inspectStep = await Promise.race([
                  inspectPromise
                    .then(observation => ({ kind: "obs" as const, observation }))
                    .catch(err => ({ kind: "error" as const, err })),
                  stopPromise.then(reason => ({ kind: "stop" as const, reason })),
                ]);
                if (inspectStep.kind === "stop") break;
                if (inspectStep.kind === "error") {
                  infraError = inspectStep.err instanceof Error ? inspectStep.err.message : String(inspectStep.err);
                  break;
                }
                obs = inspectStep.observation;
                if (obs.state !== "starting" && obs.state !== "running") break;

                const pollWait = sleepCancellable(25);
                const waitStep = await Promise.race([
                  pollWait.promise.then(() => ({ kind: "tick" as const })),
                  stopPromise.then(reason => ({ kind: "stop" as const, reason })),
                ]);
                pollWait.cancel();
                if (waitStep.kind === "stop") break;
              }
            }

            if (timedOut || cmdAborted) {
              triggerKill();
            }
          }

          if (killPromise) {
            const killCap = sleepCancellable(KILL_AWAIT_CAP_MS);
            await Promise.race([killPromise, killCap.promise]);
            killCap.cancel();
          }
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onCmdAbort);
          activeJobId = undefined;
        }

        const durationMs = Math.max(0, Date.now() - cmdStarted);

        if (cmdAborted || aborted) {
          aborted = true;
          break;
        }

        if (timedOut || obs?.timedOut) {
          results.push({
            id: cmd.id,
            argv: [...cmd.argv],
            ...(cmd.workdir !== undefined ? { workdir: cmd.workdir } : {}),
            timedOut: true,
            durationMs,
            stdout: stdoutBuf.toUint8Array(),
            stderr: stderrBuf.toUint8Array(),
            stdoutObservedBytes: stdoutBuf.observedBytes,
            stderrObservedBytes: stderrBuf.observedBytes,
            stdoutComplete: stdoutBuf.complete,
            stderrComplete: stderrBuf.complete,
          });
          break;
        }

        const trustworthyExitCode =
          !infraError &&
          obs !== undefined &&
          (obs.state === "exited" || obs.state === "failed") &&
          !obs.timedOut &&
          typeof obs.exitCode === "number" &&
          Number.isSafeInteger(obs.exitCode)
            ? obs.exitCode
            : undefined;

        if (trustworthyExitCode === undefined) {
          const reason =
            infraError ??
            obs?.detail ??
            `verification check ended in untrustworthy state "${obs?.state ?? "unknown"}" without a valid exit code`;
          results.push({
            id: cmd.id,
            argv: [...cmd.argv],
            ...(cmd.workdir !== undefined ? { workdir: cmd.workdir } : {}),
            timedOut: false,
            infraError: reason,
            durationMs,
            stdout: stdoutBuf.toUint8Array(),
            stderr: stderrBuf.toUint8Array(),
            stdoutObservedBytes: stdoutBuf.observedBytes,
            stderrObservedBytes: stderrBuf.observedBytes,
            stdoutComplete: stdoutBuf.complete,
            stderrComplete: stderrBuf.complete,
          });
          break;
        }

        results.push({
          id: cmd.id,
          argv: [...cmd.argv],
          ...(cmd.workdir !== undefined ? { workdir: cmd.workdir } : {}),
          exitCode: trustworthyExitCode,
          timedOut: false,
          durationMs,
          stdout: stdoutBuf.toUint8Array(),
          stderr: stderrBuf.toUint8Array(),
          stdoutObservedBytes: stdoutBuf.observedBytes,
          stderrObservedBytes: stderrBuf.observedBytes,
          stdoutComplete: stdoutBuf.complete,
          stderrComplete: stderrBuf.complete,
        });
      }

      return {
        runtimeBackend: selected.backend,
        containerIsolation: selected.isolation,
        results,
        ...(aborted ? { aborted: true } : {}),
      };
    } finally {
      if (instanceId) {
        if (activeJobId && (aborted || signal?.aborted)) {
          await selected.runtime.killJob(owner, instanceId, activeJobId, true).catch(() => {});
        }
        await selected.runtime.destroy(owner, instanceId).catch(() => {});
      } else {
        const orphan = await selected.runtime.observe(owner).catch(() => null);
        if (orphan) {
          await selected.runtime.destroy(owner, orphan.instanceId).catch(() => {});
        }
      }
      rmSync(staging, { recursive: true, force: true });
    }
  }
}
