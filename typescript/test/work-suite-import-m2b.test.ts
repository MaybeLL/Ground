import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openLedger } from "./backends.js";
import {
  finalMessageOutputs,
  parseTaskContent,
  type AgentExecution,
} from "../src/work/domain/index.js";
import type {
  CodeArchivePort,
  ManagedProcessPort,
} from "../src/work/ports/index.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { AgentDefinitions } from "../src/work/application/agent-definitions.js";
import { ArchiveRepairs } from "../src/work/application/archive-repairs.js";
import { Artifacts } from "../src/work/application/artifacts.js";
import { EnvironmentDefinitions } from "../src/work/application/environment-definitions.js";
import { EvaluationSuites, casesOf } from "../src/work/application/evaluation-suites.js";
import { ExperimentGrading } from "../src/work/application/experiment-grading.js";
import { ExperimentMembers } from "../src/work/application/experiment-members.js";
import { ExperimentPlans } from "../src/work/application/experiment-plans.js";
import { ExperimentResults } from "../src/work/application/experiment-results.js";
import { ManagedWorkers } from "../src/work/application/managed-workers.js";
import { RuleDefinitions } from "../src/work/application/rule-definitions.js";
import type { SandboxLifecycle } from "../src/work/application/sandbox-lifecycle.js";
import type { SandboxProvisioning } from "../src/work/application/sandbox-provisioning.js";
import { TaskDefinitions } from "../src/work/application/task-definitions.js";
import { ManagedTaskDriver } from "../src/work/driver/managed-task.js";
import { loadSuiteImportFile } from "../src/work/entry/suite-import.js";
import { commandLineProviders } from "../src/work/adapters/providers/command-line.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function setupLedger() {
  const dir = mkdtempSync(join(tmpdir(), "grounds-m2b-"));
  const { store, close } = await openLedger("sqlite");
  const units = new SqlWorkUnitOfWork(store);
  let seq = 0;
  let clockMs = Date.parse("2026-12-07T00:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return new Date(clockMs).toISOString();
  };
  const newId = () => `id-${++seq}`;
  const ctx = { units, hash, now, newId };

  let gitCalls = 0;
  const throwingArchive: CodeArchivePort = {
    async check() { gitCalls++; throw new Error("Git archive must not be called for non-Git working tasks"); },
    async publish() { gitCalls++; throw new Error("Git archive must not be called for non-Git working tasks"); },
    async inspect() { gitCalls++; throw new Error("Git archive must not be called for non-Git working tasks"); },
    recordedCommit() { gitCalls++; throw new Error("Git archive must not be called for non-Git working tasks"); },
    async readFile() { gitCalls++; throw new Error("Git archive must not be called for non-Git working tasks"); },
    async readTree() { gitCalls++; throw new Error("Git archive must not be called for non-Git working tasks"); },
    async freezeSource() { gitCalls++; throw new Error("Git archive must not be called for non-Git working tasks"); },
  } as unknown as CodeArchivePort;

  const repairs = new ArchiveRepairs({ units, clock: { now }, ids: { next: newId }, hash, archive: throwingArchive });
  const suites = new EvaluationSuites({
    ...ctx,
    archive: throwingArchive,
    repairs,
    capture: bytes => ({ digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), base64: Buffer.from(bytes).toString("base64") }),
  });
  const environments = new EnvironmentDefinitions(ctx, () => { throw new Error("not used"); }, async () => { throw new Error("not used"); });
  const agents = new AgentDefinitions(ctx, commandLineProviders, throwingArchive);
  const rules = new RuleDefinitions(ctx);
  const tasks = new TaskDefinitions({ units, clock: { now }, ids: { next: newId }, hash });
  const experiments = new ExperimentPlans({ ...ctx, repairs, source: throwingArchive });
  const members = new ExperimentMembers(ctx, agents, new ExperimentGrading(ctx, throwingArchive, repairs));
  const results = new ExperimentResults(ctx);
  const artifacts = new Artifacts(ctx);

  return {
    dir,
    store,
    units,
    ctx,
    suites,
    environments,
    agents,
    rules,
    tasks,
    experiments,
    members,
    results,
    artifacts,
    getGitCalls: () => gitCalls,
    cleanup: async () => {
      await close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("OutputSlot capture validation enforces final-message invariants", () => {
  const okWorking = parseTaskContent({
    kind: "working",
    schemaVersion: 1,
    summary: "Explain timeout triage",
    criteria: [],
    outputs: finalMessageOutputs("answer"),
  });
  assert.equal(okWorking.ok, true);
  if (okWorking.ok) {
    assert.deepEqual(okWorking.value.outputs, [{ key: "answer", required: true, capture: "final-message" }]);
  }

  const badCoding = parseTaskContent({
    kind: "coding",
    schemaVersion: 1,
    summary: "Fix bug",
    criteria: [],
    outputs: [{ key: "answer", required: true, capture: "final-message" }],
  });
  assert.equal(badCoding.ok, false);

  const badMulti = parseTaskContent({
    kind: "working",
    schemaVersion: 1,
    summary: "Two outputs",
    criteria: [],
    outputs: [
      { key: "answer", required: true, capture: "final-message" },
      { key: "extra", required: false, capture: "files" },
    ],
  });
  assert.equal(badMulti.ok, false);
});

test("declarative YAML suite import handles mixed working + coding cases, deduplicates inline graders, and is idempotent", async () => {
  const env = await setupLedger();
  try {
    // Publish an OCI environment for the coding test grader
    const oci = await env.environments.publishOci({
      requestId: "req-env-1",
      name: "node22",
      image: "node:22-alpine",
      network: { mode: "disabled" },
      expectedSeq: 0,
    });
    assert.equal(oci.ok, true);
    if (!oci.ok) throw new Error(oci.error.message);

    // Create hidden test file beside the suite YAML
    const hiddenDir = join(env.dir, "hidden");
    mkdirSync(hiddenDir, { recursive: true });
    writeFileSync(join(hiddenDir, "backoff.test.ts"), "export const check = () => true;\n", "utf8");

    const yamlPath = join(env.dir, "bench.yaml");
    writeFileSync(yamlPath, [
      "format: grounds.suite-import/v1",
      "name: mixed-qa-and-coding",
      "defaults:",
      "  kind: working",
      "  capture: final-message",
      "  grader:",
      "    type: builtin-pi-judge",
      "    scale:",
      "      form: category",
      "      categories: [Pass, Partial, Fail]",
      "    rubric: |",
      "      Compare against referenceAnswer and return Pass, Partial, or Fail.",
      "cases:",
      "  - key: qa-timeout-triage",
      "    title: Order service 504 triage sequence",
      "    prompt: What order should engineers inspect when 504 spikes?",
      "    referenceAnswer: |",
      "      1. Check gateway vs upstream timeout mismatch.",
      "  - key: qa-cache-stampede",
      "    title: Cache stampede mitigation",
      "    prompt: How to prevent thundering herd on hot keys?",
      "    referenceAnswer: Use singleflight or probabilistic early expiration.",
      "  - key: fix-retry-backoff",
      "    kind: coding",
      "    title: Fix retry backoff upper bound overflow",
      "    repository: /tmp/example-repo",
      "    baseline: 0123456789abcdef0123456789abcdef01234567",
      `    environment: ${oci.value.environmentId}`,
      "    criteria:",
      "      - id: c1",
      "        statement: Backoff never exceeds maxBackoffMs",
      "    hiddenTests:",
      "      - ./hidden/backoff.test.ts",
      "    grader:",
      "      type: test",
      `      environment: ${oci.value.environmentId}`,
      "      commands:",
      "        - [npm, test, --, /grounds-grader/hidden/backoff.test.ts]",
    ].join("\n"), "utf8");

    const loaded = loadSuiteImportFile({ filePath: yamlPath, requestId: "req-import-1", expectedSeq: 0 });
    const imported = await env.suites.importSuite(loaded);
    assert.equal(imported.ok, true, imported.ok ? "" : imported.error.message);
    if (!imported.ok) throw new Error(imported.error.message);

    assert.equal(imported.value.format, "grounds.evaluation-suite/v2");
    assert.equal(imported.value.caseCount, 3);
    assert.equal(imported.value.seq, 1);

    // The two QA cases sharing identical defaults.grader reuse the same immutable GraderRevision
    const qa1Grader = imported.value.cases[0]!.bindings[0]!.graderRevisionId;
    const qa2Grader = imported.value.cases[1]!.bindings[0]!.graderRevisionId;
    assert.equal(qa1Grader, qa2Grader);

    // Show reads v2 snapshot cleanly and hides base64 from metadata view
    const shown = await env.suites.show(imported.value.suiteId, 1);
    assert.equal(shown.ok, true);
    if (!shown.ok) throw new Error(shown.error.message);
    assert.equal(shown.value.cases.length, 3);
    assert.equal(shown.value.cases[0]!.origin?.type, "direct");
    assert.equal(shown.value.cases[0]!.origin?.type === "direct" ? shown.value.cases[0]!.origin.artifactSlot : undefined, "answer");
    assert.equal(shown.value.cases[2]!.origin?.type === "direct" ? shown.value.cases[2]!.origin.materialOrigin : undefined, "file");

    // Idempotent replay with identical requestId returns identical result
    const replay = await env.suites.importSuite(loaded);
    assert.equal(replay.ok, true);
    if (replay.ok) assert.deepEqual(replay.value, imported.value);

    // Conflicting input with same requestId fails with request-conflict
    const conflict = await env.suites.importSuite({ ...loaded, name: "different-name" });
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.error.code, "request-conflict");
  } finally {
    await env.cleanup();
  }
});

test("pure non-Git working suite import + experiment define + launch never touches Git archives", async () => {
  const env = await setupLedger();
  try {
    const jsonPath = join(env.dir, "qa.json");
    writeFileSync(jsonPath, JSON.stringify({
      format: "grounds.suite-import/v1",
      name: "pure-qa-suite",
      defaults: {
        kind: "working",
        capture: "final-message",
        grader: {
          type: "builtin-pi-judge",
          isolation: "text-no-tools",
          scale: { form: "category", categories: ["Pass", "Partial", "Fail"] },
          rubric: "Grade factual accuracy against reference answer.",
        },
      },
      cases: [
        {
          key: "q1",
          title: "Explain circuit breaker half-open state",
          prompt: "What happens in half-open state?",
          referenceAnswer: "A limited number of probe requests are allowed through to test recovery.",
        },
      ],
    }), "utf8");

    const loaded = loadSuiteImportFile({ filePath: jsonPath, requestId: "req-qa-import", expectedSeq: 0 });
    const imported = await env.suites.importSuite(loaded);
    assert.equal(imported.ok, true);
    if (!imported.ok) throw new Error(imported.error.message);

    const agent = await env.agents.publish({ requestId: "req-agent-pi", name: "pi-candidate", provider: "pi", model: "gpt-4o-mini", expectedSeq: 0 });
    assert.equal(agent.ok, true);
    if (!agent.ok) throw new Error(agent.error.message);

    const defined = await env.experiments.define({
      requestId: "req-exp-def",
      name: "qa-exp",
      suiteId: imported.value.suiteId,
      seq: 1,
      agentId: agent.value.agentId,
      agentRevisionId: agent.value.revisionId,
      repositoryPath: env.dir,
    });
    assert.equal(defined.ok, true, defined.ok ? "" : defined.error.message);
    if (!defined.ok) throw new Error(defined.error.message);

    const launched = await env.experiments.launch({
      requestId: "req-exp-launch",
      experimentId: defined.value.experimentId,
      repeatCount: 2,
      taskConcurrency: 2,
    });
    assert.equal(launched.ok, true, launched.ok ? "" : launched.error.message);
    if (!launched.ok) throw new Error(launched.error.message);
    assert.equal(launched.value.memberCount, 2);

    // Verify Git archive port was never called once
    assert.equal(env.getGitCalls(), 0);

    // Verify raw suite revision can be read via casesOf
    const rev = await env.units.run("read", r => r.definitions.getRevisionBySeq(imported.value.suiteId, 1));
    assert.ok(rev);
    assert.equal(casesOf(rev).length, 1);
  } finally {
    await env.cleanup();
  }
});

test("ManagedTaskDriver auto-freezes final-message answer.md and rejects empty answers", async () => {
  const env = await setupLedger();
  try {
    const oci = await env.environments.publishOci({
      requestId: "req-env-fm",
      name: "qa-env",
      image: "node:22-alpine",
      network: { mode: "disabled" },
      expectedSeq: 0,
    });
    assert.equal(oci.ok, true);
    if (!oci.ok) throw new Error(oci.error.message);

    const task = await env.tasks.createTask({
      requestId: "req-task-fm",
      kind: "working",
      summary: "Answer in Markdown",
      context: "Explain WAL checkpoints in SQLite.",
      criteria: [{ statement: "Accurately explain WAL checkpoint modes" }],
      outputs: finalMessageOutputs("answer"),
      environmentDefinitionId: oci.value.environmentId,
    });
    assert.equal(task.ok, true);
    if (!task.ok) throw new Error(task.error.message);

    const agent = await env.agents.publish({ requestId: "req-ag-fm", name: "pi-worker", provider: "pi", expectedSeq: 0 });
    assert.equal(agent.ok, true);
    if (!agent.ok) throw new Error(agent.error.message);

    const runOne = async (runSuffix: string, message: string) => {
      const runId = `run-${runSuffix}`;
      const sbId = `sb-${runSuffix}`;
      const at = env.ctx.now();
      await env.units.run("write", async r => {
        const taskRev = await r.definitions.getRevision(task.value.taskId, task.value.revisionId);
        const envRev = await r.definitions.getRevision(oci.value.environmentId, oci.value.revisionId);
        assert.ok(taskRev && envRev);
        const { createTaskRun, requestSandbox, markReady, attachSandbox } = await import("../src/work/domain/index.js");
        const created = createTaskRun({
          id: runId,
          taskRevision: { kind: "task", definitionId: taskRev.definitionId, revisionId: taskRev.id, seq: taskRev.seq, digest: taskRev.digest },
          environment: { revision: { kind: "environment", definitionId: envRev.definitionId, revisionId: envRev.id, seq: envRev.seq, digest: envRev.digest }, source: "specified" },
          workerMode: "managed",
          retention: "release",
          at,
        });
        assert.equal(created.ok, true);
        if (!created.ok) throw new Error(created.error.message);
        const sb0 = requestSandbox({ id: sbId, owner: { type: "task_run", id: runId }, retention: "release", location: { hostId: "h1", daemonId: "d1" }, at });
        assert.equal(sb0.ok, true);
        if (!sb0.ok) throw new Error(sb0.error.message);
        const sb1 = markReady(sb0.value.state, { workspace: { ref: `w-${runSuffix}`, origin: "own" }, runtime: { instanceId: `inst-${runSuffix}`, environmentRevisionId: envRev.id }, at });
        assert.equal(sb1.ok, true);
        if (!sb1.ok) throw new Error(sb1.error.message);
        const runWithSb = attachSandbox(created.value.state, { sandboxId: sbId });
        assert.equal(runWithSb.ok, true);
        if (!runWithSb.ok) throw new Error(runWithSb.error.message);
        await r.sandboxes.create(sb0.value.state);
        await r.sandboxes.save(sb1.value.state, sb0.value.state.version);
        await r.taskRuns.create(created.value.state);
        await r.taskRuns.save(runWithSb.value.state, created.value.state.version);
        const admitted = await env.agents.admit(r, runWithSb.value.state, {
          definitionId: agent.value.agentId,
          revisionId: agent.value.revisionId,
          repositoryPath: env.dir,
        });
        assert.equal(admitted.ok, true);
      });

      const makeSource = (text: string) => {
        const bytes = Buffer.from(text, "utf8");
        return { digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength, async *open() { yield bytes; } };
      };
      let capturedPrompt = "";
      const fakeProcess: ManagedProcessPort = {
        async handle(plan) { capturedPrompt = plan.prompt; return `exec-${runSuffix}`; },
        async drive() { return { state: "complete", exitCode: 0 }; },
        async output() {
          const outSrc = makeSource(message);
          const errSrc = makeSource("");
          const rawSrc = makeSource('{"type":"turn_end"}\n');
          const evSrc = makeSource('{"kind":"message","text":"ok"}\n');
          return {
            message,
            providerFailed: false,
            output: outSrc,
            stderr: errSrc,
            trace: {
              raw: rawSrc,
              events: evSrc,
              descriptor: {
                provider: "pi",
                coverage: "full",
                raw: { digest: rawSrc.digest, byteLength: rawSrc.byteLength, chunkCount: 1 },
                events: { digest: evSrc.digest, byteLength: evSrc.byteLength, chunkCount: 1 },
                usage: { usageCoverage: "complete", reportedTurns: 1, inputTokens: 120, outputTokens: 45, totalTokens: 165 },
              },
              async dispose() {},
            },
          };
        },
        async availableOutput() { return undefined; },
        async exportCandidate() { throw new Error("coding only"); },
        async candidate() { throw new Error("coding only"); },
        async artifacts() { throw new Error("file-manifest mode should not be invoked for final-message"); },
        async revealGate() {},
        async stop() {},
        async quiescent() { return true; },
      };

      const fakeLifecycle = { async settleRun() { return { ok: true as const, value: undefined }; } } as unknown as SandboxLifecycle;
      const fakeSandboxes = {} as unknown as SandboxProvisioning;
      const workers = new ManagedWorkers({ ...env.ctx, lifecycle: fakeLifecycle });
      const driver = new ManagedTaskDriver({
        repairs: {} as unknown as ArchiveRepairs,
        workers,
        sandboxes: fakeSandboxes,
        lifecycle: fakeLifecycle,
        process: fakeProcess,
        ledgerId: async () => "ledger-1",
      });

      const res = await driver.drive(runId, true);
      assert.equal(res.ok, true);
      const run = await env.units.run("read", r => r.taskRuns.get(runId));
      const execs = await env.units.run("read", r => r.executions.listByOwner({ type: "task_run", id: runId }));
      return { run, exec: execs[0] as AgentExecution, capturedPrompt };
    };

    // 1. Natural Markdown answer -> delivered automatically with answer.md artifact + metrics
    const good = await runOne("good", "# SQLite WAL Checkpoints\n\nPASSIVE, FULL, RESTART, TRUNCATE.");
    assert.equal(good.run?.status, "delivered");
    assert.equal(good.run?.manifest?.items.length, 1);
    assert.equal(good.run?.manifest?.items[0]!.type, "artifact");
    assert.ok(good.capturedPrompt.includes('"capture":"final-message"'));
    assert.equal(good.exec.metrics?.usageCoverage, "complete");
    assert.equal(good.exec.metrics?.totalTokens, 165);

    const artId = good.run!.manifest!.items[0]!.id;
    const saved = await env.artifacts.get(good.run!.id, artId);
    assert.equal(saved.ok, true);
    if (saved.ok) {
      assert.equal(saved.value.slot, "answer");
      assert.equal(saved.value.files.length, 1);
      assert.equal(saved.value.files[0]!.path, "answer.md");
    }

    // 2. Empty whitespace final message -> rejected (never empty passing delivery)
    const empty = await runOne("empty", "   \n  ");
    assert.equal(empty.run?.status, "failed");
    assert.equal(empty.run?.manifest, undefined);
  } finally {
    await env.cleanup();
  }
});
