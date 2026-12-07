// Read-only cross-batch comparison query service (ADR 0006 §5.2):
// - Pre-checks comparability (suiteRevisionId, graderRevisionIds, repeatCount, isolation)
// - Aggregates quality distributions (counts + percentages / numeric mean) alongside
//   honest wall-clock duration (mean/P50/P95) and token usage (mean/median + explicit coverage denominator)
// - Produces per-case diff drill-down relative to batches[0] with evidence/rationale references
import {
  adoptGrading,
  digestOf,
  materialsFingerprint,
  type Grade,
  type GradingRecord,
  type RevisionRef,
  type Scale,
  type UsageCoverage,
} from "../domain/index.js";
import { selectCaseTarget } from "./artifacts.js";
import { readExperiment } from "./experiment-plans.js";
import { ExperimentResults } from "./experiment-results.js";
import { workerTraceMaterials } from "./grading.js";
import { fail, succeed, type Outcome } from "./outcome.js";
import type { RequestContext } from "./requests.js";

export type ComparabilityStatus = "comparable" | "warning" | "incomparable";

export interface ComparabilityIssue {
  readonly severity: "error" | "warning";
  readonly field: "suiteRevisionId" | "graderRevisionIds" | "repeatCount" | "isolation";
  readonly detail: string;
}

export interface ComparabilityReport {
  readonly status: ComparabilityStatus;
  readonly issues: readonly ComparabilityIssue[];
}

export interface DurationSummary {
  readonly reported: number;
  readonly totalRuns: number;
  readonly mean: number | null;
  readonly p50: number | null;
  readonly p95: number | null;
}

export interface TokenSummary {
  readonly reported: number;
  readonly complete: number;
  readonly partial: number;
  readonly unavailable: number;
  readonly totalRuns: number;
  readonly coverageLabel: string;
  readonly meanTotalTokens: number | null;
  readonly medianTotalTokens: number | null;
  readonly meanInputTokens: number | null;
  readonly meanOutputTokens: number | null;
  readonly meanCostUsd: number | null;
}

export interface BatchDimensionSummary {
  readonly requirement: string;
  readonly grader: RevisionRef;
  readonly scale: Scale;
  readonly planned: number;
  readonly adopted: number;
  readonly valid: number;
  readonly indeterminate: number;
  readonly missing: number;
  readonly errors: number;
  readonly executionErrors: number;
  readonly ungraded: number;
  readonly numericMean: number | null;
  readonly categories: Record<string, number>;
  /** Percentage (0..100, 2 decimals) of each category over `valid` grades. */
  readonly categoryRates: Record<string, number>;
}

export interface ComparedBatchSummary {
  readonly batchId: string;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly suite: RevisionRef;
  readonly agent: RevisionRef;
  readonly repeatCount: number;
  readonly isolationTags: readonly string[];
  readonly workerIsolationTags: readonly string[];
  readonly counts: {
    readonly planned: number;
    readonly pending: number;
    readonly active: number;
    readonly delivered: number;
    readonly executionErrors: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly fullyGraded: number;
  };
  readonly dimensions: readonly BatchDimensionSummary[];
  readonly durationMs: DurationSummary;
  readonly tokens: TokenSummary;
  readonly judgeDurationMs: DurationSummary;
  readonly judgeTokens: TokenSummary;
}

export type CaseDiffDelta = "baseline" | "improved" | "regressed" | "unchanged" | "mixed" | "error";

export interface CaseRepeatSnapshot {
  readonly repeatIndex: number;
  readonly runId: string | null;
  readonly deliveryId: string | null;
  readonly runStatus: string;
  readonly gradingId: string | null;
  readonly gradingStatus: string | null;
  readonly grade: Grade | null;
  readonly rationale?: string;
  readonly evidence?: readonly string[];
  readonly wallDurationMs: number | null;
  readonly totalTokens: number | null;
  readonly usageCoverage: UsageCoverage;
}

export interface CaseBatchEntry {
  readonly batchId: string;
  readonly deltaVsBaseline: CaseDiffDelta;
  readonly meanDurationMs: number | null;
  readonly meanTotalTokens: number | null;
  readonly repeats: readonly CaseRepeatSnapshot[];
}

export interface CaseDiffRow {
  readonly caseKey: string;
  readonly requirementKey: string;
  readonly scale: Scale;
  readonly batches: readonly CaseBatchEntry[];
}

