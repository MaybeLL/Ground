import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  acceptanceOf,
  createDefinition,
  createTaskRun,
  criteriaDigest,
  executionViolations,
  gradingViolations,
  importTranscript,
  publishRevision,
  refOf,
  registerExternalWorker,
  start,
  submitManifest,
  type DeliveryItem,
  type ExecutionMetrics,
  type FrozenTrace,
  type TaskContent,
} from "../src/work/domain/index.js";
import type {
  PiJudgeContainerRequest,
  PiJudgeExecutionResult,
  PiJudgeOrphanCleanupRequest,
  PiJudgePort,
  PiJudgeTextRequest,
} from "../src/work/ports/index.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { Artifacts } from "../src/work/application/artifacts.js";
import { Grading } from "../src/work/application/grading.js";
import {
  PiJudgeService,
  combineExecutionMetrics,
  resolveJudgeIsolation,
} from "../src/work/application/pi-judge.js";
import { RuleDefinitions } from "../src/work/application/rule-definitions.js";
import type { Outcome } from "../src/work/application/outcome.js";
import { openLedger } from "./backends.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const hashBytes = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function unwrap<T>(outcome: Outcome<T>): T {
  assert.equal(outcome.ok, true, outcome.ok ? "" : `${outcome.error.code}: ${outcome.error.message}`);
  return outcome.value;
}

