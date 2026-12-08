// Built-in two-tier Pi Agent Judge orchestration (ADR 0006 §4.2):
// - Tier 1 (container-readonly): coding tasks, file-backed working tasks, or forced container mode.
//   Mounts delivery + hidden materials read-only and restricts Pi to `--tools read,grep,find,ls`.
// - Tier 2 (text-no-tools): pure-text / final-message working tasks without workspace needs.
//   Runs Pi with `--no-tools` (zero fs/shell/MCP access) on frozen text inputs only.
// Both tiers validate structured JSON verdicts strictly, persist immutable JudgeMetadata + evidence,
// and never downgrade malformed output into a passing grade.
import {
  acceptExecution,
  beginExecution,
  claimRunner,
  confirmExecutionStopped,
  digestOf,
  evaluatorStopped,
  faultGrader,
  isGradingTerminal,
  isText,
  parseOciEnvironmentContent,
  parseTaskContent,
  prepareExecution,
  providerEnded,
  recordExecutionMetrics,
  recordReceipt,
  refOf,
  registerAgentEvaluator,
  sameRef,
  submitGrade,
  validateGrade,
  type AgentExecution,
  type Decision,
  type Grade,
  type GradingRecord,
  type JudgeIsolation,
  type JudgeMetadata,
  type OciEnvironmentContent,
  type OutputCaptureMode,
  type Result,
  type RuntimePolicy,
  type Scale,
  type TaskKind,
} from "../domain/index.js";
import type { BlobSource, PiJudgeCandidateDelivery, PiJudgeExecutionResult, PiJudgeFileEntry, PiJudgePort } from "../ports/index.js";
import { readBlobBytes, verifiedArtifact } from "./artifacts.js";
import { casesOf, type Material } from "./evaluation-suites.js";
import { gateEvidence } from "./grading.js";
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

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesBlobSource(bytes: Uint8Array, digest: string): BlobSource {
  return {
    digest,
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

/** Decide the effective two-tier isolation level for a built-in Pi Judge grading. */
export function resolveJudgeIsolation(input: {
  readonly requested: BuiltinPiJudgeGrader["isolation"];
  readonly taskKind: TaskKind;
  readonly capture?: OutputCaptureMode;
  readonly hasNonTextMaterials?: boolean;
}): JudgeIsolation {
  if (input.requested === "container-readonly") return "container-readonly";
  if (input.requested === "text-no-tools") return "text-no-tools";
  // auto: coding tasks or multi-file / non-final-message working tasks go into read-only container
  if (input.taskKind === "coding") return "container-readonly";
  if (input.capture !== "final-message") return "container-readonly";
  if (input.hasNonTextMaterials) return "container-readonly";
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

export interface PiJudgeServiceDeps {
  readonly ctx: RequestContext;
  readonly executor: PiJudgePort;
  readonly ledgerId: () => Promise<string>;
}

export interface PiJudgeRunResult {
  readonly gradingId: string;
  readonly status: GradingRecord["status"];
  readonly isolation: JudgeIsolation;
  readonly grade?: Grade;
  readonly fault?: string;
  readonly judgeMetadata: JudgeMetadata;
}

export class PiJudgeService {
  constructor(private readonly deps: PiJudgeServiceDeps) {}

  async run(input: {
    readonly gradingId: string;
    readonly runtimePolicy?: RuntimePolicy;
    readonly timeoutMs?: number;
  }): Promise<Outcome<PiJudgeRunResult>> {
    // Phase 1: Load frozen grading, grader, task, delivery files, and suite materials (read-only transaction)
    const loaded = await this.deps.ctx.units.run("read", async r => {
      const grading = await r.gradings.get(input.gradingId);
      if (!grading) return fail("not-found", "grading record does not exist");
      if (isGradingTerminal(grading)) return fail("conflict", `grading is already ${grading.status}`);
      if (grading.cancelIntent) return fail("conflict", "grading cancellation was requested");

      const graderRev = await r.definitions.getRevision(grading.graderRevision.definitionId, grading.graderRevision.revisionId);
      const grader = graderRev && builtinPiJudgeGrader(graderRev.content);
      if (!graderRev || !grader) return fail("unsupported", "grading does not use a builtin-pi-judge grader");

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

      // Load delivery files from SavedArtifact (working tasks) or frozen candidate descriptor (coding tasks)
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
        if (!plan.commit || !plan.repository) {
          return fail("conflict", "frozen coding candidate delivery is missing commit or repository path");
        }
        deliveryCandidate = {
          repositoryPath: plan.repository,
          commit: plan.commit,
          receipt: plan.receipt,
        };
      }

      // Resolve OCI environment if configured on grader (never silently fall back on missing/non-OCI env)
      let ociEnv: OciEnvironmentContent = DEFAULT_JUDGE_OCI;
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
      }

      const taskContext = typeof (taskRev.content as { context?: unknown }).context === "string"
        ? (taskRev.content as { context: string }).context
        : undefined;

      // Optionally load worker trace blobs when binding or grader opts into includeTrace ("events" | "raw")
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
        grading,
        grader,
        graderRef: refOf(graderRev),
        task: parsedTask.value,
        taskContext,
        deliveryFiles,
        ...(deliveryCandidate ? { deliveryCandidate } : {}),
        answerText,
        materials: binding.materials,
        ociEnv,
        includeTrace,
        ...(workerTraceEvents ? { workerTraceEvents } : {}),
        ...(workerTraceRaw ? { workerTraceRaw } : {}),
      });
    });

    if (!loaded.ok) return loaded;
    const { grader, task, taskContext, deliveryFiles, deliveryCandidate, answerText, materials, ociEnv, includeTrace, workerTraceEvents, workerTraceRaw } = loaded.value;
    const capture = task.outputs?.length === 1 ? task.outputs[0]!.capture : undefined;
    const hasNonTextMaterials = materials.some((m: Material) => m.role === "hidden-test" || m.executable === true);
    const isolation = resolveJudgeIsolation({
      requested: grader.isolation,
      taskKind: task.kind,
      ...(capture ? { capture } : {}),
      hasNonTextMaterials,
    });

    // Phase 2: Register evaluator AgentExecution (role = "evaluator", permanently non-intervenable)
    const executionId = this.deps.ctx.newId();
    const registered = await this.deps.ctx.units.run("write", async r => {
      const g = await r.gradings.get(input.gradingId, { lock: true });
      if (!g || isGradingTerminal(g) || g.cancelIntent) return fail("conflict", "grading is no longer active");
      if (g.evaluator) return fail("conflict", "an evaluator is already registered on this grading");
      const at = this.deps.ctx.now();
      const created = acceptExecution({
        id: executionId,
        role: "evaluator",
        owner: { type: "grading_record", id: g.id },
        agentRevision: { ...loaded.value.graderRef, kind: "agent" },
        capabilities: { resume: false, verifiableStop: true, events: "partial" },
        at,
      });
      if (!created.ok) return fromRejection(created.error);
      const prepared = prepareExecution(created.value.state, { sandboxId: `pi-judge-${executionId}`, at });
      if (!prepared.ok) return fromRejection(prepared.error);
      const claimed = claimRunner(prepared.value.state, { runnerId: `pi-judge-${executionId}`, at });
      if (!claimed.ok) return fromRejection(claimed.error);
      const started = beginExecution(claimed.value.state, { runnerId: `pi-judge-${executionId}`, sessionRef: `pi-judge-${isolation}-${executionId}`, at });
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
    const referenceMaterialsText = isolation === "text-no-tools"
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

    let execResult: PiJudgeExecutionResult | undefined;
    let infraError: string | undefined;
    try {
      if (isolation === "text-no-tools") {
        execResult = await this.deps.executor.runTextNoTools({
          gradingId: input.gradingId,
          prompt,
          ...(grader.provider ? { provider: grader.provider } : {}),
          ...(grader.model ? { model: grader.model } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
      } else {
        execResult = await this.deps.executor.runContainerReadonly({
          gradingId: input.gradingId,
          ledgerId: await this.deps.ledgerId(),
          prompt,
          ...(grader.provider ? { provider: grader.provider } : {}),
          ...(grader.model ? { model: grader.model } : {}),
          ...(grader.piSource ? { piSource: grader.piSource } : {}),
          environment: ociEnv,
          ...(input.runtimePolicy ? { runtimePolicy: input.runtimePolicy } : {}),
          deliveryFiles,
          ...(deliveryCandidate ? { deliveryCandidate } : {}),
          graderMaterials: graderMaterialFiles,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
      }
    } catch (err) {
      infraError = err instanceof Error ? err.message : String(err);
    }

    // Phase 4: Validate verdict & commit immutable evidence, JudgeMetadata, and grade/fault
    const rubricDigestRes = digestOf(grader.rubric, this.deps.ctx.hash);
    if (!rubricDigestRes.ok) return fromRejection(rubricDigestRes.error);
    const rubricDigest = rubricDigestRes.value;

    const parsedVerdict = !infraError && execResult && execResult.exitCode === 0 && !execResult.providerFailed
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
      let traceDigest: string | undefined;
      if (execResult) {
        const rawDigest = "sha256:" + this.deps.ctx.hash(decoder.decode(execResult.rawStdout));
        const evDigest = "sha256:" + this.deps.ctx.hash(decoder.decode(execResult.normalizedEventsJsonl));
        const outBytes = encoder.encode(execResult.finalMessage);
        const outDigest = "sha256:" + this.deps.ctx.hash(execResult.finalMessage);
        const errDigest = "sha256:" + this.deps.ctx.hash(decoder.decode(execResult.rawStderr));
        const rawRef = await r.blobs.put(bytesBlobSource(execResult.rawStdout, rawDigest));
        const evRef = await r.blobs.put(bytesBlobSource(execResult.normalizedEventsJsonl, evDigest));
        const outRef = await r.blobs.put(bytesBlobSource(outBytes, outDigest));
        const errRef = await r.blobs.put(bytesBlobSource(execResult.rawStderr, errDigest));
        traceDigest = rawRef.digest;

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
      const succeeded = !infraError && !toolViolation && execResult?.exitCode === 0 && !execResult.providerFailed;
      stepExec(providerEnded(curExec, { at, outcome: succeeded ? "succeeded" : "failed" }));
      if (traceDigest) stepExec(recordReceipt(curExec, { kind: "trajectory", ref: `sql-evidence:${traceDigest}`, at }));
      if (execResult?.metrics) stepExec(recordExecutionMetrics(curExec, { metrics: execResult.metrics, at }));
      stepExec(confirmExecutionStopped(curExec, { at }));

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
}
