import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  beginExecution,
  claimRunner,
  confirmExecutionStopped,
  prepareExecution,
  providerEnded,
  recordExecutionMetrics,
  registerManagedWorker,
  start,
  submitManifest,
  workerStopped,
  type CodeArchivePort,
  type ExecutionMetrics,
} from "../src/work/domain/index.js";
import type { PiJudgePort } from "../src/work/ports/index.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { commandLineProviders } from "../src/work/adapters/providers/command-line.js";
import { AgentDefinitions } from "../src/work/application/agent-definitions.js";
import { ArchiveRepairs } from "../src/work/application/archive-repairs.js";
import { Artifacts } from "../src/work/application/artifacts.js";
import { EnvironmentDefinitions } from "../src/work/application/environment-definitions.js";
import { EvaluationSuites } from "../src/work/application/evaluation-suites.js";
import { ExperimentComparison } from "../src/work/application/experiment-comparison.js";
import { ExperimentGrading } from "../src/work/application/experiment-grading.js";
import { ExperimentMembers } from "../src/work/application/experiment-members.js";
import { ExperimentPlans } from "../src/work/application/experiment-plans.js";
import { PiJudgeService } from "../src/work/application/pi-judge.js";
import { composeWork } from "../src/work/composition.js";
import { executeWorkCommand } from "../src/work/entry/work-cli.js";
import { openLedger } from "./backends.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function utf8Source(text: string) {
  const bytes = Buffer.from(text, "utf8");
  return {
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

async function createBenchHarness() {
  const dir = mkdtempSync(join(tmpdir(), "grounds-m2d-"));
  const { store, close } = await openLedger("sqlite");
  const units = new SqlWorkUnitOfWork(store);
  let seq = 0;
  let clockMs = Date.parse("2026-12-07T03:00:00.000Z");
  const now = () => { clockMs += 1000; return new Date(clockMs).toISOString(); };
  const newId = () => `cmp-${++seq}`;
  const ctx = { units, hash, now, newId };

  const throwingArchive = {} as unknown as CodeArchivePort;
  const repairs = new ArchiveRepairs({ units, clock: { now }, ids: { next: newId }, hash, archive: throwingArchive });
  const suites = new EvaluationSuites({
    ...ctx,
    archive: throwingArchive,
    repairs,
    capture: bytes => ({ digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), base64: Buffer.from(bytes).toString("base64") }),
  });
  const agents = new AgentDefinitions(ctx, commandLineProviders, throwingArchive);
  const environments = new EnvironmentDefinitions(ctx, () => { throw new Error("unused"); }, async () => { throw new Error("unused"); });
  const oci = await environments.publishOci({
    requestId: "req-env-m2d",
    name: "qa-worker-oci",
    image: "node:22-alpine",
    network: { mode: "default" },
    expectedSeq: 0,
  });
  assert.equal(oci.ok, true);
  if (!oci.ok) throw new Error(oci.error.message);
  const envId = oci.value.environmentId;
  const artifacts = new Artifacts(ctx);
  const experiments = new ExperimentPlans({ ...ctx, repairs, source: throwingArchive });
  const grading = new ExperimentGrading(ctx, throwingArchive, repairs);
  const members = new ExperimentMembers(ctx, agents, grading);
  const comparison = new ExperimentComparison(ctx);

  const judgeMap = new Map<string, { category: string; rationale: string; tokens: number; isolation?: "text-no-tools" | "container-readonly" }>();
  const executor: PiJudgePort = {
    async runTextNoTools(req) {
      const parsed = JSON.parse(req.prompt) as { frozenAnswer: string };
      const spec = judgeMap.get(parsed.frozenAnswer) ?? { category: "Fail", rationale: "Unexpected answer", tokens: 100 };
      const msg = JSON.stringify({ grade: { form: "category", category: spec.category }, rationale: spec.rationale, evidence: [parsed.frozenAnswer] });
      return {
        isolation: "text-no-tools",
        exitCode: 0,
        providerFailed: false,
        finalMessage: msg,
        rawStdout: Buffer.from(msg, "utf8"),
        rawStderr: Buffer.alloc(0),
        normalizedEventsJsonl: Buffer.from(msg + "\n", "utf8"),
        metrics: { wallDurationMs: 250, usageCoverage: "complete", reportedTurns: 1, inputTokens: spec.tokens - 20, outputTokens: 20, totalTokens: spec.tokens },
        observedModel: "judge-mini",
        observedToolCalls: 0,
      };
    },
    async runContainerReadonly(req) {
      const ans = Buffer.from(req.deliveryFiles[0]!.bytes).toString("utf8");
      const spec = judgeMap.get(ans) ?? { category: "Pass", rationale: "Verified in container", tokens: 150 };
      const msg = JSON.stringify({ grade: { form: "category", category: spec.category }, rationale: spec.rationale, evidence: [ans] });
      return {
        isolation: "container-readonly",
        containerIsolation: "microvm",
        runtimeBackend: "microsandbox",
        exitCode: 0,
        providerFailed: false,
        finalMessage: msg,
        rawStdout: Buffer.from(msg, "utf8"),
        rawStderr: Buffer.alloc(0),
        normalizedEventsJsonl: Buffer.from(msg + "\n", "utf8"),
        metrics: { wallDurationMs: 600, usageCoverage: "complete", reportedTurns: 1, totalTokens: spec.tokens },
        observedModel: "judge-mini",
        observedToolCalls: 0,
      };
    },
  };
  const piJudge = new PiJudgeService({ ctx, executor, ledgerId: async () => "ledger-m2d" });

  async function runBatch(opts: {
    expName: string;
    suiteId: string;
    suiteSeq: number;
    agentId: string;
    agentRevId: string;
    repeatCount: number;
    answers: Record<string, { answer: string; metrics: ExecutionMetrics; grade: string; rationale: string; judgeTokens?: number }>;
  }) {
    const def = await experiments.define({
      requestId: `def-${opts.expName}-${++seq}`,
      name: opts.expName,
      suiteId: opts.suiteId,
      seq: opts.suiteSeq,
      agentId: opts.agentId,
      agentRevisionId: opts.agentRevId,
      repositoryPath: dir,
    });
    assert.equal(def.ok, true, def.ok ? "" : def.error.message);
    if (!def.ok) throw new Error(def.error.message);

    const launch = await experiments.launch({
      requestId: `launch-${opts.expName}-${++seq}`,
      experimentId: def.value.experimentId,
      repeatCount: opts.repeatCount,
      taskConcurrency: 4,
    });
    assert.equal(launch.ok, true, launch.ok ? "" : launch.error.message);
    if (!launch.ok) throw new Error(launch.error.message);
    const batchId = launch.value.batchId;

    // Admit and deliver every member with its metrics + run PiJudgeService
    for (;;) {
      const next = await members.next(batchId);
      assert.equal(next.ok, true);
      if (!next.ok) throw new Error(next.error.message);
      if (next.value.state !== "started") break;

      const { key, runId, executionId } = next.value;
      const caseKey = key.replace(/#\d+$/, "");
      const spec = opts.answers[caseKey]!;
      const uniqueAnswer = `[${opts.expName}:${key}] ${spec.answer}`;
      judgeMap.set(uniqueAnswer, { category: spec.grade, rationale: spec.rationale, tokens: spec.judgeTokens ?? 120 });

      // Record execution metrics & deliver answer.md artifact
      await units.run("write", async r => {
        const run = await r.taskRuns.get(runId, { lock: true });
        const exec = await r.executions.get(executionId, { lock: true });
        assert.ok(run && exec);
        const at = now();
        const s1 = start(run, { at });
        assert.equal(s1.ok, true);
        if (!s1.ok) throw new Error(s1.error.message);
        const s2 = registerManagedWorker(s1.value.state, { executionId, at });
        assert.equal(s2.ok, true, s2.ok ? "" : s2.error.message);
        if (!s2.ok) throw new Error(s2.error.message);
        const e1 = prepareExecution(exec, { sandboxId: `sb-${runId}`, at });
        assert.equal(e1.ok, true);
        if (!e1.ok) throw new Error(e1.error.message);
        const e2 = claimRunner(e1.value.state, { runnerId: `runner-${runId}`, at });
        assert.equal(e2.ok, true);
        if (!e2.ok) throw new Error(e2.error.message);
        const e3 = beginExecution(e2.value.state, { runnerId: `runner-${runId}`, sessionRef: `sess-${runId}`, at });
        assert.equal(e3.ok, true);
        if (!e3.ok) throw new Error(e3.error.message);
        const e4 = providerEnded(e3.value.state, { outcome: "succeeded", at });
        assert.equal(e4.ok, true);
        if (!e4.ok) throw new Error(e4.error.message);
        const e5 = recordExecutionMetrics(e4.value.state, { metrics: spec.metrics, at });
        assert.equal(e5.ok, true);
        if (!e5.ok) throw new Error(e5.error.message);
        const e6 = confirmExecutionStopped(e5.value.state, { at });
        assert.equal(e6.ok, true);
        if (!e6.ok) throw new Error(e6.error.message);

        await r.executions.save(e1.value.state, exec.version);
        await r.executions.save(e2.value.state, e1.value.state.version);
        await r.executions.save(e3.value.state, e2.value.state.version);
        await r.executions.save(e4.value.state, e3.value.state.version);
        await r.executions.save(e5.value.state, e4.value.state.version);
        await r.executions.save(e6.value.state, e5.value.state.version);

        // Save artifact directly via archiveFiles semantics
        const { archiveFiles } = await import("../src/work/application/artifacts.js");
        const artId = `art-${runId}`;
        const saved = await archiveFiles(r, ctx, { id: artId, runId, slot: "answer", executionId }, [{ path: "answer.md", source: utf8Source(uniqueAnswer) }]);
        const savedHash = hash(JSON.stringify(saved));
        await r.intents.register({
          id: artId,
          requestId: artId,
          requestHash: "sha256:" + savedHash,
          kind: "save-artifact",
          subject: { type: "task_run", id: runId },
          state: "completed",
          payload: { executionId, slot: "answer" },
          result: saved,
          createdAt: at,
          updatedAt: at,
          version: 1,
        });

        const wStop = workerStopped(s2.value.state, { outcome: "succeeded", at });
        assert.equal(wStop.ok, true, wStop.ok ? "" : wStop.error.message);
        if (!wStop.ok) throw new Error(wStop.error.message);
        const item = { type: "artifact" as const, id: artId, receipt: saved.receipt };
        const deliv = submitManifest(wStop.value.state, {
          operationId: `deliv-${runId}`,
          origin: "contract",
          check: "accepted",
          items: [item],
          digest: "sha256:" + hash(JSON.stringify([item])),
          trajectoryReceipt: "sql-evidence:sha256:" + hash(runId),
          at,
        });
        assert.equal(deliv.ok, true, deliv.ok ? "" : deliv.error.message);
        if (!deliv.ok) throw new Error(deliv.error.message);

        await r.taskRuns.save(s1.value.state, run.version);
        await r.taskRuns.save(s2.value.state, s1.value.state.version);
        await r.taskRuns.save(wStop.value.state, s2.value.state.version);
        await r.taskRuns.save(deliv.value.state, wStop.value.state.version);
      });

      const admitted = await members.measure(batchId, key, "accuracy", `grade-${batchId}-${key}`);
      assert.equal(admitted.ok, true, admitted.ok ? "" : admitted.error.message);
      if (!admitted.ok) throw new Error(admitted.error.message);
      const judged = await piJudge.run({ gradingId: admitted.value.gradingId });
      assert.equal(judged.ok, true, judged.ok ? "" : judged.error.message);
    }

    return batchId;
  }

  return {
    dir,
    store,
    envId,
    suites,
    agents,
    comparison,
    runBatch,
    cleanup: async () => {
      await close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("ExperimentComparison aggregates quality, P50/P95 duration, honest token denominators, and per-case diffs", async () => {
  const h = await createBenchHarness();
  try {
    const ref = (s: string) => {
      const b = Buffer.from(s, "utf8");
      return [{ role: "reference-answer" as const, path: "reference-answer.md", digest: "sha256:" + createHash("sha256").update(b).digest("hex"), base64: b.toString("base64") }];
    };
    const graderSpec = {
      type: "builtin-pi-judge" as const,
      isolation: "text-no-tools" as const,
      rubric: "Grade accuracy as Pass, Partial, or Fail.",
      scale: { form: "category", categories: ["Pass", "Partial", "Fail"] },
    };

    const suite = await h.suites.importSuite({
      requestId: "imp-cmp-1",
      format: "grounds.suite-import/v1",
      name: "kb-qa-bench",
      expectedSeq: 0,
      cases: [
        { key: "q1", kind: "working", title: "Q1", prompt: "P1", capture: "final-message", environmentDefinitionId: h.envId, bindings: [{ key: "accuracy", grader: graderSpec, materials: ref("R1") }] },
        { key: "q2", kind: "working", title: "Q2", prompt: "P2", capture: "final-message", environmentDefinitionId: h.envId, bindings: [{ key: "accuracy", grader: graderSpec, materials: ref("R2") }] },
        { key: "q3", kind: "working", title: "Q3", prompt: "P3", capture: "final-message", environmentDefinitionId: h.envId, bindings: [{ key: "accuracy", grader: graderSpec, materials: ref("R3") }] },
      ],
    });
    assert.equal(suite.ok, true);
    if (!suite.ok) throw new Error(suite.error.message);

    const agentA = await h.agents.publish({ requestId: "ag-a", name: "code-only", provider: "claude-code", expectedSeq: 0 });
    const agentB = await h.agents.publish({ requestId: "ag-b", name: "kb-plus-code", provider: "pi", expectedSeq: 0 });
    assert.equal(agentA.ok && agentB.ok, true);
    if (!agentA.ok || !agentB.ok) throw new Error("agent publish failed");

    // Batch A (baseline): 1 Pass, 1 Partial, 1 Fail; ONLY 2/3 runs report token usage (1000 & 2000; q3 unavailable!)
    const batchA = await h.runBatch({
      expName: "baseline-code-only",
      suiteId: suite.value.suiteId,
      suiteSeq: 1,
      agentId: agentA.value.agentId,
      agentRevId: agentA.value.revisionId,
      repeatCount: 1,
      answers: {
        q1: { answer: "A1", metrics: { wallDurationMs: 1200, usageCoverage: "complete", reportedTurns: 1, inputTokens: 800, outputTokens: 200, totalTokens: 1000 }, grade: "Partial", rationale: "Missing nuance" },
        q2: { answer: "A2", metrics: { wallDurationMs: 2400, usageCoverage: "complete", reportedTurns: 1, inputTokens: 1600, outputTokens: 400, totalTokens: 2000 }, grade: "Pass", rationale: "Exact" },
        q3: { answer: "A3", metrics: { wallDurationMs: 3600, usageCoverage: "unavailable", reportedTurns: 0 }, grade: "Fail", rationale: "Wrong" },
      },
    });

    // Batch B (candidate): 2 Pass, 1 Partial, 0 Fail; 3/3 runs report token usage (600, 900, 1200)
    const batchB = await h.runBatch({
      expName: "candidate-kb-plus-code",
      suiteId: suite.value.suiteId,
      suiteSeq: 1,
      agentId: agentB.value.agentId,
      agentRevId: agentB.value.revisionId,
      repeatCount: 1,
      answers: {
        q1: { answer: "B1", metrics: { wallDurationMs: 900, usageCoverage: "complete", reportedTurns: 1, inputTokens: 500, outputTokens: 100, totalTokens: 600 }, grade: "Pass", rationale: "Complete" },
        q2: { answer: "B2", metrics: { wallDurationMs: 1500, usageCoverage: "complete", reportedTurns: 1, inputTokens: 700, outputTokens: 200, totalTokens: 900 }, grade: "Partial", rationale: "Minor gap" },
        q3: { answer: "B3", metrics: { wallDurationMs: 1800, usageCoverage: "complete", reportedTurns: 1, inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }, grade: "Pass", rationale: "Fixed with KB" },
      },
    });

    const report = await h.comparison.compare([batchA, batchB]);
    assert.equal(report.ok, true, report.ok ? "" : report.error.message);
    if (!report.ok) throw new Error(report.error.message);

    // 1. Strict comparability
    assert.equal(report.value.comparability.status, "comparable");
    assert.deepEqual(report.value.comparability.issues, []);

    // 2. Honest token denominator: Batch A mean is (1000+2000)/2 = 1500, NEVER 1000!
    const sumA = report.value.batches[0]!;
    const sumB = report.value.batches[1]!;
    assert.equal(sumA.tokens.reported, 2);
    assert.equal(sumA.tokens.unavailable, 1);
    assert.equal(sumA.tokens.coverageLabel, "2/3 runs reported usage");
    assert.equal(sumA.tokens.meanTotalTokens, 1500);
    assert.equal(sumA.durationMs.mean, 2400);
    assert.equal(sumA.durationMs.p50, 2400);
    assert.equal(sumA.durationMs.p95, 3480);

    assert.equal(sumB.tokens.reported, 3);
    assert.equal(sumB.tokens.coverageLabel, "3/3 runs reported usage");
    assert.equal(sumB.tokens.meanTotalTokens, 900);
    assert.equal(sumB.durationMs.p50, 1500);

    // Judge resources tracked separately
    assert.equal(sumA.judgeTokens.reported, 3);
    assert.equal(sumA.judgeTokens.meanTotalTokens, 120);

    // Quality category rates
    assert.equal(sumA.dimensions[0]!.categories.Pass, 1);
    assert.equal(sumA.dimensions[0]!.categoryRates.Pass, 33.33);
    assert.equal(sumB.dimensions[0]!.categories.Pass, 2);
    assert.equal(sumB.dimensions[0]!.categoryRates.Pass, 66.67);

    // 3. Per-case diff drill-down: q1 improved (Partial->Pass), q2 regressed (Pass->Partial), q3 improved (Fail->Pass)
    const diffByCase = new Map(report.value.caseDiffs.map(row => [row.caseKey, row]));
    assert.equal(diffByCase.get("q1")!.batches[1]!.deltaVsBaseline, "improved");
    assert.equal(diffByCase.get("q2")!.batches[1]!.deltaVsBaseline, "regressed");
    assert.equal(diffByCase.get("q3")!.batches[1]!.deltaVsBaseline, "improved");
    assert.equal(diffByCase.get("q3")!.batches[0]!.repeats[0]!.totalTokens, null);
    assert.equal(diffByCase.get("q3")!.batches[0]!.repeats[0]!.usageCoverage, "unavailable");
    assert.equal(diffByCase.get("q3")!.batches[1]!.repeats[0]!.rationale, "Fixed with KB");

    // 4. CLI `experiment compare` returns same structured comparison
    const app = composeWork(h.store);
    const cliRes = await executeWorkCommand(
      { positionals: ["experiment", "compare"], values: { batch: [batchA, batchB] } },
      { app, cwd: h.dir, readFile: () => "", artifactFile: async () => { throw new Error("unused"); } },
    ) as { command: string; comparability: { status: string }; batches: unknown[] };
    assert.equal(cliRes.command, "experiment.compare");
    assert.equal(cliRes.comparability.status, "comparable");
    assert.equal(cliRes.batches.length, 2);
  } finally {
    await h.cleanup();
  }
});

test("ExperimentComparison flags repeatCount warning and suiteRevisionId/graderRevisionIds incompatibility", async () => {
  const h = await createBenchHarness();
  try {
    const ref = (s: string) => {
      const b = Buffer.from(s, "utf8");
      return [{ role: "reference-answer" as const, path: "reference-answer.md", digest: "sha256:" + createHash("sha256").update(b).digest("hex"), base64: b.toString("base64") }];
    };
    const grader1 = {
      type: "builtin-pi-judge" as const,
      isolation: "text-no-tools" as const,
      rubric: "Rubric v1",
      scale: { form: "category", categories: ["Pass", "Fail"] },
    };
    const grader2 = {
      type: "builtin-pi-judge" as const,
      isolation: "container-readonly" as const,
      rubric: "Rubric v2 (stricter)",
      scale: { form: "category", categories: ["Pass", "Fail"] },
    };

    const s1 = await h.suites.importSuite({
      requestId: "imp-s1",
      format: "grounds.suite-import/v1",
      name: "comp-warn-suite",
      expectedSeq: 0,
      cases: [{ key: "q1", kind: "working", title: "Q1", prompt: "P1", capture: "final-message", environmentDefinitionId: h.envId, bindings: [{ key: "accuracy", grader: grader1, materials: ref("R1") }] }],
    });
    assert.equal(s1.ok, true);
    if (!s1.ok) throw new Error(s1.error.message);

    // Publish revision 2 of the same suite with different grader & isolation
    const s2 = await h.suites.importSuite({
      requestId: "imp-s2",
      format: "grounds.suite-import/v1",
      name: "comp-warn-suite",
      suiteId: s1.value.suiteId,
      expectedSeq: 1,
      cases: [{ key: "q1", kind: "working", title: "Q1", prompt: "P1", capture: "final-message", environmentDefinitionId: h.envId, bindings: [{ key: "accuracy", grader: grader2, materials: ref("R1") }] }],
    });
    assert.equal(s2.ok, true);
    if (!s2.ok) throw new Error(s2.error.message);

    const ag = await h.agents.publish({ requestId: "ag-warn", name: "pi-a", provider: "pi", expectedSeq: 0 });
    assert.equal(ag.ok, true);
    if (!ag.ok) throw new Error(ag.error.message);

    const oneAns = {
      q1: { answer: "ok", metrics: { wallDurationMs: 500, usageCoverage: "complete" as const, reportedTurns: 1, totalTokens: 100 }, grade: "Pass", rationale: "good" },
    };

    const b1 = await h.runBatch({ expName: "r1", suiteId: s1.value.suiteId, suiteSeq: 1, agentId: ag.value.agentId, agentRevId: ag.value.revisionId, repeatCount: 1, answers: oneAns });
    const b2 = await h.runBatch({ expName: "r2", suiteId: s1.value.suiteId, suiteSeq: 1, agentId: ag.value.agentId, agentRevId: ag.value.revisionId, repeatCount: 2, answers: oneAns });
    const b3 = await h.runBatch({ expName: "s2", suiteId: s1.value.suiteId, suiteSeq: 2, agentId: ag.value.agentId, agentRevId: ag.value.revisionId, repeatCount: 1, answers: oneAns });

    // Different repeatCount -> warning
    const warnReport = await h.comparison.compare([b1, b2]);
    assert.equal(warnReport.ok, true);
    if (!warnReport.ok) throw new Error(warnReport.error.message);
    assert.equal(warnReport.value.comparability.status, "warning");
    assert.ok(warnReport.value.comparability.issues.some(i => i.field === "repeatCount" && i.severity === "warning"));

    // Different suiteRevisionId + graderRevisionIds + isolation -> incomparable
    const incompReport = await h.comparison.compare([b1, b3]);
    assert.equal(incompReport.ok, true);
    if (!incompReport.ok) throw new Error(incompReport.error.message);
    assert.equal(incompReport.value.comparability.status, "incomparable");
    assert.ok(incompReport.value.comparability.issues.some(i => i.field === "suiteRevisionId" && i.severity === "error"));
    assert.ok(incompReport.value.comparability.issues.some(i => i.field === "graderRevisionIds" && i.severity === "error"));
    assert.ok(incompReport.value.comparability.issues.some(i => i.field === "isolation" && i.severity === "warning"));
  } finally {
    await h.cleanup();
  }
});