function bytesSource(bytes: Uint8Array) {
  return {
    digest: "sha256:" + hashBytes(bytes),
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

function utf8Source(text: string) {
  return bytesSource(Buffer.from(text, "utf8"));
}

function encodeGitReceipt(commit: string, deliveryId: string, remote = "https://example.invalid/repo.git"): string {
  const payload = {
    format: "grounds.git-delivery/v1",
    remote,
    ref: `refs/tags/grounds/deliveries/${deliveryId}`,
    commit,
    tree: "b".repeat(40),
    parents: ["a".repeat(40)],
  };
  return "git-delivery:v1:" + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function fakeResult(
  isolation: "text-no-tools" | "container-readonly",
  finalMessage: string,
  overrides: Partial<PiJudgeExecutionResult> = {},
): PiJudgeExecutionResult {
  return {
    isolation,
    exitCode: 0,
    providerFailed: false,
    finalMessage,
    rawStdout: Buffer.from(`{"type":"message_end","text":${JSON.stringify(finalMessage)}}\n`, "utf8"),
    rawStderr: Buffer.alloc(0),
    normalizedEventsJsonl: Buffer.from(`{"type":"message_end"}\n`, "utf8"),
    metrics: {
      wallDurationMs: 120,
      usageCoverage: "complete",
      reportedTurns: 1,
      inputTokens: 100,
      outputTokens: 40,
      totalTokens: 140,
      costUsd: 0.001,
      model: "judge-test-model",
    },
    observedModel: "judge-test-model",
    observedToolCalls: 0,
    ...overrides,
  };
}

async function makeHarness(executor: PiJudgePort) {
  const { store, close } = await openLedger("sqlite");
  const units = new SqlWorkUnitOfWork(store);
  let seq = 0;
  let clockMs = Date.parse("2026-12-17T10:00:00.000Z");
  const now = () => { clockMs += 1000; return new Date(clockMs).toISOString(); };
  const newId = () => `id-${++seq}`;
  const ctx = { units, hash, hashBytes, now, newId };
  const grading = new Grading({ units, clock: { now }, ids: { next: newId }, hash });
  const artifacts = new Artifacts(ctx);
  const rules = new RuleDefinitions(ctx);
  const piJudge = new PiJudgeService({ ctx, executor, ledgerId: async () => "ledger-gate-test" });

  async function seedTask(taskContent: TaskContent & { context?: string }, name = "gate-task") {
    return units.run("write", async r => {
      const defId = newId();
      const revId = newId();
      const at = now();
      const created = createDefinition({ id: defId, kind: "task", name, at });
      if (!created.ok) throw new Error(created.error.message);
      const published = publishRevision(
        created.value.state,
        { revisionId: revId, expectedSeq: 0, content: taskContent as unknown as import("../src/work/domain/index.js").JsonValue, at },
        hash,
      );
      if (!published.ok) throw new Error(published.error.message);
      await r.definitions.create(created.value.state);
      await r.definitions.save(published.value.state, created.value.state.version);
      await r.definitions.addRevision(published.value.outcome);
      return {
        taskRef: refOf(published.value.outcome),
        criteriaDigest: (() => {
          const d = criteriaDigest(taskContent, hash);
          if (!d.ok) throw new Error(d.error.message);
          return d.value;
        })(),
      };
    });
  }

  async function seedDeliveredRun(opts: {
    taskRef: ReturnType<typeof refOf>;
    workerMode?: "none" | "external";
    artifactsToSave?: { slot: string; files: { path: string; text: string }[] }[];
    candidateCommit?: string;
    transcripts?: { rawText: string; eventsText: string; corruptRawBlob?: boolean }[];
  }) {
    const runId = newId();
    const workerMode = opts.workerMode ?? "none";
    const sessionId = workerMode === "external" ? newId() : undefined;

    await units.run("write", async r => {
      const created = createTaskRun({
        id: runId,
        taskRevision: opts.taskRef,
        workerMode,
        retention: "release",
        at: now(),
      });
      if (!created.ok) throw new Error(created.error.message);
      await r.taskRuns.create(created.value.state);
      const started = start(created.value.state, { at: now() });
      if (!started.ok) throw new Error(started.error.message);
      let current = started.value.state;
      await r.taskRuns.save(current, created.value.state.version);

      if (workerMode === "external" && sessionId) {
        const reg = registerExternalWorker(current, {
          sessionId,
          agent: { id: "worker-agent", model: "worker-m1" },
          at: now(),
        });
        if (!reg.ok) throw new Error(reg.error.message);
        await r.taskRuns.save(reg.value.state, current.version);
        current = reg.value.state;
      }

      if (opts.transcripts?.length && sessionId) {
        for (const tr of opts.transcripts) {
          const rawSrc = utf8Source(tr.rawText);
          const evSrc = utf8Source(tr.eventsText);
          const rawRef = await r.blobs.put(rawSrc);
          const evRef = await r.blobs.put(evSrc);
          const trace: FrozenTrace = {
            format: "grounds.provider-trace/v1",
            provider: "pi",
            raw: rawRef,
            events: evRef,
            records: 1,
            convertedRecords: 1,
            eventCount: 1,
            omissions: { invalidUtf8: 0, invalidJson: 0, oversized: 0, unknownRecords: 0, unknownParts: 0, unserializableParts: 0 },
          };
          const imported = importTranscript(current, {
            sessionId,
            ref: `sql-evidence:${rawRef.digest}`,
            digest: rawRef.digest,
            coverage: "full",
            raw: rawRef,
            trace,
            at: now(),
          });
          if (!imported.ok) throw new Error(imported.error.message);
          await r.taskRuns.save(imported.value.state, current.version);
          current = imported.value.state;
        }
      }
    });

    const items: DeliveryItem[] = [];
    if (opts.candidateCommit) {
      const deliveryId = `d-${runId}-${opts.candidateCommit.slice(0, 12)}`;
      items.push({
        type: "candidate",
        id: deliveryId,
        receipt: encodeGitReceipt(opts.candidateCommit, deliveryId),
      });
    }
    for (const art of opts.artifactsToSave ?? []) {
      const saved = await artifacts.save(
        { requestId: newId(), runId, slot: art.slot, ...(sessionId ? { sessionId } : {}) },
        art.files.map(f => ({ path: f.path, source: utf8Source(f.text) })),
      );
      if (!saved.ok) throw new Error(saved.error.message);
      items.push({ type: "artifact", id: saved.value.id, receipt: saved.value.receipt });
    }

    const manifestDigest = "sha256:" + hash(JSON.stringify(items));
    await units.run("write", async r => {
      const run = await r.taskRuns.get(runId, { lock: true });
      assert.ok(run);
      const submitted = submitManifest(run, {
        operationId: newId(),
        origin: workerMode === "external" ? "external" : "caller",
        check: "accepted",
        items,
        digest: manifestDigest,
        ...(sessionId ? { sessionId, declaresStop: true } : {}),
        at: now(),
      });
      if (!submitted.ok) throw new Error(submitted.error.message);
      await r.taskRuns.save(submitted.value.state, run.version);
    });

    if (opts.transcripts?.some(t => t.corruptRawBlob)) {
      // Corrupt stored evidence chunk directly in SQL to simulate broken historical transcript
      await store.transaction(true, async client => {
        for (const tr of opts.transcripts ?? []) {
          if (!tr.corruptRawBlob) continue;
          const rawDigest = "sha256:" + hash(tr.rawText);
          const evDigest = "sha256:" + hash(tr.eventsText);
          await client.run("DELETE FROM work_evidence_chunks WHERE digest IN (?, ?)", [rawDigest, evDigest]);
        }
      });
    }

    return { runId, manifestDigest, items, sessionId };
  }

  return { store, units, ctx, grading, artifacts, rules, piJudge, now, newId, seedTask, seedDeliveredRun, close };
}

test("resolveJudgeIsolation upgrades auto to container-readonly for multi-item, materialRepositories, and includeTrace", () => {
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message" }), "text-no-tools");
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message", hasMultipleItems: true }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message", hasMaterialRepositories: true }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message", includeTrace: "events" }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message", includeTrace: "raw" }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "text-no-tools", taskKind: "working", capture: "final-message", includeTrace: "events" }), "text-no-tools");
});

test("combineExecutionMetrics accurately aggregates wall duration, tokens, cost, and usageCoverage", () => {
  const m1: ExecutionMetrics = { wallDurationMs: 100, usageCoverage: "complete", reportedTurns: 1, inputTokens: 120, outputTokens: 30, cacheReadTokens: 10, totalTokens: 160, costUsd: 0.002, model: "m-1" };
  const m2: ExecutionMetrics = { wallDurationMs: 250, usageCoverage: "complete", reportedTurns: 2, inputTokens: 200, outputTokens: 50, cacheWriteTokens: 15, totalTokens: 265, costUsd: 0.003, model: "m-2" };
  const combined = combineExecutionMetrics(m1, m2);
  assert.equal(combined.wallDurationMs, 350);
  assert.equal(combined.usageCoverage, "complete");
  assert.equal(combined.reportedTurns, 3);
  assert.equal(combined.inputTokens, 320);
  assert.equal(combined.outputTokens, 80);
  assert.equal(combined.cacheReadTokens, 10);
  assert.equal(combined.cacheWriteTokens, 15);
  assert.equal(combined.totalTokens, 425);
  assert.equal(combined.costUsd, 0.005);
  assert.equal(combined.model, "m-2");

  const partial = combineExecutionMetrics(m1, { wallDurationMs: 50, usageCoverage: "unavailable", reportedTurns: 0 });
  assert.equal(partial.usageCoverage, "partial");
  assert.equal(partial.totalTokens, 160);
  assert.equal(partial.wallDurationMs, 150);

  const unavail = combineExecutionMetrics(
    { wallDurationMs: 40, usageCoverage: "unavailable", reportedTurns: 0 },
    { wallDurationMs: 60, usageCoverage: "unavailable", reportedTurns: 0 },
  );
  assert.equal(unavail.usageCoverage, "unavailable");
  assert.equal(unavail.totalTokens, undefined);
  assert.equal(unavail.wallDurationMs, 100);
});

