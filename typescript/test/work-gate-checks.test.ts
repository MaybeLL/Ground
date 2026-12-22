import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  acceptExecution,
  acceptanceOf,
  beginExecution,
  checksDigest,
  claimRunner,
  createDefinition,
  createGrading,
  createTaskRun,
  executionViolations,
  gateSubjectOf,
  gradingViolations,
  prepareExecution,
  publishRevision,
  refOf,
  registerAgentEvaluator,
  start,
  submitManifest,
  type DeliveryItem,
  type OciEnvironmentContent,
  type TaskContent,
  type VerificationCommand,
} from "../src/work/domain/index.js";
import type {
  PiJudgeChecksRequest,
  PiJudgeChecksResult,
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
  resolveJudgeIsolation,
  sanitizeCheckEnvironment,
} from "../src/work/application/pi-judge.js";
import { RuleDefinitions } from "../src/work/application/rule-definitions.js";
import { TaskDefinitions } from "../src/work/application/task-definitions.js";
import { TaskExecution } from "../src/work/application/task-execution.js";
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

function fakeJudgeResult(
  isolation: "text-no-tools" | "container-readonly",
  finalMessage: string,
  overrides: Partial<PiJudgeExecutionResult> = {},
): PiJudgeExecutionResult {
  return {
    isolation,
    containerIsolation: isolation === "container-readonly" ? "shared-kernel" : undefined,
    runtimeBackend: isolation === "container-readonly" ? "docker" : undefined,
    exitCode: 0,
    providerFailed: false,
    finalMessage,
    rawStdout: Buffer.from(`{"type":"message_end","text":${JSON.stringify(finalMessage)}}\n`, "utf8"),
    rawStderr: Buffer.alloc(0),
    normalizedEventsJsonl: Buffer.from(`{"type":"message_end"}\n`, "utf8"),
    metrics: {
      wallDurationMs: 100,
      usageCoverage: "complete",
      reportedTurns: 1,
      inputTokens: 120,
      outputTokens: 40,
      totalTokens: 160,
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
  let clockMs = Date.parse("2026-12-18T08:00:00.000Z");
  const now = () => { clockMs += 1000; return new Date(clockMs).toISOString(); };
  const newId = () => `id-${++seq}`;
  const ctx = { units, hash, hashBytes, now, newId };
  const tasks = new TaskDefinitions({ units, clock: { now }, ids: { next: newId }, hash });
  const execution = new TaskExecution({
    units,
    clock: { now },
    ids: { next: newId },
    receipts: { check: async () => "accepted" },
    hash,
  });
  const grading = new Grading({ units, clock: { now }, ids: { next: newId }, hash });
  const artifacts = new Artifacts(ctx);
  const rules = new RuleDefinitions(ctx);
  const piJudge = new PiJudgeService({ ctx, executor, ledgerId: async () => "ledger-checks-test" });

  async function seedOciEnvironment(content: OciEnvironmentContent, name = "oci-env") {
    return units.run("write", async r => {
      const defId = newId();
      const revId = newId();
      const at = now();
      const created = createDefinition({ id: defId, kind: "environment", name, at });
      if (!created.ok) throw new Error(created.error.message);
      const published = publishRevision(
        created.value.state,
        { revisionId: revId, expectedSeq: 0, content: content as unknown as import("../src/work/domain/index.js").JsonValue, at },
        hash,
      );
      if (!published.ok) throw new Error(published.error.message);
      await r.definitions.create(created.value.state);
      await r.definitions.save(published.value.state, created.value.state.version);
      await r.definitions.addRevision(published.value.outcome);
      return refOf(published.value.outcome);
    });
  }

  async function seedTaskAndDeliveredRun(opts: {
    kind?: "coding" | "working";
    outputs?: TaskContent["outputs"];
    verificationCommands?: VerificationCommand[];
    environmentDefinitionId?: string;
    environmentRevisionId?: string;
    artifactsToSave?: { slot: string; files: { path: string; text: string }[] }[];
    candidateCommit?: string;
  }) {
    const published = unwrap(
      await tasks.createTask({
        requestId: newId(),
        name: "checks-task",
        kind: opts.kind ?? "coding",
        ...(opts.outputs ? { outputs: [...opts.outputs] } : {}),
        ...(opts.verificationCommands ? { verificationCommands: opts.verificationCommands } : {}),
        ...(opts.environmentDefinitionId ? { environmentDefinitionId: opts.environmentDefinitionId } : {}),
        summary: "Implement feature with deterministic verification checks",
        criteria: [{ statement: "All automated checks and semantic requirements pass" }],
      }),
    );

    const started = unwrap(
      await execution.startWork({
        requestId: newId(),
        taskDefinitionId: published.taskId,
        taskRevisionId: published.revisionId,
        ...(opts.environmentRevisionId ? { environmentRevisionId: opts.environmentRevisionId } : {}),
        workerMode: "none",
      }),
    );

    const items: DeliveryItem[] = [];
    if (opts.candidateCommit) {
      const deliveryId = `d-${started.runId}-${opts.candidateCommit.slice(0, 12)}`;
      items.push({
        type: "candidate",
        id: deliveryId,
        receipt: encodeGitReceipt(opts.candidateCommit, deliveryId),
      });
    }
    for (const art of opts.artifactsToSave ?? []) {
      const saved = unwrap(
        await artifacts.save(
          { requestId: newId(), runId: started.runId, slot: art.slot },
          art.files.map(f => ({ path: f.path, source: utf8Source(f.text) })),
        ),
      );
      items.push({ type: "artifact", id: saved.id, receipt: saved.receipt });
    }

    unwrap(
      await execution.submit({
        requestId: newId(),
        runId: started.runId,
        items,
      }),
    );

    const runView = unwrap(await execution.getRun(started.runId));
    assert.equal(runView.run.status, "delivered");
    assert.ok(runView.run.manifest);

    return {
      taskId: published.taskId,
      revisionId: published.revisionId,
      criterionId: published.criteria[0]!.id,
      workId: started.workId,
      runId: started.runId,
      manifestDigest: runView.run.manifest.digest,
    };
  }

  return {
    store,
    units,
    ctx,
    tasks,
    execution,
    grading,
    artifacts,
    rules,
    piJudge,
    now,
    newId,
    seedOciEnvironment,
    seedTaskAndDeliveredRun,
    close,
  };
}

test("TaskDefinitions createTask & reviseTask handle verificationCommands inheritance, clearing, validation, and order-sensitive checksDigest", async () => {
  const noopPort: PiJudgePort = {
    async runTextNoTools() { throw new Error("unused"); },
    async runContainerReadonly() { throw new Error("unused"); },
  };
  const h = await makeHarness(noopPort);
  try {
    const cmds: VerificationCommand[] = [
      { id: "lint", argv: ["npm", "run", "lint"], workdir: "packages/app", timeoutMs: 30_000 },
      { id: "unit", argv: ["npm", "test"], timeoutMs: 60_000 },
    ];
    const created = unwrap(
      await h.tasks.createTask({
        requestId: h.newId(),
        summary: "Task with checks",
        criteria: [{ statement: "Code works" }],
        verificationCommands: cmds,
      }),
    );
    const v1 = unwrap(await h.tasks.getTask(created.taskId, 1));
    assert.deepEqual((v1.revision?.content as { verificationCommands?: VerificationCommand[] }).verificationCommands, cmds);

    // Revise without specifying verificationCommands -> inherits v1's commands
    unwrap(
      await h.tasks.reviseTask({
        requestId: h.newId(),
        taskId: created.taskId,
        expectedSeq: 1,
        summary: "Task with checks (revised summary)",
        criteria: [{ id: created.criteria[0]!.id, statement: "Code works" }],
      }),
    );
    const v2 = unwrap(await h.tasks.getTask(created.taskId, 2));
    assert.deepEqual((v2.revision?.content as { verificationCommands?: VerificationCommand[] }).verificationCommands, cmds);

    // Revise with verificationCommands: [] -> explicitly clears inherited commands (field omitted)
    unwrap(
      await h.tasks.reviseTask({
        requestId: h.newId(),
        taskId: created.taskId,
        expectedSeq: 2,
        summary: "Task with checks cleared",
        criteria: [{ id: created.criteria[0]!.id, statement: "Code works" }],
        verificationCommands: [],
      }),
    );
    const v3 = unwrap(await h.tasks.getTask(created.taskId, 3));
    assert.equal("verificationCommands" in (v3.revision?.content as Record<string, unknown>), false);

    // Validation rejections
    const badTraversal = await h.tasks.createTask({
      requestId: h.newId(),
      summary: "Bad workdir traversal",
      criteria: [{ statement: "c" }],
      verificationCommands: [{ id: "bad", argv: ["ls"], workdir: "../escape" }],
    });
    assert.equal(badTraversal.ok, false);
    assert.equal(badTraversal.error.code, "invalid");

    const badAbs = await h.tasks.createTask({
      requestId: h.newId(),
      summary: "Bad abs workdir",
      criteria: [{ statement: "c" }],
      verificationCommands: [{ id: "bad", argv: ["ls"], workdir: "/etc" }],
    });
    assert.equal(badAbs.ok, false);
    assert.equal(badAbs.error.code, "invalid");

    const badTimeout = await h.tasks.createTask({
      requestId: h.newId(),
      summary: "Bad timeout",
      criteria: [{ statement: "c" }],
      verificationCommands: [{ id: "bad", argv: ["ls"], timeoutMs: 500 }],
    });
    assert.equal(badTimeout.ok, false);
    assert.equal(badTimeout.error.code, "invalid");

    const dupIds = await h.tasks.createTask({
      requestId: h.newId(),
      summary: "Duplicate IDs",
      criteria: [{ statement: "c" }],
      verificationCommands: [
        { id: "dup", argv: ["echo", "1"] },
        { id: "dup", argv: ["echo", "2"] },
      ],
    });
    assert.equal(dupIds.ok, false);
    assert.equal(dupIds.error.code, "invalid");

    const tooMany = await h.tasks.createTask({
      requestId: h.newId(),
      summary: "Too many commands",
      criteria: [{ statement: "c" }],
      verificationCommands: Array.from({ length: 33 }, (_, i) => ({ id: `c-${i}`, argv: ["true"] })),
    });
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.error.code, "invalid");

    // Order sensitivity of checksDigest
    const d1 = checksDigest({ verificationCommands: [cmds[0]!, cmds[1]!] }, hash);
    const d2 = checksDigest({ verificationCommands: [cmds[1]!, cmds[0]!] }, hash);
    assert.equal(d1.ok, true);
    assert.equal(d2.ok, true);
    assert.notEqual(d1.value, d2.value);
  } finally {
    await h.close();
  }
});

test("requestGate rejects non-Pi-Judge gates on tasks with verificationCommands, and external evaluator registration/submission are forbidden", async () => {
  const noopPort: PiJudgePort = {
    async runTextNoTools() { throw new Error("unused"); },
    async runContainerReadonly() { throw new Error("unused"); },
  };
  const h = await makeHarness(noopPort);
  try {
    const seeded = await h.seedTaskAndDeliveredRun({
      candidateCommit: "1".repeat(40),
      verificationCommands: [{ id: "unit", argv: ["npm", "test"] }],
    });

    // External/default gate (omitted grader) must fail fast
    const nonPiGate = await h.grading.requestGate({
      requestId: h.newId(),
      taskRunId: seeded.runId,
    });
    assert.equal(nonPiGate.ok, false);
    assert.equal(nonPiGate.error.code, "invalid");
    assert.match(nonPiGate.error.message, /verificationCommands/i);

    // Built-in Pi Judge gate succeeds and populates checksDigest + expectedChecks on GateBinding
    const gate = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: "builtin-pi-judge",
      }),
    );
    const record = unwrap(await h.grading.getGrading(gate.gradingId));
    assert.ok(record.binding?.checksDigest);
    assert.deepEqual(record.binding?.expectedChecks, ["unit"]);

    // Attempting to drive via external evaluator or submitGrade must be forbidden
    const extReg = await h.grading.registerExternalEvaluator({
      requestId: h.newId(),
      gradingId: gate.gradingId,
      agent: { id: "rogue-ext" },
    });
    assert.equal(extReg.ok, false);
    assert.equal(extReg.error.code, "forbidden");

    const extSubmit = await h.grading.submitGrade({
      requestId: h.newId(),
      gradingId: gate.gradingId,
      sessionId: h.newId(),
      grade: {
        form: "criteria",
        items: [{
          criterionId: seeded.criterionId,
          independent: "satisfied",
          reconciliation: "not_determined",
          final: "satisfied",
          rationale: "fake",
          evidence: [],
        }],
      },
    });
    assert.equal(extSubmit.ok, false);
    assert.equal(extSubmit.error.code, "forbidden");

    // Defense-in-depth: even if a grading record in storage has a non-Pi-Judge grader revision
    // but its binding declares checksDigest, registerExternalEvaluator & submitGrade STILL forbid it.
    const manualGradingId = h.newId();
    await h.units.run("write", async r => {
      const defId = h.newId();
      const revId = h.newId();
      const at = h.now();
      const def = createDefinition({ id: defId, kind: "grader", name: "custom-agent-grader", at });
      if (!def.ok) throw new Error(def.error.message);
      const pub = publishRevision(
        def.value.state,
        { revisionId: revId, expectedSeq: 0, content: { strategy: "agent", scale: { form: "criteria" } }, at },
        hash,
      );
      if (!pub.ok) throw new Error(pub.error.message);
      await r.definitions.create(def.value.state);
      await r.definitions.save(pub.value.state, def.value.state.version);
      await r.definitions.addRevision(pub.value.outcome);
      const customGraderRef = refOf(pub.value.outcome);

      const created = createGrading({
        id: manualGradingId,
        purpose: "gate",
        origin: { type: "gate", taskRunId: seeded.runId },
        requestSeq: 99,
        targets: record.targets,
        graderRevision: customGraderRef,
        grader: { strategy: "agent", scale: { form: "criteria" } },
        materials: [],
        binding: { ...record.binding!, graderRevision: customGraderRef },
        at,
      });
      if (!created.ok) throw new Error(created.error.message);
      await r.gradings.create(created.value.state);
    });

    const bypassReg = await h.grading.registerExternalEvaluator({
      requestId: h.newId(),
      gradingId: manualGradingId,
      agent: { id: "rogue-ext" },
    });
    assert.equal(bypassReg.ok, false);
    assert.equal(bypassReg.error.code, "forbidden");

    const bypassSubmit = await h.grading.submitGrade({
      requestId: h.newId(),
      gradingId: manualGradingId,
      sessionId: h.newId(),
      grade: {
        form: "criteria",
        items: [{
          criterionId: seeded.criterionId,
          independent: "satisfied",
          reconciliation: "not_determined",
          final: "satisfied",
          rationale: "bypass",
          evidence: [],
        }],
      },
    });
    assert.equal(bypassSubmit.ok, false);
    assert.equal(bypassSubmit.error.code, "forbidden");
  } finally {
    await h.close();
  }
});

