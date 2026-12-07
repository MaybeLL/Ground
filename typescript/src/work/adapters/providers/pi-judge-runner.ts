// Concrete PiJudgePort implementation for both isolation tiers:
// 1. text-no-tools: runs `pi --print --mode json --offline --no-extensions --no-mcp --no-skills --no-context-files --no-tools`
//    with stdin closed (`ignore`) and decodes structured JSONL events + token usage.
// 2. container-readonly: acquires a SandboxRuntimeV2 container (Microsandbox preferred / Docker fallback),
//    mounts delivery and hidden grader materials with `readonly: true`, executes `pi --tools read,grep,find,ls`
//    in headless mode (`.stdinNull()`), collects JSONL events + usage, and always removes the ephemeral container.
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  IsolationLevel,
  OciEnvironmentContent,
  RuntimeBackend,
  RuntimePolicy,
} from "../../domain/index.js";
import {
  collectJobOutput,
  decodeProviderJsonl,
  type CodeArchivePort,
  type PiJudgeCandidateDelivery,
  type PiJudgeContainerRequest,
  type PiJudgeExecutionResult,
  type PiJudgeFileEntry,
  type PiJudgePort,
  type PiJudgeTextRequest,
  type ResolvedSecret,
  type SandboxRuntimeV2,
} from "../../ports/index.js";
import { piProvider, piTextJudgeCommand } from "./pi.js";

const execFileAsync = promisify(execFile);
const DEFAULT_JUDGE_IMAGE = "node:22-alpine";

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
  /** Optional extra environment variables passed into text-no-tools or container executions. */
  readonly env?: Record<string, string>;
  /** Optional explicit path to pure-JS Pi CLI bundle (overrides GROUNDS_PI_CLI / bundled lookup). */
  readonly bundledPiCliPath?: string;
  /** Optional Git archive port used to fetch frozen coding candidate commits before read-only checkout. */
  readonly archive?: CodeArchivePort;
  /** Optional secret resolver for OCI `secretSlots` (defaults to reading `process.env[envVar]` in memory only). */
  readonly resolveSecret?: (envVar: string) => string | undefined;
}