test("Daily gate on working (final-message) task with default builtin-pi-judge: 1-phase deterministic fold, 5 protocol stages, succeeded execution, accepted conclusion", async () => {
  const seenTextRequests: PiJudgeTextRequest[] = [];
  const executor: PiJudgePort = {
    async runTextNoTools(req) {
      seenTextRequests.push(req);
      const parsed = JSON.parse(req.prompt);
      assert.equal(parsed.phase, "blind");
      assert.equal(parsed.workerTrace, undefined);
      assert.ok(parsed.frozenAnswer.includes("gateway timeout"));
      const rawBinary = new Uint8Array([0xff, 0xfe, 0x7b, 0x7d, 0x0a]); // non-UTF8 bytes to verify hashBytes
      return fakeResult(
        "text-no-tools",
        "```json\n" + JSON.stringify({
          findings: [
            { criterionId: "c1", independent: "satisfied", rationale: "Mentions gateway timeout explicitly", evidence: ["gateway timeout"] },
            { criterionId: "c2", independent: "satisfied", rationale: "Mentions upstream latency check", evidence: ["upstream latency"] },
          ],
        }) + "\n```",
        { rawStdout: rawBinary },
      );
    },
    async runContainerReadonly() {
      throw new Error("should not use container-readonly for single final-message working task");
    },
  };

  const h = await makeHarness(executor);
  try {
    const task = await h.seedTask({
      kind: "working",
      schemaVersion: 1,
      summary: "Explain 504 triage steps",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      criteria: [
        { id: "c1", statement: "Check gateway timeout" },
        { id: "c2", statement: "Check upstream latency" },
      ],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "Check gateway timeout and upstream latency." }] }],
    });

    const gateReq = unwrap(await h.grading.requestGate({
      requestId: "req-gate-working-1",
      taskRunId: run.runId,
      grader: "builtin-pi-judge",
    }));

    const result = unwrap(await h.piJudge.run({ gradingId: gateReq.gradingId }));

    assert.equal(seenTextRequests.length, 1, "deterministic 1-phase fold invokes executor exactly once");
    assert.ok(seenTextRequests[0]!.sandboxId?.startsWith("pi-judge-"));
    assert.equal(result.status, "completed");
    assert.equal(result.isolation, "text-no-tools");
    assert.equal(result.grade?.form, "criteria");
    if (result.grade?.form === "criteria") {
      assert.equal(result.grade.items.length, 2);
      for (const item of result.grade.items) {
        assert.equal(item.reconciliation, "not_determined");
        assert.equal(item.final, "satisfied");
      }
    }

    // Verify AgentExecution protocol stages, stage === "succeeded", agentRevision.kind === "grader"
    const execs = await h.units.run("read", r => r.executions.listByOwner({ type: "grading_record", id: gateReq.gradingId }));
    assert.equal(execs.length, 1);
    const exec = execs[0]!;
    assert.equal(exec.stage, "succeeded");
    assert.equal(exec.agentRevision.kind, "grader");
    assert.equal(exec.sandboxId, seenTextRequests[0]!.sandboxId);
    assert.deepEqual(exec.protocol.map(p => p.stage), ["blind", "freeze", "reconcile", "handoff", "submit"]);
    assert.ok(exec.receipts.output?.startsWith("sql-evidence:sha256:"));
    assert.ok(exec.receipts.trajectory?.startsWith("sql-evidence:sha256:"));
    assert.deepEqual(executionViolations(exec), []);

    // Verify GradingRecord invariants & acceptanceOf === "accepted"
    const grades = unwrap(await h.grading.listGates(run.runId));
    assert.deepEqual(gradingViolations(grades[0]!), []);
    const acc = acceptanceOf(grades, {
      taskRevisionId: task.taskRef.revisionId,
      criteriaDigest: task.criteriaDigest,
      manifestDigest: run.manifestDigest,
    });
    assert.equal(acc.conclusion, "accepted");
    assert.equal(acc.adopted, gateReq.gradingId);

    // Verify inspectWorkIntegrity passes (including binary non-UTF8 rawStdout blob & gate-blind/evaluator-output intents)
    const integrity = await h.store.inspectIntegrity();
    assert.equal(integrity.report.valid, true, JSON.stringify(integrity.report.issues));
  } finally {
    await h.close();
  }
});