test("all checks pass + Pi Judge satisfied -> accepted, GradingRecord.checks persisted with CommandOutputRef, integrity passes", async () => {
  const checksCalls: PiJudgeChecksRequest[] = [];
  const containerCalls: PiJudgeContainerRequest[] = [];
  let criterionIdRef = "";

  const executor: PiJudgePort = {
    async runTextNoTools() { throw new Error("expected container-readonly"); },
    async runVerificationChecks(req): Promise<PiJudgeChecksResult> {
      checksCalls.push(req);
      return {
        runtimeBackend: "docker",
        containerIsolation: "shared-kernel",
        results: req.commands.map(cmd => ({
          id: cmd.id,
          argv: cmd.argv,
          ...(cmd.workdir ? { workdir: cmd.workdir } : {}),
          exitCode: 0,
          timedOut: false,
          durationMs: 42,
          stdout: Buffer.from(`OK:${cmd.id}\n`, "utf8"),
          stderr: Buffer.alloc(0),
          stdoutObservedBytes: `OK:${cmd.id}\n`.length,
          stderrObservedBytes: 0,
          stdoutComplete: true,
          stderrComplete: true,
        })),
      };
    },
    async runContainerReadonly(req): Promise<PiJudgeExecutionResult> {
      containerCalls.push(req);
      return fakeJudgeResult(
        "container-readonly",
        JSON.stringify({
          findings: [{
            criterionId: criterionIdRef,
            independent: "satisfied",
            rationale: "Code and deterministic checks all passed.",
            evidence: ["/grounds-grader/checks/report.json"],
          }],
        }),
      );
    },
  };

  const h = await makeHarness(executor);
  try {
    // Also verify resolveJudgeIsolation upgrades auto to container-readonly for working final-message tasks with verificationCommands
    assert.equal(
      resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message", hasVerificationCommands: true }),
      "container-readonly",
    );

    const seeded = await h.seedTaskAndDeliveredRun({
      kind: "working",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "final answer" }] }],
      verificationCommands: [
        { id: "check-fmt", argv: ["echo", "fmt-ok"] },
        { id: "check-test", argv: ["echo", "test-ok"] },
      ],
    });
    criterionIdRef = seeded.criterionId;

    const gate = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: "builtin-pi-judge",
      }),
    );

    const ran = unwrap(await h.piJudge.run({ gradingId: gate.gradingId }));
    assert.equal(ran.status, "completed");
    assert.equal(ran.isolation, "container-readonly");
    assert.equal(checksCalls.length, 1);
    assert.equal(containerCalls.length, 1);

    // Check sandboxId naming and read-only report + previews mounted into Phase 1 graderMaterials
    assert.equal(checksCalls[0]!.sandboxId, `${containerCalls[0]!.sandboxId}-checks`);
    assert.equal(checksCalls[0]!.environment.network.mode, "disabled");
    const paths = containerCalls[0]!.graderMaterials.map(m => m.path);
    assert.ok(paths.includes("checks/report.json"));
    assert.ok(paths.includes("checks/check-fmt.stdout.txt"));
    assert.ok(paths.includes("checks/check-fmt.stderr.txt"));
    assert.ok(paths.includes("checks/check-test.stdout.txt"));
    assert.ok(paths.includes("checks/check-test.stderr.txt"));

    // Verify stored GradingRecord + AgentExecution invariants
    const stored = unwrap(await h.grading.getGrading(gate.gradingId));
    assert.deepEqual(gradingViolations(stored), []);
    assert.equal(stored.checks?.length, 2);
    assert.equal(stored.checks![0]!.status, "passed");
    assert.equal(stored.checks![0]!.exitCode, 0);
    assert.equal(stored.checks![0]!.stdout?.complete, true);
    assert.equal(stored.checks![0]!.stdout?.byteLength, "OK:check-fmt\n".length);
    assert.equal(stored.checks![0]!.runtimeBackend, "docker");
    assert.equal(stored.checks![0]!.containerIsolation, "shared-kernel");

    assert.equal(stored.evaluator?.kind, "agent");
    const exec = await h.units.run("read", r => r.executions.get(stored.evaluator!.kind === "agent" ? stored.evaluator!.executionId : ""));
    assert.ok(exec);
    assert.equal(exec.stage, "succeeded");
    assert.deepEqual(executionViolations(exec), []);

    // Verify TaskExecution acceptance & work conclusion read via authoritative gateSubjectOf
    const runView = unwrap(await h.execution.getRun(seeded.runId));
    assert.equal(runView.acceptance, "accepted");
    const workView = unwrap(await h.execution.getWork(seeded.workId));
    assert.equal(workView.conclusion, "accepted");

    // Integrity check must pass cleanly
    const integrity = await h.store.inspectIntegrity();
    assert.equal(integrity.report.valid, true, JSON.stringify(integrity.report.issues));
  } finally {
    await h.close();
  }
});