export interface ExperimentComparisonReport {
  readonly comparedAt: string;
  readonly baselineBatchId: string;
  readonly comparability: ComparabilityReport;
  readonly batches: readonly ComparedBatchSummary[];
  readonly caseDiffs: readonly CaseDiffRow[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function mean(values: readonly number[]): number | null {
  if (!values.length) return null;
  return round2(values.reduce((acc, v) => acc + v, 0) / values.length);
}

function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round2(sorted[0]!);
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return round2(sorted[low]! * (1 - weight) + sorted[high]! * weight);
}

function summarizeDurations(values: readonly (number | null)[], totalRuns: number): DurationSummary {
  const present = values.filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0);
  return {
    reported: present.length,
    totalRuns,
    mean: mean(present),
    p50: percentile(present, 50),
    p95: percentile(present, 95),
  };
}

interface TokenSample {
  readonly coverage: UsageCoverage;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
}

function summarizeTokens(samples: readonly TokenSample[], totalRuns: number): TokenSummary {
  let complete = 0;
  let partial = 0;
  let unavailable = 0;
  const totals: number[] = [];
  const inputs: number[] = [];
  const outputs: number[] = [];
  const costs: number[] = [];

  for (const s of samples) {
    if (s.coverage === "complete") complete++;
    else if (s.coverage === "partial") partial++;
    else unavailable++;
    if (s.coverage !== "unavailable") {
      if (s.totalTokens !== undefined) totals.push(s.totalTokens);
      if (s.inputTokens !== undefined) inputs.push(s.inputTokens);
      if (s.outputTokens !== undefined) outputs.push(s.outputTokens);
      if (s.costUsd !== undefined) costs.push(s.costUsd);
    }
  }

  const reported = complete + partial;
  return {
    reported,
    complete,
    partial,
    unavailable,
    totalRuns,
    coverageLabel: `${reported}/${totalRuns} runs reported usage`,
    meanTotalTokens: mean(totals),
    medianTotalTokens: percentile(totals, 50),
    meanInputTokens: mean(inputs),
    meanOutputTokens: mean(outputs),
    meanCostUsd: costs.length ? Math.round((costs.reduce((a, b) => a + b, 0) / costs.length) * 1_000_000) / 1_000_000 : null,
  };
}

/** Higher quality score is better for comparison (category: earlier index = higher quality; numeric: value). */
function qualityScore(grade: Grade | null, scale: Scale): number | null {
  if (!grade || grade.form === "indeterminate") return null;
  if (grade.form === "numeric" && scale.form === "numeric") return grade.value;
  if (grade.form === "category" && scale.form === "category") {
    const idx = scale.categories.indexOf(grade.category);
    if (idx < 0) return null;
    // Earlier category (e.g. Pass = index 0) scores highest
    return scale.categories.length - 1 - idx;
  }
  if (grade.form === "criteria") {
    if (!grade.items.length) return null;
    const satisfied = grade.items.filter(i => i.final === "satisfied").length;
    return satisfied / grade.items.length;
  }
  return null;
}

function computeDelta(baseline: readonly CaseRepeatSnapshot[], candidate: readonly CaseRepeatSnapshot[], scale: Scale): CaseDiffDelta {
  const baseScores = baseline.map(r => qualityScore(r.grade, scale)).filter((v): v is number => v !== null);
  const candScores = candidate.map(r => qualityScore(r.grade, scale)).filter((v): v is number => v !== null);
  const baseHasErr = baseline.some(r => r.runStatus === "failed" || r.gradingStatus === "grader_fault");
  const candHasErr = candidate.some(r => r.runStatus === "failed" || r.gradingStatus === "grader_fault");

  if (!baseScores.length || !candScores.length) {
    if (baseHasErr || candHasErr) return "error";
    const baseInd = baseline.some(r => r.grade?.form === "indeterminate");
    const candInd = candidate.some(r => r.grade?.form === "indeterminate");
    return baseInd || candInd ? "mixed" : "error";
  }

  // When repeat counts match and > 1, detect opposing per-repeat movements as "mixed"
  if (baseline.length === candidate.length && baseline.length > 1) {
    let sawUp = false;
    let sawDown = false;
    for (let i = 0; i < baseline.length; i++) {
      const b = qualityScore(baseline[i]!.grade, scale);
      const c = qualityScore(candidate[i]!.grade, scale);
      if (b !== null && c !== null) {
        if (c > b) sawUp = true;
        else if (c < b) sawDown = true;
      }
    }
    if (sawUp && sawDown) return "mixed";
  }

  const baseMean = baseScores.reduce((a, b) => a + b, 0) / baseScores.length;
  const candMean = candScores.reduce((a, b) => a + b, 0) / candScores.length;
  if (Math.abs(candMean - baseMean) < 1e-9) return "unchanged";
  return candMean > baseMean ? "improved" : "regressed";
}