test("Daily gate on coding task with candidate + artifact selects container-readonly, passes subdirs + materialRepositories, and rejects unsatisfied/indeterminate", async () => {
  const seenContainerRequests: PiJudgeContainerRequest[] = [];
  const executor: PiJudgePort = {
    async runTextNoTools() {
      throw new Error("coding task must use container-readonly");
    },
    async runContainerReadonly(req) {
      seenContainerRequests.push(req);
      return fakeResult(
        "container-readonly",
        JSON.stringify({
          findings: [
            { criterionId: "c1", independent: "satisfied", rationale: "Patch compiles", evidence: ["candidate-1/src/index.ts"] },
            { criterionId: "c2", independent: "unsatisfied", rationale: "Edge case test missing", evidence: ["artifact-1/notes.md"] },
          ],
        }),
        { containerIsolation: "microvm", runtimeBackend: "microsandbox" },
      );
    },
  };

  const h = await makeHarness(executor);
  try {
    const matCommit = "c".repeat(40);
    const candCommit = "d".repeat(40);
    const task = await h.seedTask({
      kind: "coding",
      schemaVersion: 1,
      summary: "Fix parser edge case",
      outputs: [{ key: "notes", required: false }],
      materialRepositories: [{ name: "spec-repo", repository: "https://example.invalid/spec.git", commit: matCommit }],
      criteria: [
        { id: "c1", statement: "Code builds cleanly" },
        { id: "c2", statement: "Edge case covered by tests" },
      ],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      candidateCommit: candCommit,
      artifactsToSave: [{ slot: "notes", files: [{ path: "notes.md", text: "Summary of fix" }] }],
    });

    const gateReq = unwrap(await h.grading.requestGate({
      requestId: "req-gate-coding-1",
      taskRunId: run.runId,
      grader: "builtin-pi-judge",
    }));

    const res = unwrap(await h.piJudge.run({ gradingId: gateReq.gradingId }));

    assert.equal(res.status, "completed");
    assert.equal(res.isolation, "container-readonly");
    assert.equal(seenContainerRequests.length, 1);

    const req = seenContainerRequests[0]!;
    assert.equal(req.deliveryCandidates?.length, 1);
    assert.equal(req.deliveryCandidates![0]!.subdir, "candidate-1");
    assert.equal(req.deliveryCandidates![0]!.commit, candCommit);
    assert.equal(req.deliveryCandidates![0]!.repositoryPath, undefined, "remote-only fallback when no repositoryPath given");
    assert.equal(req.deliveryFiles.length, 1);
    assert.equal(req.deliveryFiles[0]!.path, "artifact-1/notes.md");
    assert.deepEqual(req.materialRepositories, [{ name: "spec-repo", repository: "https://example.invalid/spec.git", commit: matCommit }]);
    assert.deepEqual(req.graderMaterials, []);

    const grades = unwrap(await h.grading.listGates(run.runId));
    const acc = acceptanceOf(grades, {
      taskRevisionId: task.taskRef.revisionId,
      criteriaDigest: task.criteriaDigest,
      manifestDigest: run.manifestDigest,
    });
    assert.equal(acc.conclusion, "rejected");

    // Also verify indeterminate criterion yields rejected conclusion
    const gateReq2 = unwrap(await h.grading.requestGate({
      requestId: "req-gate-coding-2",
      taskRunId: run.runId,
      grader: "builtin-pi-judge",
    }));

    const indJudge = new PiJudgeService({
      ctx: h.ctx,
      ledgerId: async () => "ledger-gate-test",
      executor: {
        async runTextNoTools() { throw new Error("unexpected"); },
        async runContainerReadonly() {
          return fakeResult("container-readonly", JSON.stringify({
            findings: [
              { criterionId: "c1", independent: "satisfied", rationale: "Builds", evidence: [] },
              { criterionId: "c2", independent: "indeterminate", rationale: "Insufficient evidence", evidence: [] },
            ],
          }));
        },
      },
    });
    const res2 = unwrap(await indJudge.run({ gradingId: gateReq2.gradingId }));
    assert.equal(res2.status, "completed");

    const grades2 = unwrap(await h.grading.listGates(run.runId));
    const acc2 = acceptanceOf(grades2, {
      taskRevisionId: task.taskRef.revisionId,
      criteriaDigest: task.criteriaDigest,
      manifestDigest: run.manifestDigest,
    });
    assert.equal(acc2.conclusion, "rejected");
  } finally {
    await h.close();
  }
});