test("failed check (exitCode: 1) + Pi Judge all satisfied -> domain acceptanceOf HARD-REJECTS while preserving verdicts and check report", async () => {
  const containerCalls: PiJudgeContainerRequest[] = [];
  let criterionIdRef = "";

  const executor: PiJudgePort = {
    async runTextNoTools() { throw new Error("unused"); },
    async runVerificationChecks(req): Promise<PiJudgeChecksResult> {
      return {
        runtimeBackend: "docker",
        containerIsolation: "shared-kernel",
        results: [
          {
            id: req.commands[0]!.id,
            argv: req.commands[0]!.argv,
            exitCode: 0,
            timedOut: false,
            durationMs: 10,
            stdout: Buffer.from("lint passed\n", "utf8"),
            stderr: Buffer.alloc(0),
            stdoutObservedBytes: 12,
            stderrObservedBytes: 0,
            stdoutComplete: true,
            stderrComplete: true,
          },
          {
            id: req.commands[1]!.id,
            argv: req.commands[1]!.argv,
            exitCode: 1,
            timedOut: false,
            durationMs: 25,
            stdout: Buffer.from("FAIL src/math.test.ts\n", "utf8"),
            stderr: Buffer.from("AssertionError: expected 4, got 5\n", "utf8"),
            stdoutObservedBytes: 22,
            stderrObservedBytes: 34,
            stdoutComplete: true,
            stderrComplete: true,
          },
        ],
      };
    },
    async runContainerReadonly(req): Promise<PiJudgeExecutionResult> {
      containerCalls.push(req);
      // Hallucinating Pi Judge marks every criterion satisfied despite failed check!
      return fakeJudgeResult(
        "container-readonly",
        JSON.stringify({
          findings: [{
            criterionId: criterionIdRef,
            independent: "satisfied",
            rationale: "Looks great to me!",
            evidence: ["hallucinated"],
          }],
        }),
      );
    },
  };

  const h = await makeHarness(executor);
  try {
    const seeded = await h.seedTaskAndDeliveredRun({
      candidateCommit: "2".repeat(40),
      verificationCommands: [
        { id: "lint", argv: ["npm", "run", "lint"] },
        { id: "test", argv: ["npm", "test"] },
      ],
    });
    criterionIdRef = seeded.criterionId;

    const gate = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: "builtin-pi-judge",
      }),
    );

    const ran = unwrap(await h.piJudge.run({ gradingId: gate.gradingId }));
    assert.equal(ran.status, "completed");

    // Check report was passed read-only to Pi Judge
    const reportEntry = containerCalls[0]!.graderMaterials.find(m => m.path === "checks/report.json");
    assert.ok(reportEntry);
    const report = JSON.parse(Buffer.from(reportEntry.bytes).toString("utf8")) as {
      allPassed: boolean;
      checks: Array<{ id: string; status: string; exitCode: number }>;
    };
    assert.equal(report.allPassed, false);
    assert.equal(report.checks[1]!.id, "test");
    assert.equal(report.checks[1]!.status, "failed");
    assert.equal(report.checks[1]!.exitCode, 1);

    // Stored grading preserves full criteria verdicts AND failed check
    const stored = unwrap(await h.grading.getGrading(gate.gradingId));
    assert.equal(stored.grade?.form, "criteria");
    assert.equal(stored.grade?.form === "criteria" ? stored.grade.items[0]!.final : undefined, "satisfied");
    assert.equal(stored.checks?.find(c => c.id === "test")?.status, "failed");

    // Domain acceptanceOf AND TaskExecution MUST HARD-REJECT
    const taskView = unwrap(await h.tasks.getTask(seeded.taskId));
    const subject = gateSubjectOf(
      seeded.revisionId,
      taskView.revision!.content as unknown as TaskContent,
      seeded.manifestDigest,
      hash,
    );
    assert.equal(subject.ok, true);
    assert.equal(acceptanceOf([stored], subject.value).conclusion, "rejected");

    const runView = unwrap(await h.execution.getRun(seeded.runId));
    assert.equal(runView.acceptance, "rejected");
    const workView = unwrap(await h.execution.getWork(seeded.workId));
    assert.equal(workView.conclusion, "rejected");
  } finally {
    await h.close();
  }
});