export class ExperimentComparison {
  private readonly results: ExperimentResults;

  constructor(private readonly ctx: RequestContext) {
    this.results = new ExperimentResults(ctx);
  }

  async compare(batchIds: readonly string[]): Promise<Outcome<ExperimentComparisonReport>> {
    if (!Array.isArray(batchIds) || batchIds.length < 2) {
      return fail("invalid", "provide at least two experiment batch IDs to compare");
    }
    if (new Set(batchIds).size !== batchIds.length) {
      return fail("invalid", "batch IDs to compare must be distinct");
    }

    type InspectedResult = Awaited<ReturnType<ExperimentResults["inspect"]>>;
    type InspectedBatch = Extract<InspectedResult extends Outcome<infer V> ? V : never, { batch: unknown }>;
    const inspected: InspectedBatch[] = [];
    for (const batchId of batchIds) {
      const res = await this.results.inspect(batchId);
      if (!res.ok) return res;
      if (!("batch" in res.value)) return fail("conflict", `unexpected inspection view for batch ${batchId}`);
      inspected.push(res.value);
    }

    // Read full execution metrics, plan metadata, and grading records per batch
    const detail = await this.ctx.units.run("read", async r => {
      const batchDetails = [];
      for (const view of inspected) {
        const batch = view.batch;
        const plan = await readExperiment(r, batch.experimentId);
        if (!plan) return fail("conflict", `frozen experiment plan missing for batch ${batch.id}`);
        const progress = new Map((await r.experiments.memberProgress(batch.id)).map(m => [m.key, m]));
        const caseByKey = new Map(plan.cases.map(c => [c.key, c]));

        const workerDurations: (number | null)[] = [];
        const workerTokenSamples: TokenSample[] = [];
        const judgeDurations: (number | null)[] = [];
        const judgeTokenSamples: TokenSample[] = [];
        const isolationSet = new Set<string>();
        const workerIsolationSet = new Set<string>();
        const graderSigSet = new Set<string>();

        for (const c of plan.cases) {
          for (const req of c.requirements) {
            graderSigSet.add(`${c.key}:${req.key}:${req.grader.revisionId}`);
          }
        }

        // Map `${caseKey}\0${requirementKey}` -> CaseRepeatSnapshot[]
        const caseRepeats = new Map<string, { caseKey: string; requirementKey: string; scale: Scale; repeats: CaseRepeatSnapshot[] }>();

        for (const member of batch.members) {
          const planCase = caseByKey.get(member.caseKey);
          if (!planCase) return fail("conflict", `case ${member.caseKey} missing from plan`);
          const runId = progress.get(member.key)?.runId ?? null;
          const run = runId ? await r.taskRuns.get(runId) : undefined;
          const sandbox = run?.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
          if (sandbox?.runtime) {
            const workerIso =
              sandbox.runtime.isolation ??
              (sandbox.runtime.backend === "microsandbox"
                ? "microvm"
                : sandbox.runtime.backend === "host"
                  ? "host"
                  : "shared-kernel");
            workerIsolationSet.add(workerIso);
            isolationSet.add(`worker:${workerIso}`);
          }
          const execs = run ? await r.executions.listByOwner({ type: "task_run", id: run.id }) : [];
          const latestExec = execs[execs.length - 1];

          let wallDurationMs: number | null = latestExec?.metrics?.wallDurationMs ?? null;
          if (wallDurationMs === null && run?.terminalAt) {
            const diff = Date.parse(run.terminalAt) - Date.parse(run.createdAt);
            if (Number.isFinite(diff) && diff >= 0) wallDurationMs = diff;
          }
          workerDurations.push(wallDurationMs);

          const usageCoverage: UsageCoverage = latestExec?.metrics?.usageCoverage ?? "unavailable";
          workerTokenSamples.push({
            coverage: usageCoverage,
            ...(latestExec?.metrics?.inputTokens !== undefined ? { inputTokens: latestExec.metrics.inputTokens } : {}),
            ...(latestExec?.metrics?.outputTokens !== undefined ? { outputTokens: latestExec.metrics.outputTokens } : {}),
            ...(latestExec?.metrics?.totalTokens !== undefined ? { totalTokens: latestExec.metrics.totalTokens } : {}),
            ...(latestExec?.metrics?.costUsd !== undefined ? { costUsd: latestExec.metrics.costUsd } : {}),
          });

          const history = await r.gradings.listForMember(batch.id, member.caseKey, member.repeatIndex);
          const selection = await selectCaseTarget(r, run, planCase.artifactSlot ?? planCase.source?.artifactSlot, this.ctx.hash);
          const target = selection.item;
          const identity = target && digestOf({ ...target }, this.ctx.hash);
          const targets = target && identity?.ok ? [`${target.type}:${target.id}:${identity.value}`] : [];

          for (const required of planCase.requirements) {
            const traceMats = required.includeTrace && required.includeTrace !== "none" && run
              ? await workerTraceMaterials(r, run, required.includeTrace)
              : [];
            const effectiveMaterials = traceMats.length ? [...required.materials, ...traceMats] : required.materials;
            const matDigest = digestOf(effectiveMaterials, this.ctx.hash);
            if (!matDigest.ok) return fail("conflict", "invalid frozen materials");
            const slot = {
              experimentRunId: batch.id,
              caseKey: member.caseKey,
              repeatIndex: member.repeatIndex,
              requirementKey: required.key,
              graderRevisionId: required.grader.revisionId,
              targets,
              materialsDigest: matDigest.value,
            };
            const adoption = adoptGrading(history, slot, materialsFingerprint(effectiveMaterials));
            const adopted: GradingRecord | undefined = history.find(g => g.id === adoption.adopted);
            const latestFaultRecord: GradingRecord | undefined = history.find(g => g.id === adoption.latestFault?.id);
            const chosen = adopted ?? latestFaultRecord;

            if (chosen?.judgeMetadata) {
              const jm = chosen.judgeMetadata;
              isolationSet.add(jm.containerIsolation ? `${jm.judgeIsolation}:${jm.containerIsolation}` : jm.judgeIsolation);
              if (jm.metrics) {
                judgeDurations.push(jm.metrics.wallDurationMs ?? null);
                judgeTokenSamples.push({
                  coverage: jm.metrics.usageCoverage,
                  ...(jm.metrics.inputTokens !== undefined ? { inputTokens: jm.metrics.inputTokens } : {}),
                  ...(jm.metrics.outputTokens !== undefined ? { outputTokens: jm.metrics.outputTokens } : {}),
                  ...(jm.metrics.totalTokens !== undefined ? { totalTokens: jm.metrics.totalTokens } : {}),
                  ...(jm.metrics.costUsd !== undefined ? { costUsd: jm.metrics.costUsd } : {}),
                });
              }
            }

            const mapKey = `${member.caseKey}\0${required.key}`;
            const bucket = caseRepeats.get(mapKey) ?? {
              caseKey: member.caseKey,
              requirementKey: required.key,
              scale: required.scale,
              repeats: [],
            };
            bucket.repeats.push({
              repeatIndex: member.repeatIndex,
              runId,
              deliveryId: target?.id ?? null,
              runStatus: run?.status ?? "not-started",
              gradingId: chosen?.id ?? null,
              gradingStatus: chosen?.status ?? null,
              grade: adopted?.grade ?? null,
              ...(chosen?.judgeMetadata?.rationale ? { rationale: chosen.judgeMetadata.rationale } : {}),
              ...(chosen?.judgeMetadata?.evidence ? { evidence: chosen.judgeMetadata.evidence } : {}),
              wallDurationMs,
              totalTokens: usageCoverage !== "unavailable" ? (latestExec?.metrics?.totalTokens ?? null) : null,
              usageCoverage,
            });
            caseRepeats.set(mapKey, bucket);
          }
        }

        const dimensions: BatchDimensionSummary[] = view.dimensions.map(d => {
          const categoryRates: Record<string, number> = {};
          if (d.scale.form === "category") {
            for (const cat of d.scale.categories) {
              const count = d.categories[cat] ?? 0;
              categoryRates[cat] = d.valid > 0 ? round2((count / d.valid) * 100) : 0;
            }
          }
          return { ...d, categoryRates };
        });

        batchDetails.push({
          summary: {
            batchId: batch.id,
            experimentId: plan.id,
            experimentName: plan.name,
            suite: plan.suite,
            agent: plan.agent,
            repeatCount: batch.repeatCount,
            isolationTags: [...isolationSet].sort(),
            workerIsolationTags: [...workerIsolationSet].sort(),
            counts: view.counts,
            dimensions,
            durationMs: summarizeDurations(workerDurations, batch.members.length),
            tokens: summarizeTokens(workerTokenSamples, batch.members.length),
            judgeDurationMs: summarizeDurations(judgeDurations, judgeDurations.length),
            judgeTokens: summarizeTokens(judgeTokenSamples, judgeTokenSamples.length),
          } satisfies ComparedBatchSummary,
          graderSig: [...graderSigSet].sort().join("|"),
          caseOrder: plan.cases.flatMap(c => c.requirements.map(req => `${c.key}\0${req.key}`)),
          caseRepeats,
        });
      }
      return succeed(batchDetails);
    });

    if (!detail.ok) return detail;
    const batches = detail.value;
    const baseline = batches[0]!;

    // Comparability pre-check
    const issues: ComparabilityIssue[] = [];
    for (let i = 1; i < batches.length; i++) {
      const other = batches[i]!;
      if (other.summary.suite.revisionId !== baseline.summary.suite.revisionId) {
        issues.push({
          severity: "error",
          field: "suiteRevisionId",
          detail: `batch ${other.summary.batchId} uses suite revision ${other.summary.suite.revisionId}, baseline ${baseline.summary.batchId} uses ${baseline.summary.suite.revisionId}`,
        });
      }
      if (other.graderSig !== baseline.graderSig) {
        issues.push({
          severity: "error",
          field: "graderRevisionIds",
          detail: `batch ${other.summary.batchId} uses different grader revisions than baseline ${baseline.summary.batchId}`,
        });
      }
      if (other.summary.repeatCount !== baseline.summary.repeatCount) {
        issues.push({
          severity: "warning",
          field: "repeatCount",
          detail: `batch ${other.summary.batchId} has repeatCount=${other.summary.repeatCount}, baseline ${baseline.summary.batchId} has repeatCount=${baseline.summary.repeatCount}`,
        });
      }
      const baseIso = baseline.summary.isolationTags.join(",");
      const otherIso = other.summary.isolationTags.join(",");
      if (baseIso !== otherIso) {
        issues.push({
          severity: "warning",
          field: "isolation",
          detail: `batch ${other.summary.batchId} observed isolation [${otherIso || "unspecified"}] vs baseline [${baseIso || "unspecified"}]`,
        });
      }
    }

    const comparability: ComparabilityReport = {
      status: issues.some(i => i.severity === "error")
        ? "incomparable"
        : issues.some(i => i.severity === "warning")
          ? "warning"
          : "comparable",
      issues,
    };

    // Per-case diff drill-down (preserving baseline ordering, appending any extra cases from non-comparable batches)
    const orderedKeys: string[] = [];
    const seenKeys = new Set<string>();
    for (const b of batches) {
      for (const k of b.caseOrder) {
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          orderedKeys.push(k);
        }
      }
    }