test("Two-phase blind -> freeze -> reconcile with includeTrace: 'events' isolates Phase 1, mounts author index/traces in Phase 2, accumulates metrics, and rejects mutated independent or reusedFrom", async () => {
  const calls: PiJudgeContainerRequest[] = [];
  let mode: "valid" | "mutate-independent" | "forbid-reuse" = "valid";

  const executor: PiJudgePort = {
    async runTextNoTools() { throw new Error("includeTrace: events with auto isolation must use container-readonly"); },
    async runContainerReadonly(req) {
      calls.push(req);
      const parsed = JSON.parse(req.prompt);
      if (parsed.phase === "blind") {
        // Phase 1 MUST NOT receive any trace or author materials
        assert.equal(req.graderMaterials.length, 0);
        assert.equal(parsed.workerTrace, undefined);
        assert.equal(parsed.authorMaterials, undefined);
        return fakeResult(
          "container-readonly",
          JSON.stringify({
            findings: [
              { criterionId: "c1", independent: "satisfied", rationale: "Answer covers gateway check", evidence: ["answer.md"] },
            ],
          }),
          {
            metrics: {
              wallDurationMs: 110,
              usageCoverage: "complete",
              reportedTurns: 1,
              inputTokens: 100,
              outputTokens: 30,
              totalTokens: 130,
              costUsd: 0.002,
              model: "judge-m1",
            },
          },
        );
      }
      assert.equal(parsed.phase, "reconcile");
      assert.ok(typeof parsed.blindDigest === "string" && parsed.blindDigest.startsWith("sha256:"));
      assert.equal(parsed.frozenBlindFindings.length, 1);
      // Verify /grounds-grader/author/index.json + BOTH archived event traces are mounted
      const indexEntry = req.graderMaterials.find(m => m.path === "author/index.json");
      assert.ok(indexEntry, "author/index.json must be mounted in Phase 2");
      const indexJson = JSON.parse(Buffer.from(indexEntry.bytes).toString("utf8"));
      assert.equal(indexJson.blindDigest, parsed.blindDigest);
      assert.equal(indexJson.materials.length, 2, "all archived event traces must be mounted without dropping after first");
      const traceFiles = req.graderMaterials.filter(m => m.path.startsWith("author/trace-events"));
      assert.equal(traceFiles.length, 2);

      const reconcileMetrics: ExecutionMetrics = {
        wallDurationMs: 240,
        usageCoverage: "complete",
        reportedTurns: 2,
        inputTokens: 250,
        outputTokens: 60,
        totalTokens: 310,
        costUsd: 0.005,
        model: "judge-m1",
      };

      if (mode === "mutate-independent") {
        return fakeResult(
          "container-readonly",
          JSON.stringify({
            grade: {
              form: "criteria",
              items: [{
                criterionId: "c1",
                independent: "unsatisfied", // ILLEGAL mutation of frozen blind finding ("satisfied")!
                reconciliation: "contradicted",
                final: "unsatisfied",
                rationale: "Tried to rewrite blind finding",
                evidence: [],
              }],
            },
          }),
          { metrics: reconcileMetrics },
        );
      }

      if (mode === "forbid-reuse") {
        return fakeResult(
          "container-readonly",
          JSON.stringify({
            grade: {
              form: "criteria",
              items: [{
                criterionId: "c1",
                independent: "satisfied",
                reconciliation: "corroborated",
                final: "satisfied",
                rationale: "Tried to reuse prior gate",
                evidence: [],
                reusedFrom: "earlier-gate-id",
              }],
            },
          }),
          { metrics: reconcileMetrics },
        );
      }

      return fakeResult(
        "container-readonly",
        JSON.stringify({
          grade: {
            form: "criteria",
            items: [{
              criterionId: "c1",
              independent: "satisfied",
              reconciliation: "corroborated",
              final: "satisfied",
              rationale: "Blind finding corroborated by worker trace tool calls",
              evidence: ["author/trace-events.jsonl"],
            }],
          },
        }),
        { metrics: reconcileMetrics },
      );
    },
  };

  const h = await makeHarness(executor);
  try {
    const customGrader = unwrap(await h.rules.publishBuiltinPiJudge({
      requestId: "pub-pj-trace-1",
      name: "Trace-aware Gate Judge",
      expectedSeq: 0,
      isolation: "auto",
      includeTrace: "events",
      rubric: "Verify criteria blindly first, then reconcile with worker trace events.",
      scale: { form: "criteria" },
    }));

    const task = await h.seedTask({
      kind: "working",
      schemaVersion: 1,
      summary: "Investigate 504 using trace",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      criteria: [{ id: "c1", statement: "Used proper diagnostics" }],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      workerMode: "external",
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "Checked gateway timeout." }] }],
      transcripts: [
        { rawText: "{\"raw\":1}\n", eventsText: "{\"type\":\"tool_call\",\"name\":\"search_1\"}\n" },
        { rawText: "{\"raw\":2}\n", eventsText: "{\"type\":\"tool_call\",\"name\":\"search_2\"}\n" },
      ],
    });

    const graderSel = { definitionId: customGrader.graderId, revisionId: customGrader.revisionId };

    // 1. Valid two-phase execution
    mode = "valid";
    const req1 = unwrap(await h.grading.requestGate({ requestId: "req-2p-valid", taskRunId: run.runId, grader: graderSel }));

    const gRecBefore = unwrap(await h.grading.getGrading(req1.gradingId));
    assert.ok(gRecBefore.binding?.archivedEvidenceDigest, "archivedEvidenceDigest must be set when includeTrace: 'events'");
    const boundEventMaterials = gRecBefore.materials.filter(m => m.id.startsWith("events:"));
    assert.equal(boundEventMaterials.length, 2, "both archived event traces must be bound into grading.materials");

    const res1 = unwrap(await h.piJudge.run({ gradingId: req1.gradingId }));
    assert.equal(res1.status, "completed");
    assert.equal(calls.length, 2);
    assert.equal(res1.judgeMetadata.metrics?.wallDurationMs, 350);
    assert.equal(res1.judgeMetadata.metrics?.inputTokens, 350);
    assert.equal(res1.judgeMetadata.metrics?.outputTokens, 90);
    assert.equal(res1.judgeMetadata.metrics?.totalTokens, 440);
    assert.equal(res1.judgeMetadata.metrics?.costUsd, 0.007);
    assert.equal(res1.judgeMetadata.metrics?.usageCoverage, "complete");

    const execs1 = await h.units.run("read", r => r.executions.listByOwner({ type: "grading_record", id: req1.gradingId }));
    assert.equal(execs1[0]!.stage, "succeeded");
    assert.deepEqual(execs1[0]!.protocol.map(p => p.stage), ["blind", "freeze", "reconcile", "handoff", "submit"]);
    assert.deepEqual(executionViolations(execs1[0]!), []);

    // 2. Reject mutated `independent` verdict as `grader_fault`
    mode = "mutate-independent";
    const req2 = unwrap(await h.grading.requestGate({ requestId: "req-2p-mutate", taskRunId: run.runId, grader: graderSel }));
    const res2 = unwrap(await h.piJudge.run({ gradingId: req2.gradingId }));
    assert.equal(res2.status, "grader_fault");
    assert.equal(res2.grade, undefined);

    // 3. Reject `reusedFrom` as `grader_fault`
    mode = "forbid-reuse";
    const req3 = unwrap(await h.grading.requestGate({ requestId: "req-2p-reuse", taskRunId: run.runId, grader: graderSel }));
    const res3 = unwrap(await h.piJudge.run({ gradingId: req3.gradingId }));
    assert.equal(res3.status, "grader_fault");
    assert.equal(res3.grade, undefined);
  } finally {
    await h.close();
  }
});