test("explicit text-no-tools Pi Judge grader inlines compact deterministicChecks summary into blindPrompt", async () => {
  const textCalls: PiJudgeTextRequest[] = [];
  let criterionIdRef = "";

  const executor: PiJudgePort = {
    async runVerificationChecks(req): Promise<PiJudgeChecksResult> {
      return {
        runtimeBackend: "docker",
        containerIsolation: "shared-kernel",
        results: req.commands.map(cmd => ({
          id: cmd.id,
          argv: cmd.argv,
          exitCode: 0,
          timedOut: false,
          durationMs: 15,
          stdout: Buffer.from("inline-ok", "utf8"),
          stderr: Buffer.alloc(0),
          stdoutObservedBytes: 9,
          stderrObservedBytes: 0,
          stdoutComplete: true,
          stderrComplete: true,
        })),
      };
    },
    async runTextNoTools(req): Promise<PiJudgeExecutionResult> {
      textCalls.push(req);
      return fakeJudgeResult(
        "text-no-tools",
        JSON.stringify({
          findings: [{
            criterionId: criterionIdRef,
            independent: "satisfied",
            rationale: "Checked inline report.",
            evidence: ["inline-ok"],
          }],
        }),
      );
    },
    async runContainerReadonly() { throw new Error("expected text-no-tools"); },
  };

  const h = await makeHarness(executor);
  try {
    const publishedGrader = unwrap(
      await h.rules.publishBuiltinPiJudge({
        requestId: h.newId(),
        name: "text-only-judge",
        expectedSeq: 0,
        scale: { form: "criteria" },
        rubric: "Judge strictly",
        isolation: "text-no-tools",
      }),
    );

    const seeded = await h.seedTaskAndDeliveredRun({
      kind: "working",
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      artifactsToSave: [{ slot: "answer", files: [{ path: "answer.md", text: "answer text" }] }],
      verificationCommands: [{ id: "verify-answer", argv: ["echo", "inline-ok"] }],
    });
    criterionIdRef = seeded.criterionId;

    const gate = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: { definitionId: publishedGrader.graderId, revisionId: publishedGrader.revisionId },
      }),
    );

    const ran = unwrap(await h.piJudge.run({ gradingId: gate.gradingId }));
    assert.equal(ran.status, "completed");
    assert.equal(ran.isolation, "text-no-tools");
    assert.equal(textCalls.length, 1);

    const promptObj = JSON.parse(textCalls[0]!.prompt) as {
      deterministicChecks?: Array<{ id: string; status: string; stdoutPreview?: string }>;
    };
    assert.equal(promptObj.deterministicChecks?.length, 1);
    assert.equal(promptObj.deterministicChecks![0]!.id, "verify-answer");
    assert.equal(promptObj.deterministicChecks![0]!.status, "passed");
    assert.equal(promptObj.deterministicChecks![0]!.stdoutPreview, "inline-ok");
  } finally {
    await h.close();
  }
});

