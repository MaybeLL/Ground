// Built-in two-tier Pi Agent Judge orchestration (ADR 0006 §4.2):
// - Tier 1 (container-readonly): coding tasks, file-backed working tasks, multi-item manifests,
//   material repositories, traces, or forced container mode.
//   Mounts delivery + hidden materials read-only and restricts Pi to `--tools read,grep,find,ls`.
// - Tier 2 (text-no-tools): pure-text / final-message working tasks without workspace needs.
//   Runs Pi with `--no-tools` (zero fs/shell/MCP access) on frozen text inputs only.
// Supports both `measure` gradings (suites/experiments) and daily independent `gate` gradings
// following the strict 5-stage `blind -> freeze -> reconcile -> handoff -> submit` protocol.
import {
  acceptExecution,
  beginExecution,
  claimRunner,
  confirmExecutionStopped,
  digestOf,
  evaluatorStopped,
  executionHostLost,
  failExecutionInfrastructure,
  faultGrader,
  isExecutionTerminal,
  isGradingTerminal,
  isText,
  parseOciEnvironmentContent,
  parseTaskContent,
  prepareExecution,
  providerEnded,
  recordExecutionMetrics,
  recordProtocolStage,
  recordReceipt,
  refOf,
  registerAgentEvaluator,
  requestExecutionCancel,
  requestGradingCancel,
  sameRef,
  submitGrade,
  validateGrade,
  validateGradingSubmission,
  type AgentExecution,
  type CommandOutputRef,
  type Decision,
  type DeterministicCheckResult,
  type ExecutionMetrics,
  type Grade,
  type GradingRecord,
  type IsolationLevel,
  type JudgeIsolation,
  type JudgeMetadata,
  type MaterialRepository,
  type OciEnvironmentContent,
  type OutputCaptureMode,
  type Result,
  type RevisionRef,
  type RuntimeBackend,
  type RuntimePolicy,
  type Scale,
  type TaskContent,
  type TaskKind,
  type Timestamp,
  type UsageCoverage,
  type VerificationCommand,
} from "../domain/index.js";
import type {
  BlobRef,
  BlobSource,
  PiJudgeCandidateDelivery,
  PiJudgeCheckCommandOutcome,
  PiJudgeChecksResult,
  PiJudgeExecutionResult,
  PiJudgeFileEntry,
  PiJudgeLockHandle,
  PiJudgePort,
  WorkRepositories,
} from "../ports/index.js";
import type { ArchiveRepairs } from "./archive-repairs.js";
import { readBlobBytes, verifiedArtifact } from "./artifacts.js";
import { casesOf, type Material } from "./evaluation-suites.js";
import { gateEvidence } from "./grading.js";
import { blindFindings, gateVerdict, type BlindFinding } from "./managed-gates.js";
import { fail, fromRejection, succeed, type Outcome } from "./outcome.js";
import type { RequestContext } from "./requests.js";
import { builtinPiJudgeGrader, type BuiltinPiJudgeGrader } from "./rule-definitions.js";
import type { TestPlan } from "./test-measurements.js";

const DEFAULT_JUDGE_OCI: OciEnvironmentContent = {
  format: "grounds.oci/v1",
  image: "node:22-alpine",
  workdir: "/tmp",
  network: { mode: "default" },
};

const RECEIPT_PREFIX = "git-delivery:v1:";
const REF_NAMESPACE = "refs/tags/grounds/deliveries/";
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function decodeBase64Url(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  return decodeBase64(padded);
}

function decodeGitDeliveryReceipt(text: string): { commit: string; remote: string; ref: string } | undefined {
  if (!text.startsWith(RECEIPT_PREFIX)) return undefined;
  try {
    const json = decoder.decode(decodeBase64Url(text.slice(RECEIPT_PREFIX.length)));
    const value = JSON.parse(json) as Record<string, unknown>;
    const sound =
      value.format === "grounds.git-delivery/v1" &&
      typeof value.remote === "string" &&
      value.remote.length > 0 &&
      typeof value.ref === "string" &&
      value.ref.startsWith(REF_NAMESPACE) &&
      typeof value.commit === "string" &&
      OID.test(value.commit) &&
      typeof value.tree === "string" &&
      OID.test(value.tree) &&
      Array.isArray(value.parents) &&
      value.parents.every(p => typeof p === "string" && OID.test(p));
    return sound ? { commit: value.commit as string, remote: value.remote as string, ref: value.ref as string } : undefined;
  } catch {
    return undefined;
  }
}