test("includeTrace: 'none' skips corrupted historical worker transcript without blocking gate, while still rejecting bogus explicit transcript materials", async () => {
  const executor: PiJudgePort = {
    async runTextNoTools() {
      return fakeResult("text-no-tools", JSON.stringify({
        findings: [{ criterionId: "c1", independent: "satisfied", rationale: "Verified blindly", evidence: ["answer.md"] }],
      }));
    },
    async runContainerReadonly() { throw new Error("unexpected"); },
  };

  const h = await makeHarness(executor);
  try {
    const task = await h.seedTask({
      kind: "working",
      schemaVersion: 1,
      summary: "Pure blind gate test",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      criteria: [{ id: "c1", statement: "Answers clearly" }],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      workerMode: "external",
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "Clear answer." }] }],
      transcripts: [{ rawText: "{\"broken\":true}\n", eventsText: "{\"broken\":true}\n", corruptRawBlob: true }],
    });

    // Legacy default verification gate (no grader) SHOULD fail because archived transcript is corrupted
    const legacyGate = await h.grading.requestGate({ requestId: "req-legacy-corrupt", taskRunId: run.runId });
    assert.equal(legacyGate.ok, false);
    if (!legacyGate.ok) assert.equal(legacyGate.error.code, "unavailable");

    // Explicit bogus transcript:* material MUST still be rejected even with includeTrace: "none"
    const bogusMatGate = await h.grading.requestGate({
      requestId: "req-bogus-mat",
      taskRunId: run.runId,
      grader: "builtin-pi-judge",
      materials: [{ id: "transcript:sha256:" + "0".repeat(64), digest: "sha256:" + "0".repeat(64) }],
    });
    assert.equal(bogusMatGate.ok, false);
    if (!bogusMatGate.ok) assert.equal(bogusMatGate.error.code, "invalid");

    // Built-in Pi Judge gate (includeTrace: "none") MUST succeed without verifying or binding corrupted historical trace
    const blindGate = unwrap(await h.grading.requestGate({
      requestId: "req-blind-corrupt-ok",
      taskRunId: run.runId,
      grader: "builtin-pi-judge",
    }));

    const gRec = unwrap(await h.grading.getGrading(blindGate.gradingId));
    assert.equal(gRec.binding?.archivedEvidenceDigest, undefined);
    assert.equal(gRec.materials.length, 0);

    const res = unwrap(await h.piJudge.run({ gradingId: blindGate.gradingId }));
    assert.equal(res.status, "completed");
  } finally {
    await h.close();
  }
});

test("External registerExternalEvaluator and submitGrade return forbidden on builtin-pi-judge gate", async () => {
  const executor: PiJudgePort = {
    async runTextNoTools() { throw new Error("unused"); },
    async runContainerReadonly() { throw new Error("unused"); },
  };

  const h = await makeHarness(executor);
  try {
    const task = await h.seedTask({
      kind: "working",
      schemaVersion: 1,
      summary: "Guard external evaluator test",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      criteria: [{ id: "c1", statement: "Valid" }],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "ok" }] }],
    });
    const gate = unwrap(await h.grading.requestGate({
      requestId: "req-guard-ext",
      taskRunId: run.runId,
      grader: "builtin-pi-judge",
    }));

    const reg = await h.grading.registerExternalEvaluator({
      requestId: "req-ext-reg",
      gradingId: gate.gradingId,
      agent: { id: "rogue-ext" },
    });
    assert.equal(reg.ok, false);
    assert.equal(reg.error.code, "forbidden");

    const sub = await h.grading.submitGrade({
      requestId: "req-ext-sub",
      gradingId: gate.gradingId,
      sessionId: "fake-session",
      grade: {
        form: "criteria",
        items: [{ criterionId: "c1", independent: "satisfied", reconciliation: "not_determined", final: "satisfied", rationale: "r", evidence: [] }],
      },
    });
    assert.equal(sub.ok, false);
    assert.equal(sub.error.code, "forbidden");
  } finally {
    await h.close();
  }
});