test("check timeout (even with exitCode: 137) or infraError -> immediately grader_fault WITHOUT calling Pi Judge", async () => {
  for (const mode of ["timeout", "infraError"] as const) {
    let judgeCalls = 0;
    const executor: PiJudgePort = {
      async runVerificationChecks(req): Promise<PiJudgeChecksResult> {
        return {
          runtimeBackend: "docker",
          containerIsolation: "shared-kernel",
          results: [
            {
              id: req.commands[0]!.id,
              argv: req.commands[0]!.argv,
              exitCode: 0,
              timedOut: false,
              durationMs: 10,
              stdout: Buffer.from("step-1-ok", "utf8"),
              stderr: Buffer.alloc(0),
              stdoutObservedBytes: 9,
              stderrObservedBytes: 0,
              stdoutComplete: true,
              stderrComplete: true,
            },
            mode === "timeout"
              ? {
                  id: req.commands[1]!.id,
                  argv: req.commands[1]!.argv,
                  exitCode: 137, // SIGKILL exit code must NEVER be treated as trustworthy when timedOut: true
                  timedOut: true,
                  durationMs: 5000,
                  stdout: Buffer.alloc(0),
                  stderr: Buffer.from("killed", "utf8"),
                  stdoutObservedBytes: 0,
                  stderrObservedBytes: 6,
                  stdoutComplete: false,
                  stderrComplete: false,
                }
              : {
                  id: req.commands[1]!.id,
                  argv: req.commands[1]!.argv,
                  timedOut: false,
                  infraError: "container OOM killed by daemon",
                  durationMs: 200,
                  stdout: Buffer.alloc(0),
                  stderr: Buffer.alloc(0),
                  stdoutObservedBytes: 0,
                  stderrObservedBytes: 0,
                  stdoutComplete: false,
                  stderrComplete: false,
                },
          ],
        };
      },
      async runTextNoTools() { judgeCalls += 1; throw new Error("should not call Pi Judge"); },
      async runContainerReadonly() { judgeCalls += 1; throw new Error("should not call Pi Judge"); },
    };

    const h = await makeHarness(executor);
    try {
      const seeded = await h.seedTaskAndDeliveredRun({
        candidateCommit: "3".repeat(40),
        verificationCommands: [
          { id: "step-1", argv: ["echo", "ok"] },
          { id: "step-2", argv: ["sleep", "999"] },
        ],
      });
      const gate = unwrap(
        await h.grading.requestGate({
          requestId: h.newId(),
          taskRunId: seeded.runId,
          grader: "builtin-pi-judge",
        }),
      );

      const ran = unwrap(await h.piJudge.run({ gradingId: gate.gradingId }));
      assert.equal(ran.status, "grader_fault");
      assert.equal(judgeCalls, 0, `Pi Judge must NOT be invoked on ${mode}`);
      assert.match(ran.fault ?? "", mode === "timeout" ? /timed out/i : /infrastructure error/i);

      const stored = unwrap(await h.grading.getGrading(gate.gradingId));
      assert.equal(stored.status, "grader_fault");
      assert.deepEqual(gradingViolations(stored), []);
      // Partial trustworthy diagnostic check from step-1 is preserved
      assert.equal(stored.checks?.length, 1);
      assert.equal(stored.checks![0]!.id, "step-1");

      const exec = await h.units.run("read", r => r.executions.get(stored.evaluator!.kind === "agent" ? stored.evaluator!.executionId : ""));
      assert.ok(exec);
      assert.equal(exec.stage, "failed");
      assert.equal(exec.stop, "verified");
      assert.deepEqual(executionViolations(exec), []);

      const integrity = await h.store.inspectIntegrity();
      assert.equal(integrity.report.valid, true, JSON.stringify(integrity.report.issues));
    } finally {
      await h.close();
    }
  }
});