    const caseDiffs: CaseDiffRow[] = orderedKeys.map(key => {
      const firstPresent = batches.map(b => b.caseRepeats.get(key)).find(Boolean)!;
      const baseEntry = baseline.caseRepeats.get(key);
      const batchEntries: CaseBatchEntry[] = batches.map((b, idx) => {
        const entry = b.caseRepeats.get(key);
        const repeats = entry?.repeats ?? [];
        const durations = repeats.map(r => r.wallDurationMs).filter((v): v is number => v !== null);
        const tokens = repeats.map(r => r.totalTokens).filter((v): v is number => v !== null);
        const delta: CaseDiffDelta =
          idx === 0
            ? "baseline"
            : baseEntry && entry
              ? computeDelta(baseEntry.repeats, entry.repeats, firstPresent.scale)
              : "error";
        return {
          batchId: b.summary.batchId,
          deltaVsBaseline: delta,
          meanDurationMs: mean(durations),
          meanTotalTokens: mean(tokens),
          repeats,
        };
      });
      return {
        caseKey: firstPresent.caseKey,
        requirementKey: firstPresent.requirementKey,
        scale: firstPresent.scale,
        batches: batchEntries,
      };
    });

    return succeed({
      comparedAt: this.ctx.now(),
      baselineBatchId: baseline.summary.batchId,
      comparability,
      batches: batches.map(b => b.summary),
      caseDiffs,
    });
  }
}