/** Read package version walking up from a resolved Pi CLI bundle directory. */
function readBundlePiVersion(bundleDir: string): string | undefined {
  let cur = bundleDir;
  for (let i = 0; i < 4; i++) {
    const pkgPath = join(cur, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
          return pkg.version.trim();
        }
      } catch { /* ignore malformed package.json */ }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/**
 * Three-tier Pi CLI bundle resolution for `container-readonly` (ADR 0007 §1.4):
 * 1. Explicit override (`GROUNDS_PI_CLI` or `bundledPiCliPath`) -> "override"
 * 2. Under `"auto"`, custom non-default OCI images use the image's pre-installed `pi` -> "image"
 * 3. Default image (`node:22-alpine`) or explicit `"bundled"` mounts local pure-JS Pi CLI -> "bundled"
 * 4. Otherwise rely on `pi` installed in the OCI image -> "image"
 */
export function resolveHostPiBundle(opts: {
  policy?: "auto" | "bundled" | "image" | "override";
  overridePath?: string;
  image?: string;
} = {}): { source: "bundled" | "override"; bundleDir: string; entryFile: string; version?: string } | undefined {
  if (opts.policy === "image") return undefined;
  const envOverride = opts.overridePath ?? process.env.GROUNDS_PI_CLI;
  if (envOverride && existsSync(envOverride)) {
    const resolved = realpathSync(envOverride);
    const bundleDir = dirname(resolved);
    const version = readBundlePiVersion(bundleDir);
    return { source: "override", bundleDir, entryFile: basename(resolved), ...(version ? { version } : {}) };
  }
  if (opts.policy === "override") return undefined;

  // Under auto policy, custom non-default OCI images auto-select "image" (ADR 0007 §1.4).
  if ((opts.policy === undefined || opts.policy === "auto") && opts.image && opts.image !== DEFAULT_JUDGE_IMAGE) {
    return undefined;
  }

  // Try module resolution first (when bundled as a dependency)
  try {
    const req = createRequire(import.meta.url);
    const resolved = realpathSync(req.resolve("@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
    if (existsSync(resolved)) {
      const bundleDir = dirname(resolved);
      const version = readBundlePiVersion(bundleDir);
      return { source: "bundled", bundleDir, entryFile: basename(resolved), ...(version ? { version } : {}) };
    }
  } catch { /* fall through to well-known global install locations */ }

  const candidates = [
    join(homedir(), ".npm-global", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const resolved = realpathSync(candidate);
      const bundleDir = dirname(resolved);
      const version = readBundlePiVersion(bundleDir);
      return { source: "bundled", bundleDir, entryFile: basename(resolved), ...(version ? { version } : {}) };
    }
  }
  return undefined;
}

async function checkoutFrozenCandidate(
  candidate: PiJudgeCandidateDelivery,
  destDir: string,
  archive?: CodeArchivePort,
): Promise<void> {
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  let hasCommit = true;
  try {
    await execFileAsync("git", ["-C", candidate.repositoryPath, "cat-file", "-e", `${candidate.commit}^{commit}`], { env: gitEnv });
  } catch {
    hasCommit = false;
  }
  if (!hasCommit && archive) {
    const fetched = await archive.fetch({ repositoryPath: candidate.repositoryPath, receipt: candidate.receipt });
    if (fetched.status !== "fetched" || fetched.commit !== candidate.commit) {
      throw new Error(`failed to fetch frozen candidate commit ${candidate.commit}: ${fetched.status === "fetched" ? "commit mismatch" : fetched.reason}`);
    }
  }
  await execFileAsync("git", ["clone", "--no-hardlinks", "--quiet", candidate.repositoryPath, destDir], { env: gitEnv });
  await execFileAsync("git", ["-C", destDir, "checkout", "--quiet", "--detach", candidate.commit], { env: gitEnv });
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

function materializeFiles(root: string, entries: readonly PiJudgeFileEntry[]): void {
  mkdirSync(root, { recursive: true });
  for (const entry of entries) {
    const target = join(root, ...entry.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.bytes);
    if (entry.executable) chmodSync(target, 0o755);
  }
}

function stagingBaseDir(): string {
  // On macOS, Colima/Docker and Microsandbox mount paths under $HOME reliably.
  if (platform() === "darwin") {
    const base = join(homedir(), ".cache", "grounds-pi-judge");
    mkdirSync(base, { recursive: true });
    return base;
  }
  return tmpdir();
}

export class PiJudgeRunner implements PiJudgePort {
  constructor(private readonly options: PiJudgeRunnerOptions = {}) {}

  async runTextNoTools(request: PiJudgeTextRequest): Promise<PiJudgeExecutionResult> {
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
      const timer = request.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, request.timeoutMs)
        : undefined;

      child.stdout.on("data", chunk => outChunks.push(Buffer.from(chunk)));
      child.stderr.on("data", chunk => errChunks.push(Buffer.from(chunk)));
      child.on("error", err => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.on("close", code => {
        if (timer) clearTimeout(timer);
        if (timedOut) reject(new Error(`pi text-no-tools judge timed out after ${request.timeoutMs}ms`));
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
    const started = Date.now();
    const selected = await this.options.selectRuntime(request.environment, request.runtimePolicy);
    const staging = mkdtempSync(join(stagingBaseDir(), "judge-"));
    const deliveryDir = join(staging, "delivery");
    const graderDir = join(staging, "grader");
    const owner = { ledgerId: request.ledgerId, sandboxId: `pi-judge-${request.gradingId}` };

    let instanceId: string | undefined;
    try {
      if (request.deliveryCandidate) {
        await checkoutFrozenCandidate(request.deliveryCandidate, deliveryDir, this.options.archive);
        if (request.deliveryFiles.length > 0) {
          materializeFiles(deliveryDir, request.deliveryFiles);
        }
      } else {
        materializeFiles(deliveryDir, request.deliveryFiles);
      }
      materializeFiles(graderDir, request.graderMaterials);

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

      const instance = await selected.runtime.ensureUp(owner, {
        environment: request.environment,
        mounts,
        detached: true,
        ...(this.options.env ? { env: this.options.env } : {}),
        ...(secrets.length ? { secrets } : {}),
      });
      instanceId = instance.instanceId;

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

      const job = await selected.runtime.startJob(owner, instanceId, {
        argv: cmd,
        cwd: request.environment.workdir ?? "/tmp",
        mode: "headless",
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(this.options.env ? { env: this.options.env } : {}),
      });

      const collected = await collectJobOutput(selected.runtime, owner, instanceId, job.jobId, request.timeoutMs ?? 60_000);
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
      if (instanceId) {
        await selected.runtime.destroy(owner, instanceId).catch(() => {});
      } else {
        const orphan = await selected.runtime.observe(owner).catch(() => null);
        if (orphan) await selected.runtime.destroy(owner, orphan.instanceId).catch(() => {});
      }
      rmSync(staging, { recursive: true, force: true });
    }
  }
}