test("missing runVerificationChecks on PiJudgePort -> fail-closed grader_fault, never vacuously passes", async () => {
  let judgeCalls = 0;
  const executor: PiJudgePort = {
    async runTextNoTools() { judgeCalls += 1; throw new Error("should not call Pi Judge"); },
    async runContainerReadonly() { judgeCalls += 1; throw new Error("should not call Pi Judge"); },
    // runVerificationChecks intentionally omitted
  };

  const h = await makeHarness(executor);
  try {
    const seeded = await h.seedTaskAndDeliveredRun({
      candidateCommit: "4".repeat(40),
      verificationCommands: [{ id: "unit", argv: ["npm", "test"] }],
    });
    const gate = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: "builtin-pi-judge",
      }),
    );

    const ran = unwrap(await h.piJudge.run({ gradingId: gate.gradingId }));
    assert.equal(ran.status, "grader_fault");
    assert.equal(judgeCalls, 0);
    assert.match(ran.fault ?? "", /does not support deterministic verification checks/i);

    const stored = unwrap(await h.grading.getGrading(gate.gradingId));
    assert.equal(stored.status, "grader_fault");
    assert.deepEqual(gradingViolations(stored), []);

    // Acceptance remains pending (never vacuously accepted)
    const runView = unwrap(await h.execution.getRun(seeded.runId));
    assert.equal(runView.acceptance, "pending");
  } finally {
    await h.close();
  }
});

