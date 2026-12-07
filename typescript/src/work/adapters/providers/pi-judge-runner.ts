// Concrete PiJudgePort implementation for both isolation tiers:
// 1. text-no-tools: runs `pi --print --mode json --offline --no-extensions --no-mcp --no-skills --no-context-files --no-tools`
//    with stdin closed (`ignore`) and decodes structured JSONL events + token usage.
// 2. container-readonly: acquires a SandboxRuntimeV2 container (Microsandbox preferred / Docker fallback),
//    mounts delivery and hidden grader materials with `readonly: true`, executes `pi --tools read,grep,find,ls`
//    in headless mode (`.stdinNull()`), collects JSONL events + usage, and always removes the ephemeral container.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  aggregateUsageEvents,
  type IsolationLevel,
  type JsonValue,
  type OciEnvironmentContent,
  type RuntimeBackend,
  type RuntimePolicy,
  type UsageEventData,
} from "../../domain/index.js";
import type {
  PiJudgeContainerRequest,
  PiJudgeExecutionResult,
  PiJudgeFileEntry,
  PiJudgePort,
  PiJudgeTextRequest,
  SandboxRuntimeV2,
} from "../../ports/index.js";
import { piProvider, piTextJudgeCommand } from "./pi.js";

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
}

/**
 * Three-tier Pi CLI bundle resolution for `container-readonly` (ADR 0007 §1.4):
 * 1. Explicit override (`GROUNDS_PI_CLI` or `bundledPiCliPath`) -> "override"
 * 2. Local installed pure-JS `@earendil-works/pi-coding-agent` bundle -> "bundled"
 * 3. Otherwise rely on `pi` installed in the custom OCI image -> "image"
 */
export function resolveHostPiBundle(opts: {
  policy?: "auto" | "bundled" | "image" | "override";
  overridePath?: string;
} = {}): { source: "bundled" | "override"; bundleDir: string; entryFile: string } | undefined {
  if (opts.policy === "image") return undefined;
  const envOverride = opts.overridePath ?? process.env.GROUNDS_PI_CLI;
  if (envOverride && existsSync(envOverride)) {
    const resolved = realpathSync(envOverride);
    return { source: "override", bundleDir: dirname(resolved), entryFile: basename(resolved) };
  }
  if (opts.policy === "override") return undefined;

  // Try module resolution first (when bundled as a dependency)
  try {
    const req = createRequire(import.meta.url);
    const resolved = realpathSync(req.resolve("@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
    if (existsSync(resolved)) {
      return { source: "bundled", bundleDir: dirname(resolved), entryFile: basename(resolved) };
    }
  } catch { /* fall through to well-known global install locations */ }

  const candidates = [
    join(homedir(), ".npm-global", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const resolved = realpathSync(candidate);
      return { source: "bundled", bundleDir: dirname(resolved), entryFile: basename(resolved) };
    }
  }
  return undefined;
}

function decodePiJsonl(rawStdout: Buffer, wallDurationMs: number): {
  finalMessage: string;
  providerFailed: boolean;
  normalizedEventsJsonl: Uint8Array;
  metrics: PiJudgeExecutionResult["metrics"];
  observedModel?: string;
  observedToolCalls: number;
} {
  const lines = rawStdout.toString("utf8").split(/\r?\n/);
  const normalizedLines: string[] = [];
  const usageEvents: UsageEventData[] = [];
  let finalMessage = "";
  let providerFailed = false;
  let observedModel: string | undefined;
  let observedToolCalls = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(trimmed) as JsonValue;
    } catch {
      continue;
    }
    const decoded = piProvider.decode(parsed);
    for (const { event } of decoded.events) {
      normalizedLines.push(JSON.stringify(event));
      if (event.kind === "message" && event.role === "assistant") {
        finalMessage = event.text;
      } else if (event.kind === "tool-call") {
        observedToolCalls++;
      } else if (event.kind === "error") {
        providerFailed = true;
      } else if (event.kind === "usage") {
        usageEvents.push(event);
        if (event.model) observedModel = event.model;
      }
    }
  }

  const usage = aggregateUsageEvents(usageEvents);
  return {
    finalMessage,
    providerFailed,
    normalizedEventsJsonl: Buffer.from(normalizedLines.join("\n") + (normalizedLines.length ? "\n" : ""), "utf8"),
    metrics: {
      wallDurationMs,
      ...usage,
    },
    ...(observedModel ? { observedModel } : {}),
    observedToolCalls,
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
    return {
      isolation: "text-no-tools",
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
      materializeFiles(deliveryDir, request.deliveryFiles);
      materializeFiles(graderDir, request.graderMaterials);

      const bundle = this.options.containerPiCommand
        ? undefined
        : resolveHostPiBundle({
            ...(request.piSource ? { policy: request.piSource } : {}),
            ...(this.options.bundledPiCliPath ? { overridePath: this.options.bundledPiCliPath } : {}),
          });
      const resolvedPiSource: "bundled" | "image" | "override" = bundle ? bundle.source : "image";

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

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      for await (const chunk of selected.runtime.streamLogs(owner, instanceId, job.jobId, { follow: true })) {
        const buf = Buffer.from(chunk.data);
        if (chunk.source === "stderr") stderrChunks.push(buf);
        else stdoutChunks.push(buf);
      }

      const deadline = Date.now() + (request.timeoutMs ?? 60_000);
      let status = await selected.runtime.inspectJob(owner, instanceId, job.jobId);
      while ((status.state === "starting" || status.state === "running") && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
        status = await selected.runtime.inspectJob(owner, instanceId, job.jobId);
      }

      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks);
      const wallDurationMs = Math.max(0, Date.now() - started);
      const decoded = decodePiJsonl(stdout, wallDurationMs);
      return {
        isolation: "container-readonly",
        containerIsolation: selected.isolation,
        runtimeBackend: selected.backend,
        resolvedPiSource,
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