test("reconcileStale handles not-started, active lock, crashed grader_fault + cleanupOrphan, cancelled intent, and already-terminal", async () => {
  const heldLocks = new Set<string>();
  const orphanCleanups: PiJudgeOrphanCleanupRequest[] = [];
  let releaseBlocker: (() => void) | undefined;
  const startedRunning = new Promise<void>(resolve => { releaseBlocker = resolve; });
  let finishBlockedRun: (() => void) | undefined;
  const waitInRun = new Promise<void>(resolve => { finishBlockedRun = resolve; });

  const executor: PiJudgePort = {
    tryAcquireLock(gradingId) {
      if (heldLocks.has(gradingId)) return null;
      heldLocks.add(gradingId);
      return { release: () => { heldLocks.delete(gradingId); } };
    },
    async cleanupOrphan(req) {
      orphanCleanups.push(req);
      return true;
    },
    async runTextNoTools() {
      releaseBlocker?.();
      await waitInRun;
      return fakeResult("text-no-tools", JSON.stringify({
        findings: [{ criterionId: "c1", independent: "satisfied", rationale: "ok", evidence: [] }],
      }));
    },
    async runContainerReadonly() { throw new Error("unexpected"); },
  };

  const h = await makeHarness(executor);
  try {
    const task = await h.seedTask({
      kind: "working",
      schemaVersion: 1,
      summary: "Reconcile test",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      criteria: [{ id: "c1", statement: "Valid" }],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "ok" }] }],
    });

    // 1. not-started before run
    const g1 = unwrap(await h.grading.requestGate({ requestId: "req-rec-1", taskRunId: run.runId, grader: "builtin-pi-judge" }));

    const notStarted = unwrap(await h.piJudge.reconcileStale({ gradingId: g1.gradingId }));
    assert.equal(notStarted.status, "not-started");
    assert.equal(notStarted.gradingStatus, "running");

    // 2. active when lock held by live run
    const runPromise = h.piJudge.run({ gradingId: g1.gradingId });
    await startedRunning;

    const activeRes = unwrap(await h.piJudge.reconcileStale({ gradingId: g1.gradingId }));
    assert.equal(activeRes.status, "active");
    assert.equal(activeRes.gradingStatus, "running");
    assert.equal(orphanCleanups.length, 0);

    // Concurrent second run while lock held must return conflict
    const dupRun = await h.piJudge.run({ gradingId: g1.gradingId });
    assert.equal(dupRun.ok, false);
    assert.equal(dupRun.error.code, "conflict");

    // Let live run finish -> already-terminal
    finishBlockedRun?.();
    const done1 = await runPromise;
    assert.equal(done1.ok, true);
    const termRes = unwrap(await h.piJudge.reconcileStale({ gradingId: g1.gradingId }));
    assert.equal(termRes.status, "already-terminal");
    assert.equal(termRes.gradingStatus, "completed");

    // 3. Simulated crash: run hangs after registering evaluator & sandbox, then host dies (lock released)
    const g2 = unwrap(await h.grading.requestGate({ requestId: "req-rec-2", taskRunId: run.runId, grader: "builtin-pi-judge" }));

    let crashEntered!: () => void;
    const crashEnteredPromise = new Promise<void>(resolve => { crashEntered = resolve; });
    const crashingService = new PiJudgeService({
      ctx: h.ctx,
      ledgerId: async () => "ledger-gate-test",
      executor: {
        tryAcquireLock: executor.tryAcquireLock!,
        cleanupOrphan: executor.cleanupOrphan!,
        async runTextNoTools() {
          crashEntered();
          // Simulate host crash by releasing lock prematurely and never returning
          heldLocks.delete(g2.gradingId);
          return new Promise<PiJudgeExecutionResult>(() => {});
        },
        async runContainerReadonly() { throw new Error("unexpected"); },
      },
    });
    void crashingService.run({ gradingId: g2.gradingId });
    await crashEnteredPromise;

    const reconciled = unwrap(await h.piJudge.reconcileStale({ gradingId: g2.gradingId }));
    assert.equal(reconciled.status, "reconciled");
    assert.equal(reconciled.gradingStatus, "grader_fault");
    assert.equal(reconciled.orphanCleaned, true);
    assert.equal(orphanCleanups.length, 1);
    assert.ok(orphanCleanups[0]!.sandboxId.startsWith("pi-judge-"));

    const g2Rec = unwrap(await h.grading.getGrading(g2.gradingId));
    assert.deepEqual(gradingViolations(g2Rec), []);
    const g2Execs = await h.units.run("read", r => r.executions.listByOwner({ type: "grading_record", id: g2.gradingId }));
    assert.equal(g2Execs[0]!.stage, "failed");
    assert.deepEqual(executionViolations(g2Execs[0]!), []);

    // 4. Simulated crash when cancelIntent was set -> reconciled as cancelled
    const g3 = unwrap(await h.grading.requestGate({ requestId: "req-rec-3", taskRunId: run.runId, grader: "builtin-pi-judge" }));

    let crash3Entered!: () => void;
    const crash3Promise = new Promise<void>(resolve => { crash3Entered = resolve; });
    const crashingService3 = new PiJudgeService({
      ctx: h.ctx,
      ledgerId: async () => "ledger-gate-test",
      executor: {
        tryAcquireLock: executor.tryAcquireLock!,
        cleanupOrphan: executor.cleanupOrphan!,
        async runTextNoTools() {
          crash3Entered();
          heldLocks.delete(g3.gradingId);
          return new Promise<PiJudgeExecutionResult>(() => {});
        },
        async runContainerReadonly() { throw new Error("unexpected"); },
      },
    });
    void crashingService3.run({ gradingId: g3.gradingId });
    await crash3Promise;

    const cancelReq = await h.grading.cancel({ requestId: "req-cancel-g3", gradingId: g3.gradingId });
    assert.equal(cancelReq.ok, true);

    const reconciledCancel = unwrap(await h.piJudge.reconcileStale({ gradingId: g3.gradingId }));
    assert.equal(reconciledCancel.status, "reconciled");
    assert.equal(reconciledCancel.gradingStatus, "cancelled");

    const g3Rec = unwrap(await h.grading.getGrading(g3.gradingId));
    assert.equal(g3Rec.status, "cancelled");
    assert.equal(g3Rec.lateRecords.length, 0);
    assert.deepEqual(gradingViolations(g3Rec), []);
    const g3Execs = await h.units.run("read", r => r.executions.listByOwner({ type: "grading_record", id: g3.gradingId }));
    assert.equal(g3Execs[0]!.stage, "cancelled");
    assert.deepEqual(executionViolations(g3Execs[0]!), []);
  } finally {
    await h.close();
  }
});