test("sanitizeCheckEnvironment strips secretSlots and forces disabled network; check env precedence & host policy rejection work", async () => {
  const dirty: OciEnvironmentContent = {
    format: "grounds.oci/v1",
    image: "node:22-bookworm",
    workdir: "/workspace",
    cpus: 2,
    memoryMib: 2048,
    network: { mode: "allowlist", allowHosts: ["registry.npmjs.org"] },
    secretSlots: [{ name: "api-key", envVar: "API_KEY", allowedHosts: ["api.example.com"] }],
  };
  const sanitized = sanitizeCheckEnvironment(dirty);
  assert.equal("secretSlots" in sanitized, false);
  assert.deepEqual(sanitized.network, { mode: "disabled" });
  assert.equal(sanitized.image, "node:22-bookworm");
  assert.equal(sanitized.cpus, 2);

  const checksCalls: PiJudgeChecksRequest[] = [];
  let criterionIdRef = "";
  const executor: PiJudgePort = {
    async runTextNoTools() { throw new Error("unused"); },
    async runVerificationChecks(req): Promise<PiJudgeChecksResult> {
      checksCalls.push(req);
      return {
        runtimeBackend: "docker",
        containerIsolation: "shared-kernel",
        results: req.commands.map(cmd => ({
          id: cmd.id,
          argv: cmd.argv,
          exitCode: 0,
          timedOut: false,
          durationMs: 5,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          stdoutObservedBytes: 0,
          stderrObservedBytes: 0,
          stdoutComplete: true,
          stderrComplete: true,
        })),
      };
    },
    async runContainerReadonly() {
      return fakeJudgeResult(
        "container-readonly",
        JSON.stringify({
          findings: [{
            criterionId: criterionIdRef,
            independent: "satisfied",
            rationale: "ok",
            evidence: [],
          }],
        }),
      );
    },
  };

  const h = await makeHarness(executor);
  try {
    const runEnvRef = await h.seedOciEnvironment(dirty, "run-env");
    const seeded = await h.seedTaskAndDeliveredRun({
      candidateCommit: "5".repeat(40),
      environmentDefinitionId: runEnvRef.definitionId,
      environmentRevisionId: runEnvRef.revisionId,
      verificationCommands: [{ id: "unit", argv: ["node", "-v"] }],
    });
    criterionIdRef = seeded.criterionId;

    const gate = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: "builtin-pi-judge",
      }),
    );

    // runtimePolicy: "host" must be rejected immediately before registering evaluator
    const hostRejected = await h.piJudge.run({ gradingId: gate.gradingId, runtimePolicy: "host" });
    assert.equal(hostRejected.ok, false);
    assert.equal(hostRejected.error.code, "unsupported");
    assert.match(hostRejected.error.message, /cannot run on host runtime/i);
    assert.equal(checksCalls.length, 0);

    // Still active (no evaluator registered) so retrying without host succeeds and inherits sanitized run OCI env
    const ran = unwrap(await h.piJudge.run({ gradingId: gate.gradingId }));
    assert.equal(ran.status, "completed");
    assert.equal(checksCalls.length, 1);
    assert.equal(checksCalls[0]!.environment.image, "node:22-bookworm");
    assert.equal("secretSlots" in checksCalls[0]!.environment, false);
    assert.deepEqual(checksCalls[0]!.environment.network, { mode: "disabled" });

    // Explicit Grader OCI environment overrides run OCI environment and is ALSO sanitized
    const graderEnvRef = await h.seedOciEnvironment(
      {
        format: "grounds.oci/v1",
        image: "python:3.12-slim",
        network: { mode: "default" },
        secretSlots: [{ name: "grader-secret", envVar: "GRADER_SECRET", allowedHosts: ["secret.example.com"] }],
      },
      "grader-env",
    );
    const customGrader = unwrap(
      await h.rules.publishBuiltinPiJudge({
        requestId: h.newId(),
        name: "custom-env-judge",
        expectedSeq: 0,
        scale: { form: "criteria" },
        rubric: "Judge with explicit env",
        isolation: "auto",
        environmentId: graderEnvRef.definitionId,
        environmentRevisionId: graderEnvRef.revisionId,
      }),
    );
    const gate2 = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: { definitionId: customGrader.graderId, revisionId: customGrader.revisionId },
      }),
    );
    const ran2 = unwrap(await h.piJudge.run({ gradingId: gate2.gradingId }));
    assert.equal(ran2.status, "completed");
    assert.equal(checksCalls.length, 2);
    assert.equal(checksCalls[1]!.environment.image, "python:3.12-slim");
    assert.equal("secretSlots" in checksCalls[1]!.environment, false);
    assert.deepEqual(checksCalls[1]!.environment.network, { mode: "disabled" });
  } finally {
    await h.close();
  }
});