function bytesBlobSource(bytes: Uint8Array, digest: string): BlobSource {
  return {
    digest,
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

const MAX_CHECK_PREVIEW_BYTES = 16 * 1024;

function truncateUtf8Preview(bytes: Uint8Array, maxBytes = MAX_CHECK_PREVIEW_BYTES): { bytes: Uint8Array; text: string; truncated: boolean } {
  if (bytes.byteLength <= maxBytes) {
    return { bytes, text: decoder.decode(bytes), truncated: false };
  }
  const text = decoder.decode(bytes.subarray(0, maxBytes));
  return { bytes: encoder.encode(text), text, truncated: true };
}

function safeCheckFileStem(id: string, index: number): string {
  if (/^[a-zA-Z0-9._-]+$/.test(id) && id !== "." && id !== "..") {
    return id;
  }
  const sanitized = id.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+/, "") || "check";
  return `${sanitized}-${index}`;
}

function isTrustworthyCheckOutcome(
  outcome: PiJudgeCheckCommandOutcome,
): outcome is PiJudgeCheckCommandOutcome & { readonly exitCode: number } {
  return (
    !outcome.timedOut &&
    !outcome.infraError &&
    typeof outcome.exitCode === "number" &&
    Number.isSafeInteger(outcome.exitCode)
  );
}

/**
 * Sanitize an OCI environment before running untrusted deterministic verification checks:
 * strips all `secretSlots` and enforces `network: { mode: "disabled" }`.
 */
export function sanitizeCheckEnvironment(env: OciEnvironmentContent): OciEnvironmentContent {
  const { secretSlots: _secretSlots, ...rest } = env;
  return {
    ...rest,
    network: env.network.mode === "disabled" ? env.network : { mode: "disabled" },
  };
}

/** Decide the effective two-tier isolation level for a built-in Pi Judge grading. */
export function resolveJudgeIsolation(input: {
  readonly requested: BuiltinPiJudgeGrader["isolation"];
  readonly taskKind: TaskKind;
  readonly capture?: OutputCaptureMode;
  readonly hasNonTextMaterials?: boolean;
  readonly hasMultipleItems?: boolean;
  readonly hasMaterialRepositories?: boolean;
  readonly hasVerificationCommands?: boolean;
  readonly includeTrace?: "none" | "events" | "raw";
}): JudgeIsolation {
  if (input.requested === "container-readonly") return "container-readonly";
  if (input.requested === "text-no-tools") return "text-no-tools";
  // auto: coding tasks, multi-file / non-final-message working tasks, multiple manifest items,
  // material repositories, deterministic verification commands, or worker traces go into read-only container
  if (input.taskKind === "coding") return "container-readonly";
  if (input.capture !== "final-message") return "container-readonly";
  if (input.hasNonTextMaterials) return "container-readonly";
  if (input.hasMultipleItems) return "container-readonly";
  if (input.hasMaterialRepositories) return "container-readonly";
  if (input.hasVerificationCommands) return "container-readonly";
  if (input.includeTrace && input.includeTrace !== "none") return "container-readonly";
  return "text-no-tools";
}

export interface ParsedJudgeVerdict {
  readonly grade: Grade;
  readonly rationale?: string;
  readonly evidence?: readonly string[];
}

function stripSingleJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Strictly validate a Pi Judge JSON response against the declared scale.
 * Malformed JSON, unknown categories, out-of-range scores, or missing rationales
 * are rejected cleanly so callers record `grader_fault` instead of a passing grade.
 */
export function parsePiJudgeVerdict(
  message: string,
  scale: Scale,
  expectedCriteria?: readonly string[],
): Outcome<ParsedJudgeVerdict> {
  const text = stripSingleJsonFence(message);
  if (!text) return fail("invalid", "judge returned an empty message");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("invalid", "judge output is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail("invalid", "judge output must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const rawGrade = obj.grade;
  if (!rawGrade || typeof rawGrade !== "object" || Array.isArray(rawGrade)) {
    return fail("invalid", "judge output must contain a grade object");
  }
  const g = rawGrade as Record<string, unknown>;

  let grade: Grade;
  if (g.form === "indeterminate") {
    if (!isText(g.reason, 1024)) return fail("invalid", "indeterminate grade requires a non-empty reason");
    grade = { form: "indeterminate", reason: g.reason };
  } else if (g.form === "category") {
    if (typeof g.category !== "string") return fail("invalid", "category grade requires a string category");
    grade = { form: "category", category: g.category };
  } else if (g.form === "numeric") {
    if (typeof g.value !== "number") return fail("invalid", "numeric grade requires a finite number value");
    grade = { form: "numeric", value: g.value };
  } else if (g.form === "criteria") {
    if (!Array.isArray(g.items) || g.items.length === 0) return fail("invalid", "criteria grade requires non-empty items");
    const items = [];
    for (const item of g.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return fail("invalid", "each criteria item must be an object");
      const entry = item as Record<string, unknown>;
      const evidence = entry.evidence === undefined ? [] : entry.evidence;
      if (!Array.isArray(evidence) || !evidence.every(e => typeof e === "string")) {
        return fail("invalid", "criteria evidence must be a list of strings");
      }
      items.push({
        criterionId: String(entry.criterionId ?? ""),
        independent: entry.independent as "satisfied" | "unsatisfied" | "indeterminate",
        reconciliation: entry.reconciliation as "corroborated" | "contradicted" | "not_determined",
        final: entry.final as "satisfied" | "unsatisfied" | "indeterminate",
        rationale: String(entry.rationale ?? ""),
        evidence: evidence as string[],
      });
    }
    grade = { form: "criteria", items };
  } else {
    return fail("invalid", `unknown grade form: ${String(g.form)}`);
  }

  const valid = validateGrade(
    grade,
    scale,
    expectedCriteria?.length
      ? ({ expectedCriteria } as Parameters<typeof validateGrade>[2])
      : undefined,
  );
  if (!valid.ok) return fail("invalid", valid.error.message);

  // Require rationale for category / numeric verdicts (ADR 0006 §4.2 constraint 3)
  let rationale: string | undefined;
  if (obj.rationale !== undefined) {
    if (!isText(obj.rationale, 4096)) return fail("invalid", "rationale must be non-empty text (<= 4096 chars)");
    rationale = obj.rationale;
  }
  if ((grade.form === "category" || grade.form === "numeric") && !rationale) {
    return fail("invalid", `${grade.form} verdict requires a non-empty rationale`);
  }

  let evidence: string[] | undefined;
  if (obj.evidence !== undefined) {
    if (!Array.isArray(obj.evidence) || !obj.evidence.every(e => typeof e === "string")) {
      return fail("invalid", "evidence must be a list of strings");
    }
    evidence = obj.evidence as string[];
  }

  return succeed({
    grade,
    ...(rationale !== undefined ? { rationale } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  });
}

export function buildPiJudgePrompt(input: {
  readonly isolation: JudgeIsolation;
  readonly task: { readonly summary: string; readonly context?: string; readonly criteria?: readonly { id: string; statement: string }[] };
  readonly rubric: string;
  readonly scale: Scale;
  readonly answerText?: string;
  readonly referenceMaterials?: readonly { readonly role: string; readonly path: string; readonly text?: string }[];
  readonly workerTrace?: { readonly mode: "events" | "raw"; readonly eventsJsonl?: string; readonly rawText?: string };
  readonly hasMountedWorkerTrace?: boolean;
}): string {
  const schemaHint =
    input.scale.form === "category"
      ? { grade: { form: "category", category: input.scale.categories[0] }, rationale: "concise evidence-backed explanation", evidence: ["key citation or quote"] }
      : input.scale.form === "numeric"
        ? { grade: { form: "numeric", value: input.scale.min }, rationale: "concise evidence-backed explanation", evidence: ["key citation or quote"] }
        : { grade: { form: "criteria", items: [{ criterionId: "<id>", independent: "satisfied", reconciliation: "not_determined", final: "satisfied", rationale: "...", evidence: [] }] } };

  const base = {
    role: "independent-pi-judge",
    isolation: input.isolation,
    task: input.task,
    rubric: input.rubric,
    scale: input.scale,
    responseContract: {
      instructions: "Return ONLY a strict JSON object matching the responseSchema (or {grade:{form:'indeterminate',reason:'...'}} if evidence is missing). Do not wrap in prose.",
      responseSchema: schemaHint,
    },
  };

  if (input.isolation === "text-no-tools") {
    return JSON.stringify({
      ...base,
      frozenAnswer: input.answerText ?? "",
      referenceMaterials: input.referenceMaterials ?? [],
      ...(input.workerTrace ? { workerTrace: input.workerTrace } : {}),
    });
  }

  return JSON.stringify({
    ...base,
    mounts: {
      delivery: "/grounds-delivery (read-only)",
      graderMaterials: "/grounds-grader (read-only)",
      ...(input.hasMountedWorkerTrace ? { workerTrace: "/grounds-grader/worker-trace (read-only)" } : {}),
    },
    instructions: "Inspect the read-only delivery under /grounds-delivery and hidden reference materials under /grounds-grader using your read-only tools. Never attempt to modify files.",
  });
}

export interface InlineDeterministicCheckSummary {
  readonly id: string;
  readonly argv: readonly string[];
  readonly workdir?: string;
  readonly status: "passed" | "failed";
  readonly exitCode: number;
  readonly durationMs: number;
  readonly stdoutPreview?: string;
  readonly stdoutTruncated?: boolean;
  readonly stderrPreview?: string;
  readonly stderrTruncated?: boolean;
}

export function buildPiJudgeGateBlindPrompt(input: {
  readonly isolation: JudgeIsolation;
  readonly task: { readonly summary: string; readonly context?: string; readonly criteria: readonly { id: string; statement: string }[] };
  readonly rubric: string;
  readonly expectedCriteria: readonly string[];
  readonly answerText?: string;
  readonly deliverySummary?: readonly { readonly type: "candidate" | "artifact"; readonly id: string; readonly path: string }[];
  readonly materialRepositories?: readonly { readonly name: string; readonly commit: string }[];
  readonly hasMountedChecks?: boolean;
  readonly deterministicChecks?: readonly InlineDeterministicCheckSummary[];
}): string {
  const base = {
    role: "independent-pi-judge-gate-blind",
    phase: "blind",
    isolation: input.isolation,
    task: input.task,
    rubric: input.rubric,
    expectedCriteria: input.expectedCriteria,
    responseContract: {
      instructions:
        "Independently evaluate EVERY expected criterion strictly from the frozen delivery. " +
        "Do NOT return a top-level { grade: { form: 'indeterminate' } }. " +
        "Return ONLY a strict JSON object of the form { findings: [{ criterionId, independent: 'satisfied'|'unsatisfied'|'indeterminate', rationale, evidence: [...] }] } " +
        "covering every criterionId in expectedCriteria exactly once. Do not wrap in prose.",
      responseSchema: {
        findings: [
          {
            criterionId: input.expectedCriteria[0] ?? "<criterionId>",
            independent: "satisfied",
            rationale: "concise evidence-backed explanation",
            evidence: ["concrete citation or quote"],
          },
        ],
      },
    },
  };

  if (input.isolation === "text-no-tools") {
    return JSON.stringify({
      ...base,
      frozenAnswer: input.answerText ?? "",
      ...(input.deterministicChecks?.length ? { deterministicChecks: input.deterministicChecks } : {}),
    });
  }

  return JSON.stringify({
    ...base,
    mounts: {
      delivery: "/grounds-delivery (read-only)",
      ...(input.deliverySummary?.length ? { deliveryItems: input.deliverySummary } : {}),
      ...(input.materialRepositories?.length
        ? { materialRepositories: input.materialRepositories.map(m => ({ name: m.name, path: `/grounds-materials/${m.name} (read-only)`, commit: m.commit })) }
        : {}),
      ...(input.hasMountedChecks
        ? {
            deterministicChecksReport: "/grounds-grader/checks/report.json (read-only)",
            deterministicChecksDir: "/grounds-grader/checks (read-only)",
          }
        : {}),
    },
    instructions: input.hasMountedChecks
      ? "Inspect the read-only delivery under /grounds-delivery and the machine-verified check report at /grounds-grader/checks/report.json (plus stdout/stderr previews under /grounds-grader/checks) using your read-only tools. Never attempt to modify files."
      : "Inspect the read-only delivery under /grounds-delivery using your read-only tools. Never attempt to modify files.",
  });
}

export function buildPiJudgeGateReconcilePrompt(input: {
  readonly isolation: JudgeIsolation;
  readonly task: { readonly summary: string; readonly context?: string; readonly criteria: readonly { id: string; statement: string }[] };
  readonly rubric: string;
  readonly blindDigest: string;
  readonly findings: readonly BlindFinding[];
  readonly answerText?: string;
  readonly authorMaterials?: readonly { readonly id: string; readonly kind: string; readonly digest: string; readonly text?: string }[];
  readonly deliverySummary?: readonly { readonly type: "candidate" | "artifact"; readonly id: string; readonly path: string }[];
}): string {
  const base = {
    role: "independent-pi-judge-gate-reconcile",
    phase: "reconcile",
    isolation: input.isolation,
    task: input.task,
    rubric: input.rubric,
    blindDigest: input.blindDigest,
    frozenBlindFindings: input.findings,
    responseContract: {
      instructions:
        "Reconcile your frozen blind findings against the author materials and worker traces. " +
        "You MUST preserve each criterion's `independent` verdict verbatim from frozenBlindFindings — never modify `independent`. " +
        "Do NOT include `reusedFrom` on any item. " +
        "Do NOT return a top-level { grade: { form: 'indeterminate' } }. " +
        "Return ONLY a strict JSON object matching responseSchema covering every criterionId exactly once. Do not wrap in prose.",
      responseSchema: {
        grade: {
          form: "criteria",
          items: [
            {
              criterionId: input.findings[0]?.criterionId ?? "<criterionId>",
              independent: input.findings[0]?.independent ?? "satisfied",
              reconciliation: "corroborated",
              final: input.findings[0]?.independent ?? "satisfied",
              rationale: "reconciled evidence-backed explanation",
              evidence: ["concrete citation or quote"],
            },
          ],
        },
      },
    },
  };

  if (input.isolation === "text-no-tools") {
    return JSON.stringify({
      ...base,
      frozenAnswer: input.answerText ?? "",
      authorMaterials: input.authorMaterials ?? [],
    });
  }

  return JSON.stringify({
    ...base,
    mounts: {
      delivery: "/grounds-delivery (read-only)",
      authorIndex: "/grounds-grader/author/index.json (read-only)",
      authorMaterialsDir: "/grounds-grader/author (read-only)",
      ...(input.deliverySummary?.length ? { deliveryItems: input.deliverySummary } : {}),
    },
    instructions:
      "Read /grounds-grader/author/index.json and the mounted author materials under /grounds-grader/author, plus /grounds-delivery if needed. Never modify files.",
  });
}

/** Combine two ExecutionMetrics observations (e.g., Phase 1 blind + Phase 2 reconcile) honestly. */
export function combineExecutionMetrics(a: ExecutionMetrics, b: ExecutionMetrics): ExecutionMetrics {
  const sumOpt = (x: number | undefined, y: number | undefined): number | undefined =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const wallDurationMs = sumOpt(a.wallDurationMs, b.wallDurationMs);
  const reportedTurns = a.reportedTurns + b.reportedTurns;
  const model = b.model ?? a.model;
  let usageCoverage: UsageCoverage;
  if (a.usageCoverage === "complete" && b.usageCoverage === "complete") {
    usageCoverage = "complete";
  } else if (a.usageCoverage === "unavailable" && b.usageCoverage === "unavailable") {
    usageCoverage = "unavailable";
  } else {
    usageCoverage = "partial";
  }
  if (usageCoverage === "unavailable") {
    return {
      usageCoverage: "unavailable",
      reportedTurns: 0,
      ...(wallDurationMs !== undefined ? { wallDurationMs } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  }
  const inputTokens = sumOpt(a.inputTokens, b.inputTokens);
  const outputTokens = sumOpt(a.outputTokens, b.outputTokens);
  const cacheReadTokens = sumOpt(a.cacheReadTokens, b.cacheReadTokens);
  const cacheWriteTokens = sumOpt(a.cacheWriteTokens, b.cacheWriteTokens);
  const totalTokens = sumOpt(a.totalTokens, b.totalTokens);
  const costUsd = sumOpt(a.costUsd, b.costUsd);
  return {
    usageCoverage,
    reportedTurns,
    ...(wallDurationMs !== undefined ? { wallDurationMs } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export interface PiJudgeServiceDeps {
  readonly ctx: RequestContext;
  readonly executor: PiJudgePort;
  readonly ledgerId: () => Promise<string>;
  readonly repairs?: ArchiveRepairs;
}

export interface PiJudgeRunInput {
  readonly gradingId: string;
  readonly runtimePolicy?: RuntimePolicy;
  readonly repositoryPath?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface PiJudgeRunResult {
  readonly gradingId: string;
  readonly status: GradingRecord["status"];
  readonly isolation: JudgeIsolation;
  readonly grade?: Grade;
  readonly checks?: readonly DeterministicCheckResult[];
  readonly fault?: string;
  readonly judgeMetadata: JudgeMetadata;
}

export interface PiJudgeReconcileResult {
  readonly gradingId: string;
  readonly status: "not-started" | "active" | "reconciled" | "already-terminal";
  readonly gradingStatus: GradingRecord["status"];
  readonly orphanCleaned?: boolean;
  readonly detail?: string;
}

interface AuthorMaterialEntry {
  readonly id: string;
  readonly digest: string;
  readonly kind: "trace-events" | "trace-raw" | "material";
  readonly file: string;
  readonly bytes: Uint8Array;
}

interface LoadedCommon {
  readonly grading: GradingRecord;
  readonly grader: BuiltinPiJudgeGrader;
  readonly graderRef: RevisionRef;
  readonly task: TaskContent;
  readonly taskContext?: string;
  readonly deliveryFiles: PiJudgeFileEntry[];
  readonly answerText?: string;
  readonly materialRepositories?: readonly MaterialRepository[];
  readonly ociEnv: OciEnvironmentContent;
  readonly includeTrace: "none" | "events" | "raw";
}

interface LoadedMeasure extends LoadedCommon {
  readonly mode: "measure";
  readonly deliveryCandidate?: PiJudgeCandidateDelivery;
  readonly materials: readonly Material[];
  readonly workerTraceEvents?: Uint8Array;
  readonly workerTraceRaw?: Uint8Array;
}

interface LoadedGate extends LoadedCommon {
  readonly mode: "gate";
  readonly runId: string;
  readonly expectedCriteria: readonly string[];
  readonly deliveryCandidates: PiJudgeCandidateDelivery[];
  readonly deliverySummary: readonly { readonly type: "candidate" | "artifact"; readonly id: string; readonly path: string }[];
  readonly hasMultipleItems: boolean;
  readonly resolvedRepoPath?: string;
  readonly authorMaterials: readonly AuthorMaterialEntry[];
  readonly checkOciEnv?: OciEnvironmentContent;
}

type LoadedTarget = LoadedMeasure | LoadedGate;

export class PiJudgeService {
  constructor(private readonly deps: PiJudgeServiceDeps) {}

  private hashRawBytes(bytes: Uint8Array): string {
    return "sha256:" + (this.deps.ctx.hashBytes ? this.deps.ctx.hashBytes(bytes) : this.deps.ctx.hash(decoder.decode(bytes)));
  }

  private async persistCheckResults(
    r: WorkRepositories,
    outcomes: readonly (PiJudgeCheckCommandOutcome & { readonly exitCode: number })[],
    commandsById: ReadonlyMap<string, VerificationCommand>,
    runtimeBackend: RuntimeBackend,
    containerIsolation: IsolationLevel,
  ): Promise<DeterministicCheckResult[]> {
    const putOutputRef = async (
      bytes: Uint8Array,
      complete: boolean,
      observedBytes: number,
    ): Promise<CommandOutputRef> => {
      const digest = this.hashRawBytes(bytes);
      const blob = await r.blobs.put(bytesBlobSource(bytes, digest));
      return {
        digest: blob.digest,
        byteLength: blob.byteLength,
        chunkCount: blob.chunkCount,
        complete,
        observedBytes: Number.isSafeInteger(observedBytes) && observedBytes >= 0 ? observedBytes : blob.byteLength,
      };
    };

    const results: DeterministicCheckResult[] = [];
    for (const o of outcomes) {
      const cmd = commandsById.get(o.id);
      const argv = o.argv.length > 0 ? [...o.argv] : cmd ? [...cmd.argv] : [];
      const workdir = o.workdir ?? cmd?.workdir;
      const stdout = await putOutputRef(o.stdout, o.stdoutComplete, o.stdoutObservedBytes);
      const stderr = await putOutputRef(o.stderr, o.stderrComplete, o.stderrObservedBytes);
      const durationMs = Number.isFinite(o.durationMs) && o.durationMs >= 0 ? Math.trunc(o.durationMs) : 0;
      results.push({
        id: o.id,
        argv,
        ...(workdir !== undefined ? { workdir } : {}),
        status: o.exitCode === 0 ? "passed" : "failed",
        exitCode: o.exitCode,
        durationMs,
        stdout,
        stderr,
        runtimeBackend,
        containerIsolation,
      });
    }
    return results;
  }

  private async persistExecBlobs(
    r: WorkRepositories,
    execResult: PiJudgeExecutionResult,
  ): Promise<{ rawRef: BlobRef; evRef: BlobRef; outRef: BlobRef; errRef: BlobRef }> {
    const rawDigest = this.hashRawBytes(execResult.rawStdout);
    const evDigest = this.hashRawBytes(execResult.normalizedEventsJsonl);
    const outBytes = encoder.encode(execResult.finalMessage);
    const outDigest = this.hashRawBytes(outBytes);
    const errDigest = this.hashRawBytes(execResult.rawStderr);
    const rawRef = await r.blobs.put(bytesBlobSource(execResult.rawStdout, rawDigest));
    const evRef = await r.blobs.put(bytesBlobSource(execResult.normalizedEventsJsonl, evDigest));
    const outRef = await r.blobs.put(bytesBlobSource(outBytes, outDigest));
    const errRef = await r.blobs.put(bytesBlobSource(execResult.rawStderr, errDigest));
    return { rawRef, evRef, outRef, errRef };
  }

  private async invokeExecutor(params: {
    readonly gradingId: string;
    readonly sandboxId: string;
    readonly isolation: JudgeIsolation;
    readonly prompt: string;
    readonly grader: BuiltinPiJudgeGrader;
    readonly ociEnv: OciEnvironmentContent;
    readonly deliveryFiles: readonly PiJudgeFileEntry[];
    readonly deliveryCandidate?: PiJudgeCandidateDelivery;
    readonly deliveryCandidates?: readonly PiJudgeCandidateDelivery[];
    readonly materialRepositories?: readonly MaterialRepository[];
    readonly graderMaterials: readonly PiJudgeFileEntry[];
    readonly runtimePolicy?: RuntimePolicy;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ result?: PiJudgeExecutionResult; infraError?: string }> {
    try {
      if (params.isolation === "text-no-tools") {
        const result = await this.deps.executor.runTextNoTools({
          gradingId: params.gradingId,
          sandboxId: params.sandboxId,
          prompt: params.prompt,
          ...(params.grader.provider ? { provider: params.grader.provider } : {}),
          ...(params.grader.model ? { model: params.grader.model } : {}),
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        return { result };
      }
      const result = await this.deps.executor.runContainerReadonly({
        gradingId: params.gradingId,
        ledgerId: await this.deps.ledgerId(),
        sandboxId: params.sandboxId,
        prompt: params.prompt,
        ...(params.grader.provider ? { provider: params.grader.provider } : {}),
        ...(params.grader.model ? { model: params.grader.model } : {}),
        ...(params.grader.piSource ? { piSource: params.grader.piSource } : {}),
        environment: params.ociEnv,
        ...(params.runtimePolicy ? { runtimePolicy: params.runtimePolicy } : {}),
        deliveryFiles: params.deliveryFiles,
        ...(params.deliveryCandidate ? { deliveryCandidate: params.deliveryCandidate } : {}),
        ...(params.deliveryCandidates?.length ? { deliveryCandidates: params.deliveryCandidates } : {}),
        ...(params.materialRepositories?.length ? { materialRepositories: params.materialRepositories } : {}),
        graderMaterials: params.graderMaterials,
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });
      return { result };
    } catch (err) {
      return { infraError: err instanceof Error ? err.message : String(err) };
    }
  }

  private async settleCancelledInTx(
    r: WorkRepositories,
    g: GradingRecord,
    exec: AgentExecution,
    at: Timestamp,
  ): Promise<Outcome<GradingRecord>> {
    const execSteps: AgentExecution[] = [];
    let curExec = exec;
    const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
      if (!res.ok) throw new Error(res.error.message);
      if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
    };
    if (!isExecutionTerminal(curExec)) {
      stepExec(requestExecutionCancel(curExec, { at }));
      if (!isExecutionTerminal(curExec) && curExec.stop !== "idle") {
        stepExec(confirmExecutionStopped(curExec, { at }));
      }
    }

    let curGrading = g;
    const gradingSteps: GradingRecord[] = [];
    if (!curGrading.cancelIntent) {
      const requested = requestGradingCancel(curGrading, { at });
      if (!requested.ok) return fromRejection(requested.error);
      if (requested.value.state !== curGrading) {
        curGrading = requested.value.state;
        gradingSteps.push(curGrading);
      }
    }
    if (!isGradingTerminal(curGrading)) {
      const stopped = evaluatorStopped(curGrading, { at });
      if (!stopped.ok) return fromRejection(stopped.error);
      if (stopped.value.state !== curGrading) {
        curGrading = stopped.value.state;
        gradingSteps.push(curGrading);
      }
    }

    let execVer = exec.version;
    for (const s of execSteps) {
      await r.executions.save(s, execVer);
      execVer = s.version;
    }
    let gradingVer = g.version;
    for (const s of gradingSteps) {
      await r.gradings.save(s, gradingVer);
      gradingVer = s.version;
    }

    const [planIntent] = await r.intents.listForSubject("run-agent-grader", "grading_record", g.id);
    if (planIntent && planIntent.state !== "completed") {
      await r.intents.save({
        ...planIntent,
        state: "completed",
        result: { status: curGrading.status },
        updatedAt: at,
        version: planIntent.version + 1,
      }, planIntent.version);
    }

    return succeed(curGrading);
  }

  async run(input: PiJudgeRunInput): Promise<Outcome<PiJudgeRunResult>> {
    let lock: PiJudgeLockHandle | null | undefined;
    if (this.deps.executor.tryAcquireLock) {
      lock = this.deps.executor.tryAcquireLock(input.gradingId);
      if (!lock) return fail("conflict", "grading is already actively running in another process");
    }
    try {
      return await this.runLocked(input);
    } finally {
      lock?.release();
    }
  }

  private async runLocked(input: PiJudgeRunInput): Promise<Outcome<PiJudgeRunResult>> {
    // Phase 1: Load frozen grading, grader, task, delivery files, and materials (read-only transaction)
    const loaded = await this.deps.ctx.units.run("read", async (r): Promise<Outcome<LoadedTarget>> => {
      const grading = await r.gradings.get(input.gradingId);
      if (!grading) return fail("not-found", "grading record does not exist");
      if (isGradingTerminal(grading)) return fail("conflict", `grading is already ${grading.status}`);
      if (grading.cancelIntent) return fail("conflict", "grading cancellation was requested");

      const graderRev = await r.definitions.getRevision(grading.graderRevision.definitionId, grading.graderRevision.revisionId);
      const grader = graderRev && builtinPiJudgeGrader(graderRev.content);
      if (!graderRev || !grader) return fail("unsupported", "grading does not use a builtin-pi-judge grader");

      // Resolve OCI environment if configured on grader (never silently fall back on missing/non-OCI env)
      let ociEnv: OciEnvironmentContent = DEFAULT_JUDGE_OCI;
      let hasExplicitGraderEnv = false;
      if (grader.environment || grader.environmentRevisionId) {
        if (!grader.environment || !grader.environmentRevisionId) {
          return fail("conflict", "pi judge grader environment reference is incomplete");
        }
        const envRev = await r.definitions.getRevision(grader.environment.definitionId, grader.environmentRevisionId);
        if (!envRev) {
          return fail("conflict", `configured pi judge environment revision ${grader.environmentRevisionId} does not exist`);
        }
        const parsedOci = parseOciEnvironmentContent(envRev.content);
        if (!parsedOci.ok) {
          return fail("unsupported", `configured pi judge environment must be grounds.oci/v1: ${parsedOci.error.message}`);
        }
        ociEnv = parsedOci.value;
        hasExplicitGraderEnv = true;
      }

      if (grading.purpose === "gate") {
        if (grading.origin.type !== "gate" || !grading.binding) {
          return fail("conflict", "gate grading is missing its gate origin or binding");
        }
        const run = await r.taskRuns.get(grading.origin.taskRunId);
        if (!run?.manifest || run.manifest.digest !== grading.binding.manifestDigest) {
          return fail("conflict", "frozen gate delivery manifest is missing or changed");
        }
        const taskRev = await r.definitions.getRevision(run.taskRevision.definitionId, run.taskRevision.revisionId);
        const parsedTask = parseTaskContent(taskRev?.content);
        if (!taskRev || !parsedTask.ok) return fail("conflict", "frozen task revision is unavailable");

        const hasVerificationCommands = (parsedTask.value.verificationCommands?.length ?? 0) > 0;
        if (hasVerificationCommands && input.runtimePolicy === "host") {
          return fail("unsupported", "deterministic verification checks cannot run on host runtime");
        }

        let checkOciEnv: OciEnvironmentContent | undefined;
        if (hasVerificationCommands) {
          let baseCheckEnv: OciEnvironmentContent = DEFAULT_JUDGE_OCI;
          if (hasExplicitGraderEnv) {
            baseCheckEnv = ociEnv;
          } else if (run.environment) {
            const runEnvRev = await r.definitions.getRevision(
              run.environment.revision.definitionId,
              run.environment.revision.revisionId,
            );
            if (runEnvRev) {
              const parsedRunOci = parseOciEnvironmentContent(runEnvRev.content);
              if (parsedRunOci.ok) {
                baseCheckEnv = parsedRunOci.value;
              }
            }
          }
          checkOciEnv = sanitizeCheckEnvironment(baseCheckEnv);
        }

        const [workerIntent] = await r.intents.listForSubject("managed-worker", "task_run", run.id);
        const workerRepo =
          typeof (workerIntent?.payload as { repository?: unknown } | undefined)?.repository === "string"
            ? (workerIntent!.payload as { repository: string }).repository
            : undefined;
        const resolvedRepoPath = input.repositoryPath ?? workerRepo;

        const manifestItems = run.manifest.items;
        const hasMultipleItems = manifestItems.length > 1;
        const hasCandidates = manifestItems.some(i => i.type === "candidate");
        const prefixArtifacts = hasMultipleItems || hasCandidates;

        const deliveryFiles: PiJudgeFileEntry[] = [];
        const deliveryCandidates: PiJudgeCandidateDelivery[] = [];
        const deliverySummary: { type: "candidate" | "artifact"; id: string; path: string }[] = [];
        let answerText: string | undefined;
        let artifactIdx = 0;
        let candidateIdx = 0;

        for (const item of manifestItems) {
          if (item.type === "artifact") {
            artifactIdx += 1;
            const saved = await verifiedArtifact(r, run.id, item.id, item.receipt, this.deps.ctx.hash);
            if (!saved) return fail("unavailable", "frozen delivery artifact cannot be verified");
            const prefix = prefixArtifacts ? `artifact-${artifactIdx}` : "";
            deliverySummary.push({ type: "artifact", id: item.id, path: prefix ? `/grounds-delivery/${prefix}` : "/grounds-delivery" });
            for (const f of saved.files) {
              const merged = await readBlobBytes(r.blobs, f.content);
              if (!merged) return fail("unavailable", `artifact chunk missing for ${f.path}`);
              const entryPath = prefix ? `${prefix}/${f.path}` : f.path;
              deliveryFiles.push({ path: entryPath, bytes: merged });
              if (!prefix && (f.path === "answer.md" || saved.files.length === 1)) {
                answerText = decoder.decode(merged);
              }
            }
          } else if (item.type === "candidate") {
            candidateIdx += 1;
            const decoded = decodeGitDeliveryReceipt(item.receipt);
            if (!decoded) return fail("conflict", `frozen coding candidate ${item.id} has an invalid delivery receipt`);
            const subdir = `candidate-${candidateIdx}`;
            deliverySummary.push({ type: "candidate", id: item.id, path: `/grounds-delivery/${subdir}` });
            deliveryCandidates.push({
              id: item.id,
              subdir,
              ...(resolvedRepoPath ? { repositoryPath: resolvedRepoPath } : {}),
              commit: decoded.commit,
              receipt: item.receipt,
            });
          }
        }

        const includeTrace = grader.includeTrace ?? "none";
        const authorMaterials: AuthorMaterialEntry[] = [];
        if (includeTrace === "events" || includeTrace === "raw") {
          const archived = await gateEvidence(r, run);
          let evIdx = 0;
          let rawIdx = 0;
          for (const [key, ref] of archived) {
            if (key.startsWith("events:")) {
              evIdx += 1;
              const bytes = await readBlobBytes(r.blobs, ref);
              if (!bytes) return fail("unavailable", `archived trace blob missing for ${key}`);
              authorMaterials.push({
                id: key,
                digest: ref.digest,
                kind: "trace-events",
                file: evIdx === 1 ? "author/trace-events.jsonl" : `author/trace-events-${evIdx}.jsonl`,
                bytes,
              });
            } else if (includeTrace === "raw" && key.startsWith("transcript:")) {
              rawIdx += 1;
              const bytes = await readBlobBytes(r.blobs, ref);
              if (!bytes) return fail("unavailable", `archived trace blob missing for ${key}`);
              authorMaterials.push({
                id: key,
                digest: ref.digest,
                kind: "trace-raw",
                file: rawIdx === 1 ? "author/trace-raw.jsonl" : `author/trace-raw-${rawIdx}.jsonl`,
                bytes,
              });
            }
          }
        }

        let matIdx = 0;
        for (const m of grading.materials) {
          if (/^(transcript|events):/.test(m.id)) continue;
          const described = await r.blobs.describe(m.digest);
          if (!described) continue;
          const bytes = await readBlobBytes(r.blobs, described);
          if (!bytes) return fail("unavailable", `author material chunk missing for ${m.id}`);
          matIdx += 1;
          authorMaterials.push({
            id: m.id,
            digest: m.digest,
            kind: "material",
            file: `author/material-${matIdx}`,
            bytes,
          });
        }

        const taskContext =
          typeof (taskRev.content as { context?: unknown }).context === "string"
            ? (taskRev.content as { context: string }).context
            : undefined;
        const materialRepositories = parsedTask.value.materialRepositories?.length
          ? parsedTask.value.materialRepositories
          : undefined;

        return succeed({
          mode: "gate",
          grading,
          grader,
          graderRef: refOf(graderRev),
          task: parsedTask.value,
          ...(taskContext ? { taskContext } : {}),
          runId: run.id,
          expectedCriteria: grading.binding.expectedCriteria,
          deliveryFiles,
          deliveryCandidates,
          deliverySummary,
          hasMultipleItems,
          ...(resolvedRepoPath ? { resolvedRepoPath } : {}),
          ...(answerText !== undefined ? { answerText } : {}),
          ...(materialRepositories ? { materialRepositories } : {}),
          ociEnv,
          ...(checkOciEnv ? { checkOciEnv } : {}),
          includeTrace,
          authorMaterials,
        });
      }

      // Measure path: load TestPlan + frozen Suite snapshot
      const [intent] = await r.intents.listForSubject("run-agent-grader", "grading_record", input.gradingId);
      if (!intent) return fail("not-found", "agent grader execution plan is missing");
      const plan = intent.payload as unknown as TestPlan;

      const suiteRev = await r.definitions.getRevision(plan.suite.definitionId, plan.suite.revisionId);
      if (!suiteRev || !sameRef(refOf(suiteRev), plan.suite)) return fail("conflict", "frozen suite snapshot is missing");
      const suiteCase = casesOf(suiteRev).find(c => c.key === plan.caseKey);
      const binding = suiteCase?.bindings.find(b => b.key === plan.bindingKey);
      if (!suiteCase || !binding) return fail("conflict", "frozen case or binding is missing");

      const taskRev = await r.definitions.getRevision(suiteCase.taskRevision.definitionId, suiteCase.taskRevision.revisionId);
      const parsedTask = parseTaskContent(taskRev?.content);
      if (!taskRev || !parsedTask.ok) return fail("conflict", "frozen task revision is unavailable");

      const deliveryFiles: PiJudgeFileEntry[] = [];
      let deliveryCandidate: PiJudgeCandidateDelivery | undefined;
      let answerText: string | undefined;
      const run = await r.taskRuns.get(plan.runId);
      const targetItem = run?.manifest?.items.find(item => item.id === plan.deliveryId);
      if (!run || !targetItem) return fail("conflict", "frozen delivery item is missing");

      if (targetItem.type === "artifact") {
        const saved = await verifiedArtifact(r, run.id, targetItem.id, targetItem.receipt, this.deps.ctx.hash);
        if (!saved) return fail("unavailable", "frozen delivery artifact cannot be verified");
        for (const f of saved.files) {
          const merged = await readBlobBytes(r.blobs, f.content);
          if (!merged) return fail("unavailable", `artifact chunk missing for ${f.path}`);
          deliveryFiles.push({ path: f.path, bytes: merged });
          if (f.path === "answer.md" || saved.files.length === 1) {
            answerText = decoder.decode(merged);
          }
        }
      } else if (targetItem.type === "candidate") {
        const repoPath = input.repositoryPath ?? plan.repository;
        if (!plan.commit || !repoPath) {
          return fail("conflict", "frozen coding candidate delivery is missing commit or repository path");
        }
        deliveryCandidate = {
          id: targetItem.id,
          repositoryPath: repoPath,
          commit: plan.commit,
          receipt: plan.receipt,
        };
      }

      const taskContext =
        typeof (taskRev.content as { context?: unknown }).context === "string"
          ? (taskRev.content as { context: string }).context
          : undefined;
      const materialRepositories = parsedTask.value.materialRepositories?.length
        ? parsedTask.value.materialRepositories
        : undefined;

      const includeTrace = binding.includeTrace ?? grader.includeTrace ?? "none";
      let workerTraceEvents: Uint8Array | undefined;
      let workerTraceRaw: Uint8Array | undefined;
      if (includeTrace === "events" || includeTrace === "raw") {
        const archived = await gateEvidence(r, run);
        for (const [key, ref] of archived) {
          if (key.startsWith("events:") && !workerTraceEvents) {
            workerTraceEvents = await readBlobBytes(r.blobs, ref);
          } else if (includeTrace === "raw" && key.startsWith("transcript:") && !workerTraceRaw) {
            workerTraceRaw = await readBlobBytes(r.blobs, ref);
          }
        }
      }

      return succeed({
        mode: "measure",
        grading,
        grader,
        graderRef: refOf(graderRev),
        task: parsedTask.value,
        ...(taskContext ? { taskContext } : {}),
        deliveryFiles,
        ...(deliveryCandidate ? { deliveryCandidate } : {}),
        ...(answerText !== undefined ? { answerText } : {}),
        ...(materialRepositories ? { materialRepositories } : {}),
        materials: binding.materials,
        ociEnv,
        includeTrace,
        ...(workerTraceEvents ? { workerTraceEvents } : {}),
        ...(workerTraceRaw ? { workerTraceRaw } : {}),
      });
    });

    if (!loaded.ok) return loaded;
    const target = loaded.value;

    // Resolve any active archive repairs for gate candidate deliveries when ArchiveRepairs + repositoryPath are available
    let resolvedGateCandidates: PiJudgeCandidateDelivery[] | undefined;
    if (target.mode === "gate" && target.deliveryCandidates.length > 0) {
      resolvedGateCandidates = [...target.deliveryCandidates];
      if (this.deps.repairs && target.resolvedRepoPath) {
        for (let i = 0; i < resolvedGateCandidates.length; i++) {
          const cand = resolvedGateCandidates[i]!;
          const observed = await this.deps.repairs.current(
            target.runId,
            { id: cand.id!, receipt: cand.receipt },
            target.resolvedRepoPath,
          );
          if (
            observed.observation.recordedCommit &&
            (observed.observation.status === "intact" || observed.observation.status === "ref-changed")
          ) {
            const activeId =
              "activeArchiveId" in observed.observation && typeof observed.observation.activeArchiveId === "string"
                ? observed.observation.activeArchiveId
                : cand.id;
            resolvedGateCandidates[i] = {
              ...cand,
              ...(activeId ? { id: activeId } : {}),
              commit: observed.observation.recordedCommit,
              receipt: observed.receipt,
            };
          }
        }
      }
    }

    const capture = target.task.outputs?.length === 1 ? target.task.outputs[0]!.capture : undefined;
    const isolation = resolveJudgeIsolation({
      requested: target.grader.isolation,
      taskKind: target.task.kind,
      ...(capture ? { capture } : {}),
      hasNonTextMaterials:
        target.mode === "measure"
          ? target.materials.some((m: Material) => m.role === "hidden-test" || m.executable === true)
          : target.authorMaterials.length > 0,
      hasMultipleItems: target.mode === "gate" ? target.hasMultipleItems : false,
      hasMaterialRepositories: (target.materialRepositories?.length ?? 0) > 0,
      hasVerificationCommands: target.mode === "gate" && (target.task.verificationCommands?.length ?? 0) > 0,
      includeTrace: target.includeTrace,
    });

    // Phase 2: Register evaluator AgentExecution (role = "evaluator", permanently non-intervenable)
    const executionId = this.deps.ctx.newId();
    const sandboxId = `pi-judge-${executionId}`;
    const registered = await this.deps.ctx.units.run("write", async r => {
      const g = await r.gradings.get(input.gradingId, { lock: true });
      if (!g || isGradingTerminal(g) || g.cancelIntent) return fail("conflict", "grading is no longer active");
      if (g.evaluator) return fail("conflict", "an evaluator is already registered on this grading");
      const at = this.deps.ctx.now();
      const created = acceptExecution({
        id: executionId,
        role: "evaluator",
        owner: { type: "grading_record", id: g.id },
        agentRevision: target.graderRef,
        capabilities: { resume: false, verifiableStop: true, events: "partial" },
        at,
      });
      if (!created.ok) return fromRejection(created.error);
      const prepared = prepareExecution(created.value.state, { sandboxId, at });
      if (!prepared.ok) return fromRejection(prepared.error);
      const claimed = claimRunner(prepared.value.state, { runnerId: sandboxId, at });
      if (!claimed.ok) return fromRejection(claimed.error);
      const started = beginExecution(claimed.value.state, {
        runnerId: sandboxId,
        sessionRef: `pi-judge-${isolation}-${executionId}`,
        at,
      });
      if (!started.ok) return fromRejection(started.error);
      const attached = registerAgentEvaluator(g, { executionId, at });
      if (!attached.ok) return fromRejection(attached.error);
      await r.executions.create(created.value.state);
      await r.executions.save(prepared.value.state, created.value.state.version);
      await r.executions.save(claimed.value.state, prepared.value.state.version);
      await r.executions.save(started.value.state, claimed.value.state.version);
      await r.gradings.save(attached.value.state, g.version);
      return succeed({ executionId });
    });
    if (!registered.ok) return registered;

    const rubricDigestRes = digestOf(target.grader.rubric, this.deps.ctx.hash);
    if (!rubricDigestRes.ok) return fromRejection(rubricDigestRes.error);
    const rubricDigest = rubricDigestRes.value;

    if (target.mode === "gate") {
      return this.runGate({
        input,
        target,
        deliveryCandidates: resolvedGateCandidates ?? [],
        isolation,
        executionId,
        sandboxId,
        rubricDigest,
      });
    }

    return this.runMeasure({
      input,
      target,
      isolation,
      executionId,
      sandboxId,
      rubricDigest,
    });
  }

  private async runGate(params: {
    readonly input: PiJudgeRunInput;
    readonly target: LoadedGate;
    readonly deliveryCandidates: readonly PiJudgeCandidateDelivery[];
    readonly isolation: JudgeIsolation;
    readonly executionId: string;
    readonly sandboxId: string;
    readonly rubricDigest: string;
  }): Promise<Outcome<PiJudgeRunResult>> {
    const { input, target, deliveryCandidates, isolation, executionId, sandboxId, rubricDigest } = params;
    const { grader, task, taskContext, deliveryFiles, deliverySummary, answerText, materialRepositories, ociEnv, checkOciEnv, includeTrace, authorMaterials, expectedCriteria } = target;

    const buildMetadata = (
      primary: PiJudgeExecutionResult | undefined,
      secondary: PiJudgeExecutionResult | undefined,
      metrics: ExecutionMetrics | undefined,
      traceDigest: string | undefined,
    ): JudgeMetadata => {
      const model = secondary?.observedModel ?? primary?.observedModel ?? grader.model;
      const containerIsolation = secondary?.containerIsolation ?? primary?.containerIsolation;
      const runtimeBackend = secondary?.runtimeBackend ?? primary?.runtimeBackend;
      const piSource = secondary?.resolvedPiSource ?? primary?.resolvedPiSource;
      const piVersion = secondary?.piVersion ?? primary?.piVersion;
      return {
        judgeProvider: grader.provider ?? "pi",
        ...(model ? { judgeModel: model } : {}),
        rubricDigest,
        judgeIsolation: isolation,
        ...(containerIsolation ? { containerIsolation } : {}),
        ...(runtimeBackend ? { runtimeBackend } : {}),
        ...(piSource ? { piSource } : {}),
        ...(piVersion ? { piVersion } : {}),
        traceIncluded: includeTrace,
        ...(metrics ? { metrics } : {}),
        ...(traceDigest ? { traceDigest } : {}),
      };
    };

    // Phase 0 (pre-blind): Run deterministic verification commands if declared by the task
    const verificationCommands = task.verificationCommands ?? [];
    const commandsById = new Map<string, VerificationCommand>(verificationCommands.map(c => [c.id, c]));
    let verifiedChecksData:
      | {
          readonly outcomes: readonly (PiJudgeCheckCommandOutcome & { readonly exitCode: number })[];
          readonly runtimeBackend: RuntimeBackend;
          readonly containerIsolation: IsolationLevel;
        }
      | undefined;
    const checkGraderMaterials: PiJudgeFileEntry[] = [];
    const inlineCheckSummaries: InlineDeterministicCheckSummary[] = [];

    if (verificationCommands.length > 0) {
      const settlePreBlindCancelled = (): Promise<Outcome<PiJudgeRunResult>> =>
        this.deps.ctx.units.run("write", async r => {
          const g = await r.gradings.get(input.gradingId, { lock: true });
          const exec = await r.executions.get(executionId, { lock: true });
          if (!g || !exec) return fail("conflict", "grading or evaluator execution disappeared");
          if (isGradingTerminal(g)) return fail("conflict", `grading already finished as ${g.status}`);
          const at = this.deps.ctx.now();
          const cancelled = await this.settleCancelledInTx(r, g, exec, at);
          if (!cancelled.ok) return cancelled;
          return succeed({
            gradingId: cancelled.value.id,
            status: cancelled.value.status,
            isolation,
            judgeMetadata: buildMetadata(undefined, undefined, undefined, undefined),
          });
        });

      const settlePreBlindFault = (
        detail: string,
        partial?: {
          readonly outcomes: readonly (PiJudgeCheckCommandOutcome & { readonly exitCode: number })[];
          readonly runtimeBackend: RuntimeBackend;
          readonly containerIsolation: IsolationLevel;
        },
      ): Promise<Outcome<PiJudgeRunResult>> =>
        this.deps.ctx.units.run("write", async r => {
          const g = await r.gradings.get(input.gradingId, { lock: true });
          const exec = await r.executions.get(executionId, { lock: true });
          if (!g || !exec) return fail("conflict", "grading or evaluator execution disappeared");
          if (isGradingTerminal(g)) return fail("conflict", `grading already finished as ${g.status}`);
          const at = this.deps.ctx.now();
          if (g.cancelIntent || input.signal?.aborted) {
            const cancelled = await this.settleCancelledInTx(r, g, exec, at);
            if (!cancelled.ok) return cancelled;
            return succeed({
              gradingId: cancelled.value.id,
              status: cancelled.value.status,
              isolation,
              judgeMetadata: buildMetadata(undefined, undefined, undefined, undefined),
            });
          }

          const partialChecks = partial?.outcomes.length
            ? await this.persistCheckResults(
                r,
                partial.outcomes,
                commandsById,
                partial.runtimeBackend,
                partial.containerIsolation,
              )
            : undefined;
          const judgeMetadata = buildMetadata(undefined, undefined, undefined, undefined);
          const boundedDetail = detail.slice(0, 1024);

          const execSteps: AgentExecution[] = [];
          let curExec = exec;
          const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
            if (!res.ok) throw new Error(res.error.message);
            if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
          };
          stepExec(confirmExecutionStopped(curExec, { at }));
          stepExec(failExecutionInfrastructure(curExec, { detail: boundedDetail, at }));

          const stopped = evaluatorStopped(g, { at });
          if (!stopped.ok) return fromRejection(stopped.error);
          const faulted = faultGrader(stopped.value.state, {
            detail: boundedDetail,
            ...(partialChecks?.length ? { checks: partialChecks } : {}),
            judgeMetadata,
            at,
          });
          if (!faulted.ok) return fromRejection(faulted.error);

          let ver = exec.version;
          for (const s of execSteps) { await r.executions.save(s, ver); ver = s.version; }
          await r.gradings.save(stopped.value.state, g.version);
          await r.gradings.save(faulted.value.state, stopped.value.state.version);

          return succeed({
            gradingId: faulted.value.state.id,
            status: faulted.value.state.status,
            isolation,
            ...(faulted.value.state.checks ? { checks: faulted.value.state.checks } : {}),
            ...(faulted.value.state.fault ? { fault: faulted.value.state.fault } : {}),
            judgeMetadata,
          });
        });

      if (!this.deps.executor.runVerificationChecks) {
        return settlePreBlindFault("pi judge port does not support deterministic verification checks");
      }

      let checksResult: PiJudgeChecksResult | undefined;
      let checksThrownError: string | undefined;
      try {
        checksResult = await this.deps.executor.runVerificationChecks({
          gradingId: input.gradingId,
          ledgerId: await this.deps.ledgerId(),
          sandboxId: `${sandboxId}-checks`,
          environment: checkOciEnv ?? sanitizeCheckEnvironment(DEFAULT_JUDGE_OCI),
          ...(input.runtimePolicy ? { runtimePolicy: input.runtimePolicy } : {}),
          commands: verificationCommands,
          deliveryFiles,
          ...(deliveryCandidates.length ? { deliveryCandidates } : {}),
          ...(materialRepositories ? { materialRepositories } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (err) {
        checksThrownError = err instanceof Error ? err.message : String(err);
      }

      if (checksResult?.aborted || input.signal?.aborted) {
        return settlePreBlindCancelled();
      }
      if (checksThrownError !== undefined || !checksResult) {
        return settlePreBlindFault(checksThrownError ?? "deterministic verification checks failed");
      }

      const partialValidOutcomes: (PiJudgeCheckCommandOutcome & { readonly exitCode: number })[] = [];
      const seenValidIds = new Set<string>();
      let checkFailureReason: string | undefined;

      for (const o of checksResult.results) {
        if (!commandsById.has(o.id)) {
          checkFailureReason ??= `verification check returned unknown id '${o.id}'`;
          continue;
        }
        if (seenValidIds.has(o.id)) {
          checkFailureReason ??= `verification check returned duplicate result for '${o.id}'`;
          continue;
        }
        if (o.timedOut) {
          checkFailureReason ??= `verification check '${o.id}' timed out`;
          continue;
        }
        if (o.infraError) {
          checkFailureReason ??= `verification check '${o.id}' failed with infrastructure error: ${o.infraError}`;
          continue;
        }
        if (!isTrustworthyCheckOutcome(o)) {
          checkFailureReason ??= `verification check '${o.id}' finished without a trustworthy exit code`;
          continue;
        }
        seenValidIds.add(o.id);
        partialValidOutcomes.push(o);
      }

      if (!checkFailureReason && (partialValidOutcomes.length !== verificationCommands.length || !verificationCommands.every(c => seenValidIds.has(c.id)))) {
        checkFailureReason = `deterministic verification checks did not return trustworthy results for all ${verificationCommands.length} expected commands`;
      }

      if (checkFailureReason) {
        return settlePreBlindFault(checkFailureReason, {
          outcomes: partialValidOutcomes,
          runtimeBackend: checksResult.runtimeBackend,
          containerIsolation: checksResult.containerIsolation,
        });
      }

      verifiedChecksData = {
        outcomes: partialValidOutcomes,
        runtimeBackend: checksResult.runtimeBackend,
        containerIsolation: checksResult.containerIsolation,
      };

      const reportEntries: Record<string, unknown>[] = [];
      for (let i = 0; i < partialValidOutcomes.length; i++) {
        const o = partialValidOutcomes[i]!;
        const cmd = commandsById.get(o.id);
        const argv = o.argv.length > 0 ? [...o.argv] : cmd ? [...cmd.argv] : [];
        const workdir = o.workdir ?? cmd?.workdir;
        const status: "passed" | "failed" = o.exitCode === 0 ? "passed" : "failed";
        const durationMs = Number.isFinite(o.durationMs) && o.durationMs >= 0 ? Math.trunc(o.durationMs) : 0;
        const stem = safeCheckFileStem(o.id, i);
        const stdoutPreview = truncateUtf8Preview(o.stdout);
        const stderrPreview = truncateUtf8Preview(o.stderr);
        const stdoutFile = `checks/${stem}.stdout.txt`;
        const stderrFile = `checks/${stem}.stderr.txt`;

        checkGraderMaterials.push(
          { path: stdoutFile, bytes: stdoutPreview.bytes },
          { path: stderrFile, bytes: stderrPreview.bytes },
        );

        reportEntries.push({
          id: o.id,
          argv,
          ...(workdir !== undefined ? { workdir } : {}),
          status,
          exitCode: o.exitCode,
          durationMs,
          stdout: {
            digest: this.hashRawBytes(o.stdout),
            byteLength: o.stdout.byteLength,
            observedBytes: o.stdoutObservedBytes,
            complete: o.stdoutComplete,
            previewPath: `/grounds-grader/${stdoutFile}`,
            previewTruncated: stdoutPreview.truncated,
          },
          stderr: {
            digest: this.hashRawBytes(o.stderr),
            byteLength: o.stderr.byteLength,
            observedBytes: o.stderrObservedBytes,
            complete: o.stderrComplete,
            previewPath: `/grounds-grader/${stderrFile}`,
            previewTruncated: stderrPreview.truncated,
          },
        });

        inlineCheckSummaries.push({
          id: o.id,
          argv,
          ...(workdir !== undefined ? { workdir } : {}),
          status,
          exitCode: o.exitCode,
          durationMs,
          ...(stdoutPreview.text ? { stdoutPreview: stdoutPreview.text, stdoutTruncated: stdoutPreview.truncated } : {}),
          ...(stderrPreview.text ? { stderrPreview: stderrPreview.text, stderrTruncated: stderrPreview.truncated } : {}),
        });
      }

      const reportJson = JSON.stringify(
        {
          runtimeBackend: checksResult.runtimeBackend,
          containerIsolation: checksResult.containerIsolation,
          allPassed: partialValidOutcomes.every(o => o.exitCode === 0),
          checks: reportEntries,
        },
        null,
        2,
      );
      checkGraderMaterials.unshift({ path: "checks/report.json", bytes: encoder.encode(reportJson) });
    }

    // Phase 1 (blind): NEVER include worker traces or author materials
    const blindPrompt = buildPiJudgeGateBlindPrompt({
      isolation,
      task: {
        summary: task.summary,
        ...(taskContext ? { context: taskContext } : {}),
        criteria: task.criteria,
      },
      rubric: grader.rubric,
      expectedCriteria,
      ...(answerText !== undefined ? { answerText } : {}),
      deliverySummary,
      ...(materialRepositories ? { materialRepositories: materialRepositories.map(m => ({ name: m.name, commit: m.commit })) } : {}),
      ...(isolation === "container-readonly" && checkGraderMaterials.length > 0 ? { hasMountedChecks: true } : {}),
      ...(isolation === "text-no-tools" && inlineCheckSummaries.length > 0 ? { deterministicChecks: inlineCheckSummaries } : {}),
    });

    const phase1 = await this.invokeExecutor({
      gradingId: input.gradingId,
      sandboxId,
      isolation,
      prompt: blindPrompt,
      grader,
      ociEnv,
      deliveryFiles,
      ...(deliveryCandidates.length ? { deliveryCandidates } : {}),
      ...(materialRepositories ? { materialRepositories } : {}),
      graderMaterials: isolation === "container-readonly" ? checkGraderMaterials : [],
      ...(input.runtimePolicy ? { runtimePolicy: input.runtimePolicy } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const execResult1 = phase1.result;
    const infraError1 = phase1.infraError;
    const toolViolation1 =
      isolation === "text-no-tools" && execResult1 && execResult1.observedToolCalls > 0
        ? `text-no-tools judge unexpectedly executed ${execResult1.observedToolCalls} tool call(s)`
        : undefined;

    const findings =
      !infraError1 && !toolViolation1 && execResult1 && execResult1.exitCode === 0 && !execResult1.providerFailed
        ? blindFindings(execResult1.finalMessage, expectedCriteria)
        : undefined;

    // Subcase A: Phase 1 failed or produced invalid blind findings -> settle fault (or cancel if cancelled)
    if (!findings || !execResult1) {
      return this.deps.ctx.units.run("write", async r => {
        const g = await r.gradings.get(input.gradingId, { lock: true });
        const exec = await r.executions.get(executionId, { lock: true });
        if (!g || !exec) return fail("conflict", "grading or evaluator execution disappeared");
        if (isGradingTerminal(g)) return fail("conflict", `grading already finished as ${g.status}`);

        const at = this.deps.ctx.now();
        if (g.cancelIntent || input.signal?.aborted) {
          const cancelled = await this.settleCancelledInTx(r, g, exec, at);
          if (!cancelled.ok) return cancelled;
          return succeed({
            gradingId: cancelled.value.id,
            status: cancelled.value.status,
            isolation,
            judgeMetadata: buildMetadata(execResult1, undefined, execResult1?.metrics, undefined),
          });
        }

        let rawRef: BlobRef | undefined;
        let outRef: BlobRef | undefined;
        if (execResult1) {
          const persisted = await this.persistExecBlobs(r, execResult1);
          rawRef = persisted.rawRef;
          outRef = persisted.outRef;
          const evPayload = {
            executionId,
            isolation,
            trace: { provider: "pi", coverage: "full", raw: persisted.rawRef, events: persisted.evRef, usage: execResult1.metrics },
            output: persisted.outRef,
            stderr: persisted.errRef,
          };
          const evHash = digestOf(evPayload, this.deps.ctx.hash);
          if (!evHash.ok) return fromRejection(evHash.error);
          await r.intents.register({
            id: this.deps.ctx.newId(),
            requestId: `evaluator-output-${executionId}`,
            kind: "evaluator-output",
            subject: { type: "grading_record", id: g.id },
            requestHash: evHash.value,
            payload: evPayload,
            result: {},
            state: "completed",
            createdAt: at,
            updatedAt: at,
            version: 1,
          });
        }

        const judgeMetadata = buildMetadata(execResult1, undefined, execResult1?.metrics, rawRef?.digest);
        const execSteps: AgentExecution[] = [];
        let curExec = exec;
        const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
          if (!res.ok) throw new Error(res.error.message);
          if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
        };
        if (execResult1) {
          const providerOk = !infraError1 && !toolViolation1 && execResult1.exitCode === 0 && !execResult1.providerFailed;
          stepExec(providerEnded(curExec, { at, outcome: providerOk ? "succeeded" : "failed" }));
          if (rawRef) stepExec(recordReceipt(curExec, { kind: "trajectory", ref: `sql-evidence:${rawRef.digest}`, at }));
          if (outRef) stepExec(recordReceipt(curExec, { kind: "output", ref: `sql-evidence:${outRef.digest}`, at }));
          stepExec(recordExecutionMetrics(curExec, { metrics: execResult1.metrics, at }));
          stepExec(confirmExecutionStopped(curExec, { at }));
        } else {
          stepExec(confirmExecutionStopped(curExec, { at }));
          stepExec(failExecutionInfrastructure(curExec, { detail: (infraError1 ?? "pi judge blind phase failed").slice(0, 1024), at }));
        }

        const persistedChecks = verifiedChecksData
          ? await this.persistCheckResults(
              r,
              verifiedChecksData.outcomes,
              commandsById,
              verifiedChecksData.runtimeBackend,
              verifiedChecksData.containerIsolation,
            )
          : undefined;

        const stopped = evaluatorStopped(g, { at });
        if (!stopped.ok) return fromRejection(stopped.error);
        const faultDetail = (
          toolViolation1 ??
          infraError1 ??
          (execResult1 && (execResult1.exitCode !== 0 || execResult1.providerFailed)
            ? `pi judge exited with code ${execResult1.exitCode}`
            : "invalid blind findings: judge must return one independent finding per expected criterion")
        ).slice(0, 1024);
        const faulted = faultGrader(stopped.value.state, {
          detail: faultDetail,
          ...(persistedChecks?.length ? { checks: persistedChecks } : {}),
          judgeMetadata,
          at,
        });
        if (!faulted.ok) return fromRejection(faulted.error);

        let ver = exec.version;
        for (const s of execSteps) { await r.executions.save(s, ver); ver = s.version; }
        await r.gradings.save(stopped.value.state, g.version);
        await r.gradings.save(faulted.value.state, stopped.value.state.version);

        return succeed({
          gradingId: faulted.value.state.id,
          status: faulted.value.state.status,
          isolation,
          ...(faulted.value.state.checks ? { checks: faulted.value.state.checks } : {}),
          ...(faulted.value.state.fault ? { fault: faulted.value.state.fault } : {}),
          judgeMetadata,
        });
      });
    }

    // Subcase B: No readable author materials -> deterministic 1-phase fold with all 5 protocol stages
    if (authorMaterials.length === 0) {
      const foldedGrade: Grade = {
        form: "criteria",
        items: findings.map(f => ({
          criterionId: f.criterionId,
          independent: f.independent,
          reconciliation: "not_determined" as const,
          final: f.independent,
          rationale: f.rationale,
          evidence: f.evidence,
        })),
      };

      return this.deps.ctx.units.run("write", async r => {
        const g = await r.gradings.get(input.gradingId, { lock: true });
        const exec = await r.executions.get(executionId, { lock: true });
        if (!g || !exec) return fail("conflict", "grading or evaluator execution disappeared");
        if (isGradingTerminal(g)) return fail("conflict", `grading already finished as ${g.status}`);

        const at = this.deps.ctx.now();
        if (g.cancelIntent || input.signal?.aborted) {
          const cancelled = await this.settleCancelledInTx(r, g, exec, at);
          if (!cancelled.ok) return cancelled;
          return succeed({
            gradingId: cancelled.value.id,
            status: cancelled.value.status,
            isolation,
            judgeMetadata: buildMetadata(execResult1, undefined, execResult1.metrics, undefined),
          });
        }

        const { rawRef, evRef, outRef, errRef } = await this.persistExecBlobs(r, execResult1);
        const blindDigest = outRef.digest;

        const blindPayload = {
          executionId,
          blindDigest,
          findings,
          trace: { provider: "pi", coverage: "full", raw: rawRef, events: evRef, usage: execResult1.metrics },
          output: outRef,
          stderr: errRef,
        };
        const blindHash = digestOf(blindPayload, this.deps.ctx.hash);
        if (!blindHash.ok) return fromRejection(blindHash.error);
        await r.intents.register({
          id: this.deps.ctx.newId(),
          requestId: `gate-blind-${executionId}`,
          kind: "gate-blind",
          subject: { type: "grading_record", id: g.id },
          requestHash: blindHash.value,
          payload: blindPayload,
          result: {},
          state: "completed",
          createdAt: at,
          updatedAt: at,
          version: 1,
        });

        const evPayload = {
          executionId,
          isolation,
          trace: { provider: "pi", coverage: "full", raw: rawRef, events: evRef, usage: execResult1.metrics },
          output: outRef,
          stderr: errRef,
        };
        const evHash = digestOf(evPayload, this.deps.ctx.hash);
        if (!evHash.ok) return fromRejection(evHash.error);
        await r.intents.register({
          id: this.deps.ctx.newId(),
          requestId: `evaluator-output-${executionId}`,
          kind: "evaluator-output",
          subject: { type: "grading_record", id: g.id },
          requestHash: evHash.value,
          payload: evPayload,
          result: {},
          state: "completed",
          createdAt: at,
          updatedAt: at,
          version: 1,
        });

        const judgeMetadata = buildMetadata(execResult1, undefined, execResult1.metrics, rawRef.digest);
        const execSteps: AgentExecution[] = [];
        let curExec = exec;
        const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
          if (!res.ok) throw new Error(res.error.message);
          if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
        };
        stepExec(recordProtocolStage(curExec, { stage: "blind", at }));
        stepExec(recordProtocolStage(curExec, { stage: "freeze", blindDigest, at }));
        stepExec(recordProtocolStage(curExec, { stage: "reconcile", at }));
        stepExec(recordProtocolStage(curExec, { stage: "handoff", at }));
        stepExec(recordProtocolStage(curExec, { stage: "submit", at }));
        stepExec(providerEnded(curExec, { at, outcome: "succeeded" }));
        stepExec(recordReceipt(curExec, { kind: "trajectory", ref: `sql-evidence:${rawRef.digest}`, at }));
        stepExec(recordReceipt(curExec, { kind: "output", ref: `sql-evidence:${outRef.digest}`, at }));
        stepExec(recordExecutionMetrics(curExec, { metrics: execResult1.metrics, at }));
        stepExec(confirmExecutionStopped(curExec, { at }));

        const persistedChecks = verifiedChecksData
          ? await this.persistCheckResults(
              r,
              verifiedChecksData.outcomes,
              commandsById,
              verifiedChecksData.runtimeBackend,
              verifiedChecksData.containerIsolation,
            )
          : undefined;

        const stopped = evaluatorStopped(g, { at });
        if (!stopped.ok) return fromRejection(stopped.error);
        const priorGates = (await r.gradings.listForTaskRun(target.runId)).filter(p => p.id !== g.id);
        const submitted = submitGrade(
          stopped.value.state,
          { grade: foldedGrade, ...(persistedChecks?.length ? { checks: persistedChecks } : {}), judgeMetadata, at },
          { priorGates },
        );
        if (!submitted.ok) return fromRejection(submitted.error);

        let ver = exec.version;
        for (const s of execSteps) { await r.executions.save(s, ver); ver = s.version; }
        await r.gradings.save(stopped.value.state, g.version);
        await r.gradings.save(submitted.value.state, stopped.value.state.version);

        return succeed({
          gradingId: submitted.value.state.id,
          status: submitted.value.state.status,
          isolation,
          ...(submitted.value.state.grade ? { grade: submitted.value.state.grade } : {}),
          ...(submitted.value.state.checks ? { checks: submitted.value.state.checks } : {}),
          judgeMetadata,
        });
      });
    }

    // Subcase C: Readable author materials exist -> durably freeze blind findings BEFORE Phase 2 reconcile
    const frozen = await this.deps.ctx.units.run("write", async r => {
      const g = await r.gradings.get(input.gradingId, { lock: true });
      const exec = await r.executions.get(executionId, { lock: true });
      if (!g || !exec) return fail("conflict", "grading or evaluator execution disappeared");
      if (isGradingTerminal(g)) return fail("conflict", `grading already finished as ${g.status}`);

      const at = this.deps.ctx.now();
      if (g.cancelIntent || input.signal?.aborted) {
        const cancelled = await this.settleCancelledInTx(r, g, exec, at);
        if (!cancelled.ok) return cancelled;
        return succeed({ cancelled: true as const, grading: cancelled.value });
      }

      const { rawRef, evRef, outRef, errRef } = await this.persistExecBlobs(r, execResult1);
      const blindDigest = outRef.digest;

      const blindPayload = {
        executionId,
        blindDigest,
        findings,
        trace: { provider: "pi", coverage: "full", raw: rawRef, events: evRef, usage: execResult1.metrics },
        output: outRef,
        stderr: errRef,
      };
      const blindHash = digestOf(blindPayload, this.deps.ctx.hash);
      if (!blindHash.ok) return fromRejection(blindHash.error);
      await r.intents.register({
        id: this.deps.ctx.newId(),
        requestId: `gate-blind-${executionId}`,
        kind: "gate-blind",
        subject: { type: "grading_record", id: g.id },
        requestHash: blindHash.value,
        payload: blindPayload,
        result: {},
        state: "completed",
        createdAt: at,
        updatedAt: at,
        version: 1,
      });

      const execSteps: AgentExecution[] = [];
      let curExec = exec;
      const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
        if (!res.ok) throw new Error(res.error.message);
        if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
      };
      stepExec(recordProtocolStage(curExec, { stage: "blind", at }));
      stepExec(recordProtocolStage(curExec, { stage: "freeze", blindDigest, at }));
      stepExec(recordProtocolStage(curExec, { stage: "reconcile", at }));

      let ver = exec.version;
      for (const s of execSteps) { await r.executions.save(s, ver); ver = s.version; }
      return succeed({ cancelled: false as const, blindDigest, blindRawDigest: rawRef.digest });
    });
    if (!frozen.ok) return frozen;
    if (frozen.value.cancelled) {
      return succeed({
        gradingId: frozen.value.grading.id,
        status: frozen.value.grading.status,
        isolation,
        judgeMetadata: buildMetadata(execResult1, undefined, execResult1.metrics, undefined),
      });
    }

    const { blindDigest, blindRawDigest } = frozen.value;

    // Phase 2 (reconcile): isolated invocation with frozen findings + mounted /grounds-grader/author/index.json
    const authorIndex = {
      blindDigest,
      materials: authorMaterials.map(m => ({
        id: m.id,
        kind: m.kind,
        digest: m.digest,
        path: `/grounds-grader/${m.file}`,
      })),
    };
    const reconcileGraderMaterials: PiJudgeFileEntry[] = [
      { path: "author/index.json", bytes: encoder.encode(JSON.stringify(authorIndex, null, 2)) },
      ...authorMaterials.map(m => ({ path: m.file, bytes: m.bytes })),
      ...(isolation === "container-readonly" ? checkGraderMaterials : []),
    ];

    const reconcilePrompt = buildPiJudgeGateReconcilePrompt({
      isolation,
      task: {
        summary: task.summary,
        ...(taskContext ? { context: taskContext } : {}),
        criteria: task.criteria,
      },
      rubric: grader.rubric,
      blindDigest,
      findings,
      ...(answerText !== undefined ? { answerText } : {}),
      ...(isolation === "text-no-tools"
        ? {
            authorMaterials: authorMaterials.map(m => ({
              id: m.id,
              kind: m.kind,
              digest: m.digest,
              text: decoder.decode(m.bytes),
            })),
          }
        : {}),
      deliverySummary,
    });

    const phase2 = await this.invokeExecutor({
      gradingId: input.gradingId,
      sandboxId,
      isolation,
      prompt: reconcilePrompt,
      grader,
      ociEnv,
      deliveryFiles,
      ...(deliveryCandidates.length ? { deliveryCandidates } : {}),
      ...(materialRepositories ? { materialRepositories } : {}),
      graderMaterials: reconcileGraderMaterials,
      ...(input.runtimePolicy ? { runtimePolicy: input.runtimePolicy } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const execResult2 = phase2.result;
    const infraError2 = phase2.infraError;
    const toolViolation2 =
      isolation === "text-no-tools" && execResult2 && execResult2.observedToolCalls > 0
        ? `text-no-tools judge unexpectedly executed ${execResult2.observedToolCalls} tool call(s)`
        : undefined;
    const combinedMetrics = execResult2
      ? combineExecutionMetrics(execResult1.metrics, execResult2.metrics)
      : execResult1.metrics;

    const reconciledGrade =
      !infraError2 && !toolViolation2 && execResult2 && execResult2.exitCode === 0 && !execResult2.providerFailed
        ? gateVerdict(execResult2.finalMessage, findings, { forbidReuse: true })
        : undefined;

    return this.deps.ctx.units.run("write", async r => {
      const g = await r.gradings.get(input.gradingId, { lock: true });
      const exec = await r.executions.get(executionId, { lock: true });
      if (!g || !exec) return fail("conflict", "grading or evaluator execution disappeared");
      if (isGradingTerminal(g)) return fail("conflict", `grading already finished as ${g.status}`);

      const at = this.deps.ctx.now();
      if (g.cancelIntent || input.signal?.aborted) {
        const cancelled = await this.settleCancelledInTx(r, g, exec, at);
        if (!cancelled.ok) return cancelled;
        return succeed({
          gradingId: cancelled.value.id,
          status: cancelled.value.status,
          isolation,
          judgeMetadata: buildMetadata(execResult1, execResult2, combinedMetrics, blindRawDigest),
        });
      }

      let rawRef2: BlobRef | undefined;
      let outRef2: BlobRef | undefined;
      if (execResult2) {
        const persisted = await this.persistExecBlobs(r, execResult2);
        rawRef2 = persisted.rawRef;
        outRef2 = persisted.outRef;
        const evPayload = {
          executionId,
          isolation,
          trace: { provider: "pi", coverage: "full", raw: persisted.rawRef, events: persisted.evRef, usage: combinedMetrics },
          output: persisted.outRef,
          stderr: persisted.errRef,
        };
        const evHash = digestOf(evPayload, this.deps.ctx.hash);
        if (!evHash.ok) return fromRejection(evHash.error);
        await r.intents.register({
          id: this.deps.ctx.newId(),
          requestId: `evaluator-output-${executionId}`,
          kind: "evaluator-output",
          subject: { type: "grading_record", id: g.id },
          requestHash: evHash.value,
          payload: evPayload,
          result: {},
          state: "completed",
          createdAt: at,
          updatedAt: at,
          version: 1,
        });
      }

      const priorGates = (await r.gradings.listForTaskRun(target.runId)).filter(p => p.id !== g.id);
      const validSubmission = reconciledGrade ? validateGradingSubmission(reconciledGrade, g, priorGates) : undefined;
      const canSubmit = !infraError2 && !toolViolation2 && Boolean(reconciledGrade) && Boolean(validSubmission?.ok);

      const judgeMetadata = buildMetadata(execResult1, execResult2, combinedMetrics, rawRef2?.digest ?? blindRawDigest);

      const execSteps: AgentExecution[] = [];
      let curExec = exec;
      const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
        if (!res.ok) throw new Error(res.error.message);
        if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
      };

      if (canSubmit) {
        stepExec(recordProtocolStage(curExec, { stage: "handoff", at }));
        stepExec(recordProtocolStage(curExec, { stage: "submit", at }));
      }
      if (execResult2) {
        const providerOk = !infraError2 && !toolViolation2 && execResult2.exitCode === 0 && !execResult2.providerFailed;
        stepExec(providerEnded(curExec, { at, outcome: providerOk ? "succeeded" : "failed" }));
        if (rawRef2) stepExec(recordReceipt(curExec, { kind: "trajectory", ref: `sql-evidence:${rawRef2.digest}`, at }));
        if (outRef2) stepExec(recordReceipt(curExec, { kind: "output", ref: `sql-evidence:${outRef2.digest}`, at }));
        stepExec(recordExecutionMetrics(curExec, { metrics: combinedMetrics, at }));
        stepExec(confirmExecutionStopped(curExec, { at }));
      } else {
        stepExec(recordExecutionMetrics(curExec, { metrics: combinedMetrics, at }));
        stepExec(confirmExecutionStopped(curExec, { at }));
        stepExec(failExecutionInfrastructure(curExec, { detail: (infraError2 ?? "pi judge reconcile failed").slice(0, 1024), at }));
      }

      const persistedChecks = verifiedChecksData
        ? await this.persistCheckResults(
            r,
            verifiedChecksData.outcomes,
            commandsById,
            verifiedChecksData.runtimeBackend,
            verifiedChecksData.containerIsolation,
          )
        : undefined;

      const stopped = evaluatorStopped(g, { at });
      if (!stopped.ok) return fromRejection(stopped.error);

      let finalGrading: GradingRecord;
      if (canSubmit && reconciledGrade) {
        const submitted = submitGrade(
          stopped.value.state,
          { grade: reconciledGrade, ...(persistedChecks?.length ? { checks: persistedChecks } : {}), judgeMetadata, at },
          { priorGates },
        );
        if (!submitted.ok) return fromRejection(submitted.error);
        finalGrading = submitted.value.state;
      } else {
        const faultDetail = (
          toolViolation2 ??
          infraError2 ??
          (execResult2 && (execResult2.exitCode !== 0 || execResult2.providerFailed)
            ? `pi judge reconcile exited with code ${execResult2.exitCode}`
            : !reconciledGrade
              ? "invalid reconcile verdict: judge mutated frozen blind findings, used forbidden reuse, or returned malformed JSON"
              : validSubmission && !validSubmission.ok
                ? `invalid reconcile verdict: ${validSubmission.error.message}`
                : "pi judge reconcile produced no usable verdict")
        ).slice(0, 1024);
        const faulted = faultGrader(stopped.value.state, {
          detail: faultDetail,
          ...(persistedChecks?.length ? { checks: persistedChecks } : {}),
          judgeMetadata,
          at,
        });
        if (!faulted.ok) return fromRejection(faulted.error);
        finalGrading = faulted.value.state;
      }

      let ver = exec.version;
      for (const s of execSteps) { await r.executions.save(s, ver); ver = s.version; }
      await r.gradings.save(stopped.value.state, g.version);
      await r.gradings.save(finalGrading, stopped.value.state.version);

      return succeed({
        gradingId: finalGrading.id,
        status: finalGrading.status,
        isolation,
        ...(finalGrading.grade ? { grade: finalGrading.grade } : {}),
        ...(finalGrading.checks ? { checks: finalGrading.checks } : {}),
        ...(finalGrading.fault ? { fault: finalGrading.fault } : {}),
        judgeMetadata,
      });
    });
  }

  private async runMeasure(params: {
    readonly input: PiJudgeRunInput;
    readonly target: LoadedMeasure;
    readonly isolation: JudgeIsolation;
    readonly executionId: string;
    readonly sandboxId: string;
    readonly rubricDigest: string;
  }): Promise<Outcome<PiJudgeRunResult>> {
    const { input, target, isolation, executionId, sandboxId, rubricDigest } = params;
    const { grader, task, taskContext, deliveryFiles, deliveryCandidate, answerText, materialRepositories, materials, ociEnv, includeTrace, workerTraceEvents, workerTraceRaw } = target;

    // Phase 3: Build prompt & invoke PiJudgePort outside ledger lock
    const graderMaterialFiles: PiJudgeFileEntry[] = materials.map((m: Material) => ({
      path: m.path,
      bytes: decodeBase64(m.base64),
      ...(m.executable ? { executable: true as const } : {}),
    }));
    if (workerTraceEvents) {
      graderMaterialFiles.push({ path: "worker-trace/events.jsonl", bytes: workerTraceEvents });
    }
    if (workerTraceRaw) {
      graderMaterialFiles.push({ path: "worker-trace/raw.jsonl", bytes: workerTraceRaw });
    }
    const referenceMaterialsText =
      isolation === "text-no-tools"
        ? materials.map((m: Material) => ({
            role: m.role,
            path: m.path,
            text: decoder.decode(decodeBase64(m.base64)),
          }))
        : undefined;

    const workerTracePrompt =
      isolation === "text-no-tools" && includeTrace !== "none" && (workerTraceEvents || workerTraceRaw)
        ? {
            mode: includeTrace,
            ...(workerTraceEvents ? { eventsJsonl: decoder.decode(workerTraceEvents) } : {}),
            ...(workerTraceRaw ? { rawText: decoder.decode(workerTraceRaw) } : {}),
          }
        : undefined;

    const prompt = buildPiJudgePrompt({
      isolation,
      task: {
        summary: task.summary,
        ...(taskContext ? { context: taskContext } : {}),
        ...(task.criteria.length ? { criteria: task.criteria } : {}),
      },
      rubric: grader.rubric,
      scale: grader.scale,
      ...(answerText !== undefined ? { answerText } : {}),
      ...(referenceMaterialsText ? { referenceMaterials: referenceMaterialsText } : {}),
      ...(workerTracePrompt ? { workerTrace: workerTracePrompt } : {}),
      ...(isolation === "container-readonly" && (workerTraceEvents || workerTraceRaw) ? { hasMountedWorkerTrace: true } : {}),
    });

    const invoked = await this.invokeExecutor({
      gradingId: input.gradingId,
      sandboxId,
      isolation,
      prompt,
      grader,
      ociEnv,
      deliveryFiles,
      ...(deliveryCandidate ? { deliveryCandidate } : {}),
      ...(materialRepositories ? { materialRepositories } : {}),
      graderMaterials: graderMaterialFiles,
      ...(input.runtimePolicy ? { runtimePolicy: input.runtimePolicy } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const execResult = invoked.result;
    const infraError = invoked.infraError;

    // Phase 4: Validate verdict & commit immutable evidence, JudgeMetadata, and grade/fault
    const parsedVerdict =
      !infraError && execResult && execResult.exitCode === 0 && !execResult.providerFailed
        ? parsePiJudgeVerdict(
            execResult.finalMessage,
            grader.scale,
            grader.scale.form === "criteria" ? task.criteria.map(c => c.id) : undefined,
          )
        : undefined;

    // Enforce text-no-tools invariant: zero tool executions may occur in text-no-tools tier
    const toolViolation =
      isolation === "text-no-tools" && execResult && execResult.observedToolCalls > 0
        ? `text-no-tools judge unexpectedly executed ${execResult.observedToolCalls} tool call(s)`
        : undefined;

    return this.deps.ctx.units.run("write", async r => {
      const g = await r.gradings.get(input.gradingId, { lock: true });
      const exec = await r.executions.get(executionId, { lock: true });
      if (!g || !exec) return fail("conflict", "grading or evaluator execution disappeared");
      if (isGradingTerminal(g)) return fail("conflict", `grading already finished as ${g.status}`);

      const at = this.deps.ctx.now();
      if (g.cancelIntent || input.signal?.aborted) {
        const cancelled = await this.settleCancelledInTx(r, g, exec, at);
        if (!cancelled.ok) return cancelled;
        const cancelMeta: JudgeMetadata = {
          judgeProvider: grader.provider ?? "pi",
          ...(execResult?.observedModel ?? grader.model ? { judgeModel: execResult?.observedModel ?? grader.model } : {}),
          rubricDigest,
          judgeIsolation: isolation,
          ...(execResult?.containerIsolation ? { containerIsolation: execResult.containerIsolation } : {}),
          ...(execResult?.runtimeBackend ? { runtimeBackend: execResult.runtimeBackend } : {}),
          ...(execResult?.resolvedPiSource ? { piSource: execResult.resolvedPiSource } : {}),
          ...(execResult?.piVersion ? { piVersion: execResult.piVersion } : {}),
          traceIncluded: includeTrace,
          ...(execResult?.metrics ? { metrics: execResult.metrics } : {}),
        };
        return succeed({
          gradingId: cancelled.value.id,
          status: cancelled.value.status,
          isolation,
          judgeMetadata: cancelMeta,
        });
      }

      let traceDigest: string | undefined;
      let outputDigest: string | undefined;
      if (execResult) {
        const { rawRef, evRef, outRef, errRef } = await this.persistExecBlobs(r, execResult);
        traceDigest = rawRef.digest;
        outputDigest = outRef.digest;

        const evPayload = {
          executionId,
          isolation,
          trace: { provider: "pi", coverage: "full", raw: rawRef, events: evRef, usage: execResult.metrics },
          output: outRef,
          stderr: errRef,
        };
        const evHash = digestOf(evPayload, this.deps.ctx.hash);
        if (!evHash.ok) return fromRejection(evHash.error);
        await r.intents.register({
          id: this.deps.ctx.newId(),
          requestId: `evaluator-output-${executionId}`,
          kind: "evaluator-output",
          subject: { type: "grading_record", id: g.id },
          requestHash: evHash.value,
          payload: evPayload,
          result: {},
          state: "completed",
          createdAt: at,
          updatedAt: at,
          version: 1,
        });
      }

      const judgeMetadata: JudgeMetadata = {
        judgeProvider: grader.provider ?? "pi",
        ...(execResult?.observedModel ?? grader.model ? { judgeModel: execResult?.observedModel ?? grader.model } : {}),
        rubricDigest,
        judgeIsolation: isolation,
        ...(execResult?.containerIsolation ? { containerIsolation: execResult.containerIsolation } : {}),
        ...(execResult?.runtimeBackend ? { runtimeBackend: execResult.runtimeBackend } : {}),
        ...(execResult?.resolvedPiSource ? { piSource: execResult.resolvedPiSource } : {}),
        ...(execResult?.piVersion ? { piVersion: execResult.piVersion } : {}),
        traceIncluded: includeTrace,
        ...(parsedVerdict?.ok && parsedVerdict.value.rationale ? { rationale: parsedVerdict.value.rationale } : {}),
        ...(parsedVerdict?.ok && parsedVerdict.value.evidence ? { evidence: parsedVerdict.value.evidence } : {}),
        ...(execResult?.metrics ? { metrics: execResult.metrics } : {}),
        ...(traceDigest ? { traceDigest } : {}),
      };

      // Advance evaluator AgentExecution cleanly
      const execSteps: AgentExecution[] = [];
      let curExec = exec;
      const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
        if (!res.ok) throw new Error(res.error.message);
        if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
      };
      if (execResult) {
        const succeeded = !infraError && !toolViolation && execResult.exitCode === 0 && !execResult.providerFailed;
        stepExec(providerEnded(curExec, { at, outcome: succeeded ? "succeeded" : "failed" }));
        if (traceDigest) stepExec(recordReceipt(curExec, { kind: "trajectory", ref: `sql-evidence:${traceDigest}`, at }));
        if (outputDigest) stepExec(recordReceipt(curExec, { kind: "output", ref: `sql-evidence:${outputDigest}`, at }));
        stepExec(recordExecutionMetrics(curExec, { metrics: execResult.metrics, at }));
        stepExec(confirmExecutionStopped(curExec, { at }));
      } else {
        stepExec(confirmExecutionStopped(curExec, { at }));
        stepExec(failExecutionInfrastructure(curExec, { detail: (infraError ?? "pi judge failed").slice(0, 1024), at }));
      }

      const stopped = evaluatorStopped(g, { at });
      if (!stopped.ok) return fromRejection(stopped.error);

      let finalGrading: GradingRecord;
      if (!infraError && !toolViolation && parsedVerdict?.ok) {
        const submitted = submitGrade(stopped.value.state, {
          grade: parsedVerdict.value.grade,
          judgeMetadata,
          at,
        });
        if (!submitted.ok) return fromRejection(submitted.error);
        finalGrading = submitted.value.state;
      } else {
        const faultDetail = (
          toolViolation ??
          infraError ??
          (execResult && (execResult.exitCode !== 0 || execResult.providerFailed)
            ? `pi judge exited with code ${execResult.exitCode}`
            : parsedVerdict && !parsedVerdict.ok
              ? `invalid judge verdict: ${parsedVerdict.error.message}`
              : "pi judge produced no usable verdict")
        ).slice(0, 1024);
        const faulted = faultGrader(stopped.value.state, { detail: faultDetail, judgeMetadata, at });
        if (!faulted.ok) return fromRejection(faulted.error);
        finalGrading = faulted.value.state;
      }

      let ver = exec.version;
      for (const s of execSteps) { await r.executions.save(s, ver); ver = s.version; }
      await r.gradings.save(stopped.value.state, g.version);
      await r.gradings.save(finalGrading, stopped.value.state.version);

      // Mark run-agent-grader intent completed
      const [planIntent] = await r.intents.listForSubject("run-agent-grader", "grading_record", g.id);
      if (planIntent && planIntent.state !== "completed") {
        await r.intents.save({
          ...planIntent,
          state: "completed",
          result: { status: finalGrading.status, isolation },
          updatedAt: at,
          version: planIntent.version + 1,
        }, planIntent.version);
      }

      return succeed({
        gradingId: finalGrading.id,
        status: finalGrading.status,
        isolation,
        ...(finalGrading.grade ? { grade: finalGrading.grade } : {}),
        ...(finalGrading.fault ? { fault: finalGrading.fault } : {}),
        judgeMetadata,
      });
    });
  }

  /**
   * Reconcile a stale built-in Pi Judge grading whose host process crashed before settling.
   * Safe against unstarted gates (`not-started`) and live runners (`active` via liveness lock).
   */
  async reconcileStale(input: { readonly gradingId: string }): Promise<Outcome<PiJudgeReconcileResult>> {
    const initial = await this.deps.ctx.units.run("read", async r => {
      const grading = await r.gradings.get(input.gradingId);
      if (!grading) return fail("not-found", "grading record does not exist");
      if (isGradingTerminal(grading)) {
        return succeed({ kind: "terminal" as const, grading });
      }
      const graderRev = await r.definitions.getRevision(grading.graderRevision.definitionId, grading.graderRevision.revisionId);
      const grader = graderRev && builtinPiJudgeGrader(graderRev.content);
      if (!graderRev || !grader) return fail("unsupported", "grading does not use a builtin-pi-judge grader");
      return succeed({ kind: "active" as const, grading });
    });
    if (!initial.ok) return initial;
    if (initial.value.kind === "terminal") {
      return succeed({
        gradingId: initial.value.grading.id,
        status: "already-terminal",
        gradingStatus: initial.value.grading.status,
      });
    }

    const initGrading = initial.value.grading;
    if (!initGrading.evaluator) {
      return succeed({
        gradingId: initGrading.id,
        status: "not-started",
        gradingStatus: initGrading.status,
      });
    }
    if (initGrading.evaluator.kind !== "agent") {
      return fail("conflict", `grading evaluator is ${initGrading.evaluator.kind}, not a managed agent`);
    }

    let lock: PiJudgeLockHandle | null | undefined;
    if (this.deps.executor.tryAcquireLock) {
      lock = this.deps.executor.tryAcquireLock(input.gradingId);
      if (!lock) {
        return succeed({
          gradingId: initGrading.id,
          status: "active",
          gradingStatus: initGrading.status,
          detail: "grading is actively running",
        });
      }
    }

    try {
      const snapshot = await this.deps.ctx.units.run("read", async r => {
        const g = await r.gradings.get(input.gradingId);
        if (!g) return fail("not-found", "grading record does not exist");
        if (isGradingTerminal(g)) return succeed({ kind: "terminal" as const, grading: g });
        if (!g.evaluator) return succeed({ kind: "not-started" as const, grading: g });
        if (g.evaluator.kind !== "agent") return fail("conflict", `grading evaluator is ${g.evaluator.kind}, not a managed agent`);
        const exec = await r.executions.get(g.evaluator.executionId);
        return succeed({ kind: "reconcile" as const, grading: g, exec });
      });
      if (!snapshot.ok) return snapshot;
      if (snapshot.value.kind === "terminal") {
        return succeed({
          gradingId: snapshot.value.grading.id,
          status: "already-terminal",
          gradingStatus: snapshot.value.grading.status,
        });
      }
      if (snapshot.value.kind === "not-started") {
        return succeed({
          gradingId: snapshot.value.grading.id,
          status: "not-started",
          gradingStatus: snapshot.value.grading.status,
        });
      }

      let orphanCleaned: boolean | undefined;
      const sandboxId = snapshot.value.exec?.sandboxId;
      if (sandboxId && this.deps.executor.cleanupOrphan) {
        const ledgerId = await this.deps.ledgerId();
        const cleanedJudge = await this.deps.executor.cleanupOrphan({
          ledgerId,
          sandboxId,
        });
        if (snapshot.value.grading.binding?.checksDigest) {
          const cleanedChecks = await this.deps.executor.cleanupOrphan({
            ledgerId,
            sandboxId: `${sandboxId}-checks`,
          });
          orphanCleaned = cleanedJudge || cleanedChecks;
        } else {
          orphanCleaned = cleanedJudge;
        }
      }

      return await this.deps.ctx.units.run("write", async r => {
        const g = await r.gradings.get(input.gradingId, { lock: true });
        if (!g) return fail("not-found", "grading record does not exist");
        if (isGradingTerminal(g)) {
          return succeed({
            gradingId: g.id,
            status: "already-terminal" as const,
            gradingStatus: g.status,
          });
        }
        if (!g.evaluator) {
          return succeed({
            gradingId: g.id,
            status: "not-started" as const,
            gradingStatus: g.status,
          });
        }
        if (g.evaluator.kind !== "agent") {
          return fail("conflict", `grading evaluator is ${g.evaluator.kind}, not a managed agent`);
        }

        const at = this.deps.ctx.now();
        const exec = await r.executions.get(g.evaluator.executionId, { lock: true });
        if (exec && !isExecutionTerminal(exec)) {
          const execSteps: AgentExecution[] = [];
          let curExec = exec;
          const stepExec = (res: Result<Decision<AgentExecution, unknown, unknown>>) => {
            if (!res.ok) throw new Error(res.error.message);
            if (res.value.state !== curExec) { curExec = res.value.state; execSteps.push(curExec); }
          };
          if (g.cancelIntent) {
            stepExec(requestExecutionCancel(curExec, { at }));
            if (!isExecutionTerminal(curExec) && curExec.stop !== "idle") {
              stepExec(confirmExecutionStopped(curExec, { at }));
            }
          } else {
            if (curExec.runner || curExec.stop === "active" || curExec.stop === "requested") {
              stepExec(executionHostLost(curExec, { at }));
            }
            if (!isExecutionTerminal(curExec) && curExec.stop !== "idle" && curExec.stop !== "verified") {
              stepExec(confirmExecutionStopped(curExec, { at }));
            }
            if (!isExecutionTerminal(curExec)) {
              stepExec(failExecutionInfrastructure(curExec, { detail: "pi judge host process exited before completing", at }));
            }
          }
          let ver = exec.version;
          for (const s of execSteps) { await r.executions.save(s, ver); ver = s.version; }
        }

        const stopped = evaluatorStopped(g, { at });
        if (!stopped.ok) return fromRejection(stopped.error);
        let finalGrading = stopped.value.state;
        if (!isGradingTerminal(finalGrading)) {
          const faulted = faultGrader(finalGrading, { detail: "pi judge host process exited before completing", at });
          if (!faulted.ok) return fromRejection(faulted.error);
          finalGrading = faulted.value.state;
        }

        if (stopped.value.state !== g) {
          await r.gradings.save(stopped.value.state, g.version);
        }
        if (finalGrading !== stopped.value.state) {
          await r.gradings.save(finalGrading, stopped.value.state.version);
        }

        const [planIntent] = await r.intents.listForSubject("run-agent-grader", "grading_record", g.id);
        if (planIntent && planIntent.state !== "completed") {
          await r.intents.save({
            ...planIntent,
            state: "completed",
            result: { status: finalGrading.status, reconciled: true },
            updatedAt: at,
            version: planIntent.version + 1,
          }, planIntent.version);
        }

        return succeed({
          gradingId: finalGrading.id,
          status: "reconciled" as const,
          gradingStatus: finalGrading.status,
          ...(orphanCleaned !== undefined ? { orphanCleaned } : {}),
          detail:
            finalGrading.status === "cancelled"
              ? "reconciled cancelled pi judge execution after host exit"
              : "pi judge host process exited before completing",
        });
      });
    } finally {
      lock?.release();
    }
  }
}