test("cancel mid-run settles AgentExecution and GradingRecord to cancelled with zero spurious lateRecords", async () => {
  let enterExec!: () => void;
  const entered = new Promise<void>(resolve => { enterExec = resolve; });
  let releaseExec!: () => void;
  const canExit = new Promise<void>(resolve => { releaseExec = resolve; });

  const executor: PiJudgePort = {
    async runTextNoTools() {
      enterExec();
      await canExit;
      return fakeResult("text-no-tools", JSON.stringify({
        findings: [{ criterionId: "c1", independent: "satisfied", rationale: "late result", evidence: [] }],
      }));
    },
    async runContainerReadonly() { throw new Error("unexpected"); },
  };

  const h = await makeHarness(executor);
  try {
    const task = await h.seedTask({
      kind: "working",
      schemaVersion: 1,
      summary: "Cancel mid-run test",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      criteria: [{ id: "c1", statement: "Valid" }],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "ok" }] }],
    });
    const gate = unwrap(await h.grading.requestGate({ requestId: "req-cancel-mid", taskRunId: run.runId, grader: "builtin-pi-judge" }));

    const runPromise = h.piJudge.run({ gradingId: gate.gradingId });
    await entered;

    const cancelled = await h.grading.cancel({ requestId: "req-do-cancel", gradingId: gate.gradingId });
    assert.equal(cancelled.ok, true);

    releaseExec();
    const res = unwrap(await runPromise);
    assert.equal(res.status, "cancelled");
    assert.equal(res.grade, undefined);
    assert.equal(res.fault, undefined);

    const gRec = unwrap(await h.grading.getGrading(gate.gradingId));
    assert.equal(gRec.status, "cancelled");
    assert.equal(gRec.lateRecords.length, 0, "must not record spurious lateRecords on cancellation");
    assert.deepEqual(gradingViolations(gRec), []);

    const execs = await h.units.run("read", r => r.executions.listByOwner({ type: "grading_record", id: gate.gradingId }));
    assert.equal(execs.length, 1);
    assert.equal(execs[0]!.stage, "cancelled");
    assert.deepEqual(executionViolations(execs[0]!), []);
  } finally {
    await h.close();
  }
});

test("inspectWorkIntegrity detects missing/corrupted gate-blind and evaluator-output blobs", async () => {
  const executor: PiJudgePort = {
    async runTextNoTools() {
      return fakeResult("text-no-tools", JSON.stringify({
        findings: [{ criterionId: "c1", independent: "satisfied", rationale: "All good", evidence: ["answer.md"] }],
      }));
    },
    async runContainerReadonly() { throw new Error("unexpected"); },
  };

  const h = await makeHarness(executor);
  try {
    const task = await h.seedTask({
      kind: "working",
      schemaVersion: 1,
      summary: "Integrity test",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      criteria: [{ id: "c1", statement: "Valid" }],
    });
    const run = await h.seedDeliveredRun({
      taskRef: task.taskRef,
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "good answer" }] }],
    });
    const gate = unwrap(await h.grading.requestGate({ requestId: "req-integrity", taskRunId: run.runId, grader: "builtin-pi-judge" }));

    const res = await h.piJudge.run({ gradingId: gate.gradingId });
    assert.equal(res.ok, true);

    // 1. Clean ledger passes integrity
    const clean = await h.store.inspectIntegrity();
    assert.equal(clean.report.valid, true, JSON.stringify(clean.report.issues));

    // 2. Delete output blob referenced by gate-blind & evaluator-output intents -> integrity MUST fail on work_intents!
    const intents = await h.units.run("read", async r => ({
      blind: await r.intents.listForSubject("gate-blind", "grading_record", gate.gradingId),
      evalOut: await r.intents.listForSubject("evaluator-output", "grading_record", gate.gradingId),
    }));
    assert.equal(intents.blind.length, 1);
    assert.equal(intents.evalOut.length, 1);
    const outDigest = (intents.blind[0]!.payload as { output: { digest: string } }).output.digest;

    await h.store.transaction(true, async client => {
      await client.run("DELETE FROM work_evidence_chunks WHERE digest = ?", [outDigest]);
      await client.run("DELETE FROM work_evidence WHERE digest = ?", [outDigest]);
    });

    const broken = await h.store.inspectIntegrity();
    assert.equal(broken.report.valid, false);
    const intentIssues = broken.report.issues.filter(i => i.resource_type === "work_intents");
    assert.ok(intentIssues.length >= 2, `expected integrity issues on both gate-blind and evaluator-output intents, got: ${JSON.stringify(broken.report.issues)}`);
  } finally {
    await h.close();
  }
});