test("reconcileStale cleans BOTH sandboxId and sandboxId-checks without short-circuiting", async () => {
  for (const [firstResult, secondResult] of [[true, false], [false, true]] as const) {
    const cleanupCalls: PiJudgeOrphanCleanupRequest[] = [];
    const executor: PiJudgePort = {
      async runTextNoTools() { throw new Error("unused"); },
      async runContainerReadonly() { throw new Error("unused"); },
      async cleanupOrphan(req) {
        cleanupCalls.push(req);
        return cleanupCalls.length === 1 ? firstResult : secondResult;
      },
    };

    const h = await makeHarness(executor);
    try {
      const seeded = await h.seedTaskAndDeliveredRun({
        candidateCommit: "6".repeat(40),
        verificationCommands: [{ id: "unit", argv: ["npm", "test"] }],
      });
      const gate = unwrap(
        await h.grading.requestGate({
          requestId: h.newId(),
          taskRunId: seeded.runId,
          grader: "builtin-pi-judge",
        }),
      );

      // Simulate a crashed in-flight Pi Judge run with an attached sandboxId
      const execId = h.newId();
      const sandboxId = `pi-judge-${execId}`;
      await h.units.run("write", async r => {
        const g = await r.gradings.get(gate.gradingId, { lock: true });
        assert.ok(g);
        const at = h.now();
        const created = acceptExecution({
          id: execId,
          role: "evaluator",
          owner: { type: "grading_record", id: g.id },
          agentRevision: g.graderRevision,
          capabilities: { resume: false, verifiableStop: true, events: "partial" },
          at,
        });
        if (!created.ok) throw new Error(created.error.message);
        const prepared = prepareExecution(created.value.state, { sandboxId, at });
        if (!prepared.ok) throw new Error(prepared.error.message);
        const claimed = claimRunner(prepared.value.state, { runnerId: sandboxId, at });
        if (!claimed.ok) throw new Error(claimed.error.message);
        const begun = beginExecution(claimed.value.state, { runnerId: sandboxId, sessionRef: sandboxId, at });
        if (!begun.ok) throw new Error(begun.error.message);
        const attached = registerAgentEvaluator(g, { executionId: execId, at });
        if (!attached.ok) throw new Error(attached.error.message);
        await r.executions.create(created.value.state);
        await r.executions.save(prepared.value.state, created.value.state.version);
        await r.executions.save(claimed.value.state, prepared.value.state.version);
        await r.executions.save(begun.value.state, claimed.value.state.version);
        await r.gradings.save(attached.value.state, g.version);
      });

      const reconciled = unwrap(await h.piJudge.reconcileStale({ gradingId: gate.gradingId }));
      assert.equal(reconciled.status, "reconciled");
      assert.equal(reconciled.gradingStatus, "grader_fault");
      assert.equal(reconciled.orphanCleaned, true);
      assert.deepEqual(
        cleanupCalls.map(c => c.sandboxId),
        [sandboxId, `${sandboxId}-checks`],
      );
    } finally {
      await h.close();
    }
  }
});

test("inspectWorkIntegrity detects missing or corrupted grading.checks[*].stdout blob", async () => {
  let criterionIdRef = "";
  const executor: PiJudgePort = {
    async runTextNoTools() { throw new Error("unused"); },
    async runVerificationChecks(req): Promise<PiJudgeChecksResult> {
      return {
        runtimeBackend: "docker",
        containerIsolation: "shared-kernel",
        results: req.commands.map(cmd => ({
          id: cmd.id,
          argv: cmd.argv,
          exitCode: 0,
          timedOut: false,
          durationMs: 12,
          stdout: Buffer.from("important-check-stdout-payload\n", "utf8"),
          stderr: Buffer.from("check-stderr\n", "utf8"),
          stdoutObservedBytes: 31,
          stderrObservedBytes: 13,
          stdoutComplete: true,
          stderrComplete: true,
        })),
      };
    },
    async runContainerReadonly() {
      return fakeJudgeResult(
        "container-readonly",
        JSON.stringify({
          findings: [{
            criterionId: criterionIdRef,
            independent: "satisfied",
            rationale: "ok",
            evidence: [],
          }],
        }),
      );
    },
  };

  const h = await makeHarness(executor);
  try {
    const seeded = await h.seedTaskAndDeliveredRun({
      candidateCommit: "7".repeat(40),
      verificationCommands: [{ id: "unit", argv: ["npm", "test"] }],
    });
    criterionIdRef = seeded.criterionId;

    const gate = unwrap(
      await h.grading.requestGate({
        requestId: h.newId(),
        taskRunId: seeded.runId,
        grader: "builtin-pi-judge",
      }),
    );
    unwrap(await h.piJudge.run({ gradingId: gate.gradingId }));

    const stored = unwrap(await h.grading.getGrading(gate.gradingId));
    const stdoutDigest = stored.checks?.[0]?.stdout?.digest;
    assert.ok(stdoutDigest);

    // Before tampering: valid
    const before = await h.store.inspectIntegrity();
    assert.equal(before.report.valid, true);

    // Delete the check stdout blob from SQL evidence tables
    await h.store.transaction(true, async client => {
      await client.run("DELETE FROM work_evidence_chunks WHERE digest = ?", [stdoutDigest]);
      await client.run("DELETE FROM work_evidence WHERE digest = ?", [stdoutDigest]);
    });

    const after = await h.store.inspectIntegrity();
    assert.equal(after.report.valid, false);
    assert.ok(
      after.report.issues.some(i => i.resource_type === "work_gradings"),
      `Expected work_gradings integrity issue, got: ${JSON.stringify(after.report.issues)}`,
    );
  } finally {
    await h.close();
  }
});
