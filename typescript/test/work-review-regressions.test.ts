// Focused regression tests for two-axis code review fixes (Spec + Standards):
// 1. KeyedMutex & HostRuntimeAdapter.exclusive() FIFO serialization, rejection recovery, zero lock leak
// 2. RuntimeRouter rejecting policy:"host" on OCI network:disabled, getRuntime(), honest Docker supportsDevcontainer:false
// 3. ContainerIntervention.openShell pre-flight validation without polluting autonomy on missing/stopped container
// 4. ExperimentComparison detecting host vs microvm worker isolation mismatch even under identical text-no-tools grader
// 5. SandboxV2TaskRunner delivering codex prompt via stdin (never positional arg after "-")
// 6. PiJudgeService refusing missing/non-OCI configured grader environment (no silent fallback)
// 7. PiJudgeRunner custom OCI image auto-"image", piVersion capture, TLS secretSlots injection, coding candidate RO mount
// 8. Binding-level includeTrace recording worker-trace-events in GradingRecord.materials + passing adoptGrading
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

let prevReviewDataHome: string | undefined;
let isolatedReviewDataHome: string | undefined;
before(() => {
  prevReviewDataHome = process.env.GROUNDS_DATA_HOME;
  isolatedReviewDataHome = mkdtempSync(join(tmpdir(), "grounds-review-reg-home-"));
  process.env.GROUNDS_DATA_HOME = isolatedReviewDataHome;
});
after(() => {
  if (prevReviewDataHome === undefined) delete process.env.GROUNDS_DATA_HOME;
  else process.env.GROUNDS_DATA_HOME = prevReviewDataHome;
  if (isolatedReviewDataHome) rmSync(isolatedReviewDataHome, { recursive: true, force: true });
});
import {
  acceptExecution,
  attachSandbox,
  beginExecution,
  claimRunner,
  confirmExecutionStopped,
  createDefinition,
  createTaskRun,
  markReady,
  prepareExecution,
  providerEnded,
  publishRevision,
  recordExecutionMetrics,
  refOf,
  registerManagedWorker,
  requestSandbox,
  start,
  submitManifest,
  workerStopped,
  type CodeArchivePort,
  type OciEnvironmentContent,
  type RevisionRef,
} from "../src/work/domain/index.js";
import {
  SandboxRuntimeError,
  type PiJudgePort,
  type SandboxLaunchSpec,
} from "../src/work/ports/index.js";
import { KeyedMutex } from "../src/work/adapters/keyed-mutex.js";
import { GitTagArchive } from "../src/work/adapters/git/tag-archive.js";
import { DockerRuntimeV2Adapter } from "../src/work/adapters/docker/runtime-v2.js";
import { HostRuntimeAdapter, probeHostRuntime } from "../src/work/adapters/host/runtime.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { commandLineProviders } from "../src/work/adapters/providers/command-line.js";
import { PiJudgeRunner, resolveHostPiBundle } from "../src/work/adapters/providers/pi-judge-runner.js";
import { AgentDefinitions } from "../src/work/application/agent-definitions.js";
import { ArchiveRepairs } from "../src/work/application/archive-repairs.js";
import { archiveFiles } from "../src/work/application/artifacts.js";
import { ContainerIntervention } from "../src/work/application/container-intervention.js";
import { EnvironmentDefinitions } from "../src/work/application/environment-definitions.js";
import { EvaluationSuites } from "../src/work/application/evaluation-suites.js";
import { ExperimentComparison } from "../src/work/application/experiment-comparison.js";
import { ExperimentGrading } from "../src/work/application/experiment-grading.js";
import { ExperimentMembers } from "../src/work/application/experiment-members.js";
import { ExperimentPlans } from "../src/work/application/experiment-plans.js";
import { ManagedWorkers } from "../src/work/application/managed-workers.js";
import { PiJudgeService } from "../src/work/application/pi-judge.js";
import { RuleDefinitions } from "../src/work/application/rule-definitions.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { SandboxLifecycle } from "../src/work/application/sandbox-lifecycle.js";
import { TaskDefinitions } from "../src/work/application/task-definitions.js";
import { TaskExecution } from "../src/work/application/task-execution.js";
import { SandboxV2TaskRunner } from "../src/work/driver/sandbox-v2-task-runner.js";
import { openLedger } from "./backends.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const T0 = "2026-12-07T08:00:00.000Z";
const D_A = `sha256:${"a".repeat(64)}`;

function utf8Source(text: string) {
  const bytes = Buffer.from(text, "utf8");
  return {
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

test("KeyedMutex & HostRuntimeAdapter.exclusive(): FIFO serialization, rejection recovery, and zero lock-map leak", async () => {
  const mutex = new KeyedMutex();
  const order: string[] = [];

  const p1 = mutex.run("k1", async () => {
    order.push("start-1");
    await new Promise(r => setTimeout(r, 25));
    order.push("fail-1");
    throw new Error("boom-1");
  });
  const p2 = mutex.run("k1", async () => {
    order.push("start-2");
    await new Promise(r => setTimeout(r, 10));
    order.push("end-2");
    return 42;
  });

  await assert.rejects(() => p1, /boom-1/);
  assert.equal(await p2, 42);
  assert.deepEqual(order, ["start-1", "fail-1", "start-2", "end-2"]);
  assert.equal(mutex.activeKeys, 0, "completed keys must be evicted to prevent memory leaks");

  // Verify HostRuntimeAdapter.exclusive recovers cleanly after rejection
  const host = new HostRuntimeAdapter();
  const owner = { ledgerId: "l1", sandboxId: "s1" };
  await assert.rejects(() => host.exclusive(owner, async () => { throw new Error("host-boom"); }), /host-boom/);
  const okVal = await host.exclusive(owner, async () => "recovered");
  assert.equal(okVal, "recovered");
});

test("RuntimeRouter: rejects policy:'host' on OCI network:disabled, provides direct getRuntime(), and enforces supportsDevcontainer", async () => {
  const hostRuntime = new HostRuntimeAdapter();
  const msbRuntime = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
  const dockerNoDevcontainer = new MemorySandboxRuntimeV2({
    descriptor: {
      backend: "docker",
      capabilities: {
        isolation: "shared-kernel",
        supportsLiveFork: false,
        supportsSecretProxy: false,
        supportsDevcontainer: false,
        supportsDetachedJobAttach: true,
      },
    },
  });

  const router = new RuntimeRouter([
    { backend: "microsandbox", runtime: msbRuntime, probe: async () => ({ available: true }) },
    { backend: "docker", runtime: dockerNoDevcontainer, probe: async () => ({ available: true }) },
    { backend: "host", runtime: hostRuntime, probe: probeHostRuntime },
  ]);

  // 1. policy:"host" MUST reject OCI network.mode === "disabled"
  const ociDisabled: OciEnvironmentContent = {
    format: "grounds.oci/v1",
    image: "alpine:latest",
    network: { mode: "disabled" },
  };
  const hostDisabled = await router.select({ policy: "host", environment: ociDisabled });
  assert.equal(hostDisabled.ok, false);
  assert.equal(hostDisabled.error.code, "unsupported");
  assert.match(hostDisabled.error.message, /disabled network/i);

  // HostRuntimeAdapter.ensureUp also enforces the invariant directly
  await assert.rejects(
    () => hostRuntime.ensureUp({ ledgerId: "l1", sandboxId: "s1" }, { environment: ociDisabled, mounts: [], detached: true }),
    (err: unknown) => err instanceof SandboxRuntimeError && err.code === "unsupported-environment",
  );

  // 2. Direct getRuntime() avoids dummyEnv fabrication
  const direct = await router.getRuntime("host");
  assert.equal(direct.ok, true);
  if (direct.ok) assert.equal(direct.value, hostRuntime);

  // 3. Honest supportsDevcontainer:false rejects devcontainer routing through OCI v2 adapter
  const devc = await router.select({
    policy: "docker",
    environment: { format: "grounds.devcontainer/v1", config: "{}", lockfile: null, lockfileDigest: null, imageDigest: D_A },
  });
  assert.equal(devc.ok, false);
  assert.equal(devc.error.code, "unsupported");
  assert.match(devc.error.message, /legacy DevcontainerRuntime/i);

  // 4. Docker policy rejects domain allowlists as unsupported even when Docker daemon is absent
  const offlineDockerRouter = new RuntimeRouter([
    { backend: "docker", runtime: dockerNoDevcontainer, probe: async () => ({ available: false, reason: "spawn docker ENOENT" }) },
  ]);
  const dockerAllowlist = await offlineDockerRouter.select({
    policy: "docker",
    environment: { format: "grounds.oci/v1", image: "alpine:latest", network: { mode: "allowlist", allowHosts: ["api.openai.com"] } },
  });
  assert.equal(dockerAllowlist.ok, false);
  assert.equal(dockerAllowlist.error.code, "unsupported");
  assert.match(dockerAllowlist.error.message, /allowlist/i);

  // 5. Sandbox markReady accepts long macOS host workspace paths (> 128 chars)
  const sbReq = requestSandbox({ id: "sb-long-path", owner: { type: "task_run", id: "run-long-path" }, retention: "release", at: T0 });
  assert.ok(sbReq.ok);
  const longWorkspacePath = "/private/var/folders/9d/3p5m90456l59c17781c0s4q40000gn/T/grounds-test-workers.noindex/grounds-test-home-0-JsL2FT/tmp/grounds-m3b-compare-abcdef";
  assert.ok(longWorkspacePath.length > 128);
  const sbReadyLong = markReady(sbReq.value.state, { workspace: { ref: longWorkspacePath, origin: "own" }, at: T0 });
  assert.ok(sbReadyLong.ok);
});

test("ContainerIntervention.openShell: missing or stopped container fails cleanly WITHOUT polluting autonomy", async () => {
  const fixture = await openLedger("sqlite");
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    const runtime = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    const ledgerId = async () => (await fixture.store.inspect()).database_id;
    let seq = 0;
    const intervention = new ContainerIntervention({
      ctx: { units, hash, now: () => T0, newId: () => `ci-${++seq}` },
      ledgerId,
    });

    // Seed a dev run whose sandbox points to a non-existent runtime instance
    await units.run("write", async r => {
      const td = createDefinition({ id: "t-ci", kind: "task", name: "demo", at: T0 });
      assert.ok(td.ok);
      await r.definitions.create(td.value.state);
      const tr = publishRevision(td.value.state, {
        revisionId: "tr-ci",
        expectedSeq: 0,
        at: T0,
        content: { kind: "working", schemaVersion: 1, summary: "demo", criteria: [{ id: "c1", statement: "done" }] },
      }, hash);
      assert.ok(tr.ok);
      await r.definitions.save(tr.value.state, td.value.state.version);
      await r.definitions.addRevision(tr.value.outcome);

      const run = createTaskRun({ id: "run-missing-ctr", taskRevision: refOf(tr.value.outcome), workerMode: "managed", retention: "keep", at: T0 });
      assert.ok(run.ok);
      await r.taskRuns.create(run.value.state);
      const attached = attachSandbox(run.value.state, { sandboxId: "sb-missing", at: T0 });
      assert.ok(attached.ok);
      await r.taskRuns.save(attached.value.state, run.value.state.version);

      const sb = requestSandbox({
        id: "sb-missing",
        owner: { type: "task_run", id: "run-missing-ctr" },
        retention: "keep",
        location: { hostId: "test-host", daemonId: "microsandbox-local", runtimeId: "microsandbox-local" },
        at: T0,
      });
      assert.ok(sb.ok);
      await r.sandboxes.create(sb.value.state);
      const ready = markReady(sb.value.state, {
        workspace: { ref: "ws", origin: "own" },
        runtime: { instanceId: "inst-does-not-exist", environmentRevisionId: "env-1", backend: "microsandbox", isolation: "microvm" },
        at: T0,
      });
      assert.ok(ready.ok);
      await r.sandboxes.save(ready.value.state, sb.value.state.version);

      const agentRef: RevisionRef = { kind: "agent", definitionId: "a1", revisionId: "ar1", seq: 1, digest: D_A };
      const acc = acceptExecution({
        id: "exec-missing",
        owner: { type: "task_run", id: "run-missing-ctr" },
        role: "worker",
        agentRevision: agentRef,
        capabilities: { resume: false, verifiableStop: true, events: "partial" },
        at: T0,
      });
      assert.ok(acc.ok);
      await r.executions.create(acc.value.state);
      const prep = prepareExecution(acc.value.state, { sandboxId: "sb-missing", at: T0 });
      assert.ok(prep.ok);
      await r.executions.save(prep.value.state, acc.value.state.version);
      const claim = claimRunner(prep.value.state, { runnerId: "r1", at: T0 });
      assert.ok(claim.ok);
      await r.executions.save(claim.value.state, prep.value.state.version);
      const beg = beginExecution(claim.value.state, { runnerId: "r1", at: T0 });
      assert.ok(beg.ok);
      await r.executions.save(beg.value.state, claim.value.state.version);
    });

    const res = await intervention.openShell({
      requestId: "req-missing-shell",
      runId: "run-missing-ctr",
      actor: "cli",
      runtime,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "conflict");

    // Autonomy MUST remain untouched ("autonomous") with zero orphan intervention records!
    const summary = await intervention.inspect("run-missing-ctr");
    assert.equal(summary.ok, true);
    if (summary.ok) {
      assert.equal(summary.value.autonomy, "autonomous");
      assert.equal(summary.value.interventions.length, 0);
    }
  } finally {
    await fixture.close();
  }
});

test("ExperimentComparison flags worker isolation mismatch (host vs microvm) even with identical text-no-tools grader", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grounds-cmp-iso-"));
  const fixture = await openLedger("sqlite");
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    let seq = 0;
    let clockMs = Date.parse(T0);
    const now = () => { clockMs += 1000; return new Date(clockMs).toISOString(); };
    const newId = () => `iso-${++seq}`;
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
    const oci = await environments.publishOci({ requestId: "req-env-iso", name: "iso-env", image: "node:22-alpine", network: { mode: "default" }, expectedSeq: 0 });
    assert.ok(oci.ok);
    const experiments = new ExperimentPlans({ ...ctx, repairs, source: throwingArchive });
    const members = new ExperimentMembers(ctx, agents, new ExperimentGrading(ctx, throwingArchive, repairs));
    const comparison = new ExperimentComparison(ctx);

    const executor: PiJudgePort = {
      async runTextNoTools() {
        const msg = JSON.stringify({ grade: { form: "category", category: "Pass" }, rationale: "ok" });
        return {
          isolation: "text-no-tools",
          exitCode: 0,
          providerFailed: false,
          finalMessage: msg,
          rawStdout: Buffer.from(msg, "utf8"),
          rawStderr: Buffer.alloc(0),
          normalizedEventsJsonl: Buffer.from(msg + "\n", "utf8"),
          metrics: { wallDurationMs: 100, usageCoverage: "complete", reportedTurns: 1, totalTokens: 50 },
          observedToolCalls: 0,
        };
      },
      async runContainerReadonly() { throw new Error("unused"); },
    };
    const piJudge = new PiJudgeService({ ctx, executor, ledgerId: async () => "ledger-iso" });

    const suite = await suites.importSuite({
      requestId: "imp-iso",
      format: "grounds.suite-import/v1",
      name: "iso-suite",
      expectedSeq: 0,
      cases: [{
        key: "q1",
        kind: "working",
        title: "Q1",
        capture: "final-message",
        environmentDefinitionId: oci.value.environmentId,
        bindings: [{
          key: "acc",
          grader: { type: "builtin-pi-judge", isolation: "text-no-tools", rubric: "Pass or Fail", scale: { form: "category", categories: ["Pass", "Fail"] } },
          materials: [],
        }],
      }],
    });
    assert.ok(suite.ok);

    const ag = await agents.publish({ requestId: "ag-iso", name: "pi-worker", provider: "pi", expectedSeq: 0 });
    assert.ok(ag.ok);

    async function runWithWorkerIsolation(label: string, backend: "microsandbox" | "host", isolation: "microvm" | "host") {
      const def = await experiments.define({
        requestId: `def-${label}`,
        name: label,
        suiteId: suite.value.suiteId,
        seq: 1,
        agentId: ag.value.agentId,
        agentRevisionId: ag.value.revisionId,
        repositoryPath: dir,
      });
      assert.ok(def.ok);
      const launch = await experiments.launch({ requestId: `launch-${label}`, experimentId: def.value.experimentId, repeatCount: 1, taskConcurrency: 1 });
      assert.ok(launch.ok);
      const next = await members.next(launch.value.batchId);
      assert.ok(next.ok && next.value.state === "started");
      const { runId, executionId, key } = next.value;

      await units.run("write", async r => {
        const run = await r.taskRuns.get(runId, { lock: true });
        const exec = await r.executions.get(executionId, { lock: true });
        assert.ok(run && exec);
        const at = now();
        const sbId = `sb-${label}`;
        const sbReq = requestSandbox({
          id: sbId,
          owner: { type: "task_run", id: runId },
          retention: "release",
          location: { hostId: "h1", daemonId: `${backend}-local`, runtimeId: `${backend}-local` },
          at,
        });
        assert.ok(sbReq.ok);
        const sbReady = markReady(sbReq.value.state, {
          workspace: { ref: dir, origin: "own" },
          runtime: { instanceId: `inst-${label}`, environmentRevisionId: oci.value.revisionId, backend, isolation },
          at,
        });
        assert.ok(sbReady.ok);
        await r.sandboxes.create(sbReq.value.state);
        await r.sandboxes.save(sbReady.value.state, sbReq.value.state.version);

        const r0 = attachSandbox(run, { sandboxId: sbId, at });
        assert.ok(r0.ok);
        const r1 = start(r0.value.state, { at });
        assert.ok(r1.ok);
        const r2 = registerManagedWorker(r1.value.state, { executionId, at });
        assert.ok(r2.ok);
        const e1 = prepareExecution(exec, { sandboxId: sbId, at });
        assert.ok(e1.ok);
        const e2 = claimRunner(e1.value.state, { runnerId: "r1", at });
        assert.ok(e2.ok);
        const e3 = beginExecution(e2.value.state, { runnerId: "r1", at });
        assert.ok(e3.ok);
        const e4 = providerEnded(e3.value.state, { outcome: "succeeded", at });
        assert.ok(e4.ok);
        const e5 = recordExecutionMetrics(e4.value.state, { metrics: { wallDurationMs: 200, usageCoverage: "complete", reportedTurns: 1, totalTokens: 80 }, at });
        assert.ok(e5.ok);
        const e6 = confirmExecutionStopped(e5.value.state, { at });
        assert.ok(e6.ok);
        await r.executions.save(e1.value.state, exec.version);
        await r.executions.save(e2.value.state, e1.value.state.version);
        await r.executions.save(e3.value.state, e2.value.state.version);
        await r.executions.save(e4.value.state, e3.value.state.version);
        await r.executions.save(e5.value.state, e4.value.state.version);
        await r.executions.save(e6.value.state, e5.value.state.version);

        const saved = await archiveFiles(r, ctx, { id: `art-${label}`, runId, slot: "answer", executionId }, [{ path: "answer.md", source: utf8Source("answer") }]);
        await r.artifacts.save(saved, at);
        const r3 = workerStopped(r2.value.state, { outcome: "succeeded", at });
        assert.ok(r3.ok);
        const item = { type: "artifact" as const, id: saved.id, receipt: saved.receipt };
        const r4 = submitManifest(r3.value.state, {
          operationId: `del-${label}`,
          origin: "contract",
          check: "accepted",
          items: [item],
          digest: "sha256:" + hash(JSON.stringify([item])),
          trajectoryReceipt: "sql-evidence:sha256:" + hash(runId),
          at,
        });
        assert.ok(r4.ok);
        await r.taskRuns.save(r0.value.state, run.version);
        await r.taskRuns.save(r1.value.state, r0.value.state.version);
        await r.taskRuns.save(r2.value.state, r1.value.state.version);
        await r.taskRuns.save(r3.value.state, r2.value.state.version);
        await r.taskRuns.save(r4.value.state, r3.value.state.version);
      });

      const admitted = await members.measure(launch.value.batchId, key, "acc", `grade-${label}`);
      assert.ok(admitted.ok);
      const judged = await piJudge.run({ gradingId: admitted.value.gradingId });
      assert.ok(judged.ok);
      return launch.value.batchId;
    }

    const batchMicrovm = await runWithWorkerIsolation("microvm-run", "microsandbox", "microvm");
    const batchHost = await runWithWorkerIsolation("host-run", "host", "host");

    const report = await comparison.compare([batchMicrovm, batchHost]);
    assert.equal(report.ok, true);
    if (!report.ok) throw new Error(report.error.message);

    assert.equal(report.value.comparability.status, "warning");
    assert.ok(report.value.comparability.issues.some(i => i.field === "isolation" && i.severity === "warning"));
    assert.deepEqual(report.value.batches[0]!.workerIsolationTags, ["microvm"]);
    assert.deepEqual(report.value.batches[1]!.workerIsolationTags, ["host"]);
    assert.ok(report.value.batches[0]!.isolationTags.includes("worker:microvm"));
    assert.ok(report.value.batches[1]!.isolationTags.includes("worker:host"));
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SandboxV2TaskRunner passes codex prompt via stdin (never as extra positional arg after '-')", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grounds-codex-stdin-"));
  const fixture = await openLedger("sqlite");
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    let seq = 0;
    let clockMs = Date.parse(T0);
    const now = () => { clockMs += 1000; return new Date(clockMs).toISOString(); };
    const newId = () => `cx-${++seq}`;
    const ctx = { units, hash, now, newId };
    const shared = { units, clock: { now }, ids: { next: newId }, hash };

    const hostRuntime = new HostRuntimeAdapter();
    const router = new RuntimeRouter([{ backend: "host", runtime: hostRuntime, probe: probeHostRuntime }]);
    const throwingArchive = {} as unknown as CodeArchivePort;
    const agents = new AgentDefinitions(ctx, commandLineProviders, throwingArchive);
    const environments = new EnvironmentDefinitions(ctx, () => { throw new Error("unused"); }, async () => { throw new Error("unused"); }, router);
    const lifecycle = new SandboxLifecycle({ ...ctx, runtime: {} as never, router, ledgerId: async () => "l-cx" });
    const workers = new ManagedWorkers({ ...ctx, lifecycle });
    const tasks = new TaskDefinitions(shared);
    const exec = new TaskExecution({ ...shared, agents, lifecycle, recovery: {} as never, receipts: { async check() { return "accepted"; } } });

    const envRes = await environments.publishHost({ requestId: "env-cx", name: "cx-host", workdir: dir, expectedSeq: 0 });
    assert.ok(envRes.ok);
    const agRes = await agents.publish({ requestId: "ag-cx", name: "codex-agent", provider: "codex", expectedSeq: 0 });
    assert.ok(agRes.ok);
    const taskRes = await tasks.createTask({
      requestId: "task-cx",
      kind: "working",
      summary: "Echo codex stdin marker",
      criteria: [{ statement: "read stdin" }],
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      environmentDefinitionId: envRes.value.environmentId,
    });
    assert.ok(taskRes.ok);
    const started = await exec.startWork({
      requestId: "work-cx",
      taskDefinitionId: taskRes.value.taskId,
      taskRevisionId: taskRes.value.revisionId,
      workerMode: "managed",
      agent: { definitionId: agRes.value.agentId, revisionId: agRes.value.revisionId, repositoryPath: dir },
    });
    assert.ok(started.ok);

    let capturedDefaultArgv: readonly string[] = [];
    const runner = new SandboxV2TaskRunner({
      units,
      workers,
      router,
      providers: commandLineProviders,
      ledgerId: async () => "l-cx",
      now,
      newId,
      workspaceStagingRoot: () => dir,
      commandOverride: ({ defaultArgv }) => {
        capturedDefaultArgv = defaultArgv;
        // Read the entire prompt from stdin and emit a valid Codex JSONL response containing the task summary!
        return [
          process.execPath,
          "-e",
          `const fs = require("fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "STDIN_OK:" + input.task } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }));`,
        ];
      },
    });

    const ran = await runner.run({ runId: started.value.runId, policy: "host", workspaceHostDir: dir });
    assert.equal(ran.ok, true, ran.ok ? "" : ran.error.message);
    if (!ran.ok) throw new Error(ran.error.message);
    assert.equal(ran.value.status, "delivered");
    // Default codex argv must end with "-" (not have the prompt appended after "-")
    assert.equal(capturedDefaultArgv[capturedDefaultArgv.length - 1], "-");

    // Verify archived answer.md received the stdin payload
    const artifacts = await units.run("read", r => r.artifacts.listByTaskRun(started.value.runId));
    assert.equal(artifacts.length, 1);
    const chunk = await units.run("read", r => r.blobs.chunk(artifacts[0]!.files[0]!.content.digest, 0));
    assert.ok(chunk);
    assert.equal(Buffer.from(chunk).toString("utf8"), "STDIN_OK:Echo codex stdin marker");
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiJudgeService refuses missing/non-OCI configured grader environment instead of silently falling back", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-pj-env-"));
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    let seq = 0;
    const now = () => T0;
    const newId = () => `pj-${++seq}`;
    const ctx = { units, hash, now, newId };

    const throwingArchive = {} as unknown as CodeArchivePort;
    const repairs = new ArchiveRepairs({ units, clock: { now }, ids: { next: newId }, hash, archive: throwingArchive });
    const suites = new EvaluationSuites({
      ...ctx,
      archive: throwingArchive,
      repairs,
      capture: bytes => ({ digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), base64: Buffer.from(bytes).toString("base64") }),
    });
    const environments = new EnvironmentDefinitions(ctx, () => { throw new Error("unused"); }, async () => { throw new Error("unused"); });
    // Publish a HOST (non-OCI) environment and attach it to a builtin-pi-judge grader
    const hostEnv = await environments.publishHost({ requestId: "env-host-non-oci", name: "host-only", workdir: dir, expectedSeq: 0 });
    assert.ok(hostEnv.ok);
    const rules = new RuleDefinitions(ctx);
    const graderRes = await rules.publishBuiltinPiJudge({
      requestId: "gr-bad-env",
      name: "judge-with-host-env",
      rubric: "Grade it",
      scale: { form: "category", categories: ["Pass", "Fail"] },
      isolation: "container-readonly",
      environmentId: hostEnv.value.environmentId,
      environmentRevisionId: hostEnv.value.revisionId,
      expectedSeq: 0,
    });
    assert.ok(graderRes.ok);

    const suite = await suites.importSuite({
      requestId: "imp-bad-env",
      format: "grounds.suite-import/v1",
      name: "bad-env-suite",
      expectedSeq: 0,
      cases: [{
        key: "q1",
        kind: "working",
        title: "Q1",
        capture: "final-message",
        bindings: [{
          key: "b1",
          grader: { type: "ref", definitionId: graderRes.value.graderId, revisionId: graderRes.value.revisionId },
          materials: [],
        }],
      }],
    });
    assert.ok(suite.ok);

    // Seed delivered run for suite case q1
    const suiteRev = await units.run("read", r => r.definitions.getRevision(suite.value.suiteId, suite.value.revisionId));
    assert.ok(suiteRev);
    const taskRef = (suiteRev.content as { cases: Array<{ taskRevision: RevisionRef }> }).cases[0]!.taskRevision;
    let deliveryId = "";
    await units.run("write", async r => {
      const run = createTaskRun({ id: "run-bad-env", taskRevision: taskRef, workerMode: "none", retention: "release", at: T0 });
      assert.ok(run.ok);
      const r1 = start(run.value.state, { at: T0 });
      assert.ok(r1.ok);
      const saved = await archiveFiles(r, ctx, { id: "art-bad-env", runId: "run-bad-env", slot: "answer" }, [{ path: "answer.md", source: utf8Source("hi") }]);
      await r.artifacts.save(saved, T0);
      deliveryId = saved.id;
      const item = { type: "artifact" as const, id: saved.id, receipt: saved.receipt };
      const r2 = submitManifest(r1.value.state, {
        operationId: "del-bad-env",
        origin: "caller",
        check: "accepted",
        items: [item],
        digest: "sha256:" + hash(JSON.stringify([item])),
        at: T0,
      });
      assert.equal(r2.ok, true, r2.ok ? "" : r2.error.message);
      await r.taskRuns.create(run.value.state);
      await r.taskRuns.save(r1.value.state, run.value.state.version);
      await r.taskRuns.save(r2.value.state, r1.value.state.version);
    });

    const measured = await suites.measure({
      requestId: "meas-bad-env",
      suiteId: suite.value.suiteId,
      seq: 1,
      caseKey: "q1",
      bindingKey: "b1",
      runId: "run-bad-env",
      deliveryId,
    }, dir);
    assert.ok(measured.ok && "gradingId" in measured.value);

    let executorCalled = false;
    const piJudge = new PiJudgeService({
      ctx,
      ledgerId: async () => "l-pj",
      executor: {
        async runTextNoTools() { executorCalled = true; throw new Error("should not run"); },
        async runContainerReadonly() { executorCalled = true; throw new Error("should not run"); },
      },
    });
    const judged = await piJudge.run({ gradingId: measured.value.gradingId });
    assert.equal(judged.ok, false);
    assert.equal(judged.error.code, "unsupported");
    assert.match(judged.error.message, /grounds\.oci\/v1/);
    assert.equal(executorCalled, false);
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiJudgeRunner: custom OCI image auto-selects 'image', coding candidate mounts RO checkout, and secretSlots inject into ensureUp", async () => {
  // 1. Custom non-default OCI image auto-selects "image" when no GROUNDS_PI_CLI override is set
  const prevOverride = process.env.GROUNDS_PI_CLI;
  delete process.env.GROUNDS_PI_CLI;
  try {
    const customImg = resolveHostPiBundle({ policy: "auto", image: "ghcr.io/team/custom-pi:2" });
    assert.equal(customImg, undefined, "custom non-default OCI image should auto-select image mode");
    const explicitImage = resolveHostPiBundle({ policy: "image", image: "node:22-alpine" });
    assert.equal(explicitImage, undefined);
  } finally {
    if (prevOverride !== undefined) process.env.GROUNDS_PI_CLI = prevOverride;
  }

  // 2. Coding candidate delivery checkout + TLS secretSlots injection in runContainerReadonly
  const repoDir = mkdtempSync(join(tmpdir(), "grounds-pj-coding-repo-"));
  const remoteDir = mkdtempSync(join(tmpdir(), "grounds-pj-coding-remote-"));
  try {
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" };
    execFileSync("git", ["init", "--bare", "-q", remoteDir], { env: gitEnv });
    execFileSync("git", ["init", "-q", repoDir], { env: gitEnv });
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", remoteDir], { env: gitEnv });
    writeFileSync(join(repoDir, "hello.txt"), "frozen-candidate-v1\n");
    execFileSync("git", ["-C", repoDir, "add", "hello.txt"], { env: gitEnv });
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "v1"], { env: gitEnv });
    const commit1 = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", env: gitEnv }).trim();
    const archive = new GitTagArchive();
    const archived = await archive.archive({ repositoryPath: repoDir, remote: "origin", deliveryId: `d-reg-${commit1.slice(0, 12)}`, commit: commit1 });
    assert.equal(archived.status, "confirmed");
    // Make a second commit that MUST NOT appear in the frozen candidate checkout
    writeFileSync(join(repoDir, "hello.txt"), "later-unreleased-v2\n");
    execFileSync("git", ["-C", repoDir, "add", "hello.txt"], { env: gitEnv });
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "v2"], { env: gitEnv });

    let observedSpec: SandboxLaunchSpec | undefined;
    let checkedDeliveryContent: string | undefined;
    let exposedDotGit = false;
    const memRuntime = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    const origEnsureUp = memRuntime.ensureUp.bind(memRuntime);
    memRuntime.ensureUp = async (owner, spec) => {
      observedSpec = spec;
      const deliveryMount = spec.mounts.find(m => m.guestPath === "/grounds-delivery");
      assert.ok(deliveryMount && deliveryMount.mode === "ro");
      checkedDeliveryContent = readFileSync(join(deliveryMount.hostPath, "hello.txt"), "utf8");
      exposedDotGit = existsSync(join(deliveryMount.hostPath, ".git"));
      return origEnsureUp(owner, spec);
    };
    const origStartJob = memRuntime.startJob.bind(memRuntime);
    memRuntime.startJob = async (owner, instanceId, spec) => {
      const started = await origStartJob(owner, instanceId, spec);
      const verdict = JSON.stringify({ grade: { form: "category", category: "Pass" }, rationale: "Verified frozen commit" });
      memRuntime.appendJobLog(owner, instanceId, started.jobId, JSON.stringify({ type: "message_end", message: { role: "assistant", content: verdict } }) + "\n");
      memRuntime.appendJobLog(owner, instanceId, started.jobId, JSON.stringify({ type: "agent_settled", aborted: false }) + "\n");
      memRuntime.completeJob(owner, instanceId, started.jobId, 0);
      return started;
    };

    const runner = new PiJudgeRunner({
      archive,
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: memRuntime }),
      containerPiCommand: ({ prompt }) => ["fake-pi", prompt],
      resolveSecret: envVar => (envVar === "JUDGE_API_KEY" ? "sk-secret-value-in-memory" : undefined),
    });

    const result = await runner.runContainerReadonly({
      gradingId: "gr-coding-1",
      ledgerId: "l-coding",
      prompt: "{}",
      environment: {
        format: "grounds.oci/v1",
        image: "node:22-alpine",
        network: { mode: "default" },
        secretSlots: [{ name: "judge", envVar: "JUDGE_API_KEY", allowedHosts: ["api.openai.com"] }],
      },
      deliveryFiles: [],
      deliveryCandidate: { id: `d-reg-${commit1.slice(0, 12)}`, repositoryPath: repoDir, commit: commit1, receipt: archived.receipt },
      graderMaterials: [],
    });

    assert.equal(result.exitCode, 0);
    assert.equal(checkedDeliveryContent, "frozen-candidate-v1\n", "RO /grounds-delivery must hold exact frozen commit1, not HEAD v2");
    assert.equal(exposedDotGit, false, "RO /grounds-delivery must not leak .git metadata or commit messages");
    assert.ok(observedSpec?.secrets?.length === 1);
    assert.equal(observedSpec!.secrets![0]!.slot.envVar, "JUDGE_API_KEY");
    assert.equal(observedSpec!.secrets![0]!.value, "sk-secret-value-in-memory");
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(remoteDir, { recursive: true, force: true });
  }
});

test("Suite Binding includeTrace binds worker-trace-events digest into GradingRecord.materials and passes ExperimentResults adoption", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grounds-trace-mat-"));
  const fixture = await openLedger("sqlite");
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    let seq = 0;
    let clockMs = Date.parse(T0);
    const now = () => { clockMs += 1000; return new Date(clockMs).toISOString(); };
    const newId = () => `tm-${++seq}`;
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
    const oci = await environments.publishOci({ requestId: "env-tm", name: "tm-env", image: "node:22-alpine", network: { mode: "default" }, expectedSeq: 0 });
    assert.ok(oci.ok);
    const experiments = new ExperimentPlans({ ...ctx, repairs, source: throwingArchive });
    const members = new ExperimentMembers(ctx, agents, new ExperimentGrading(ctx, throwingArchive, repairs));
    const comparison = new ExperimentComparison(ctx);

    // Grader does NOT set includeTrace; the Binding overrides includeTrace: "events"
    const suite = await suites.importSuite({
      requestId: "imp-tm",
      format: "grounds.suite-import/v1",
      name: "trace-binding-suite",
      expectedSeq: 0,
      cases: [{
        key: "q1",
        kind: "working",
        title: "Q1",
        capture: "final-message",
        environmentDefinitionId: oci.value.environmentId,
        bindings: [{
          key: "tool-audit",
          includeTrace: "events",
          grader: {
            type: "builtin-pi-judge",
            isolation: "text-no-tools",
            rubric: "Check tool usage",
            scale: { form: "category", categories: ["Pass", "Fail"] },
          },
          materials: [],
        }],
      }],
    });
    assert.ok(suite.ok);

    const ag = await agents.publish({ requestId: "ag-tm", name: "pi-tm", provider: "pi", expectedSeq: 0 });
    assert.ok(ag.ok);
    const def = await experiments.define({
      requestId: "def-tm",
      name: "exp-tm",
      suiteId: suite.value.suiteId,
      seq: 1,
      agentId: ag.value.agentId,
      agentRevisionId: ag.value.revisionId,
      repositoryPath: dir,
    });
    assert.ok(def.ok);
    const launch = await experiments.launch({ requestId: "launch-tm", experimentId: def.value.experimentId, repeatCount: 1, taskConcurrency: 1 });
    assert.ok(launch.ok);
    const next = await members.next(launch.value.batchId);
    assert.ok(next.ok && next.value.state === "started");
    const { runId, executionId, key } = next.value;

    const eventsJsonl = JSON.stringify({ kind: "tool-call", callId: "tc1", tool: "kb_search" }) + "\n";
    let expectedEventsDigest = "";
    await units.run("write", async r => {
      const run = await r.taskRuns.get(runId, { lock: true });
      const exec = await r.executions.get(executionId, { lock: true });
      assert.ok(run && exec);
      const at = now();
      const rawRef = await r.blobs.put(utf8Source(eventsJsonl));
      const evRef = await r.blobs.put(utf8Source(eventsJsonl));
      expectedEventsDigest = evRef.digest;

      // Update managed-worker intent with frozen trace descriptor so gateEvidence() resolves it
      const [mw] = await r.intents.listForSubject("managed-worker", "task_run", runId);
      assert.ok(mw);
      await r.intents.save({
        ...mw,
        payload: {
          ...(mw.payload as Record<string, unknown>),
          executionId,
          trace: {
            format: "grounds.provider-trace/v1",
            provider: "pi",
            raw: rawRef,
            events: evRef,
            records: 1,
            convertedRecords: 1,
            eventCount: 1,
            omissions: { invalidUtf8: 0, invalidJson: 0, oversized: 0, unknownRecords: 0, unknownParts: 0, unserializableParts: 0 },
          },
        },
        updatedAt: at,
        version: mw.version + 1,
      }, mw.version);

      const s1 = start(run, { at });
      assert.ok(s1.ok);
      const s2 = registerManagedWorker(s1.value.state, { executionId, at });
      assert.ok(s2.ok);
      const saved = await archiveFiles(r, ctx, { id: "art-tm", runId, slot: "answer", executionId }, [{ path: "answer.md", source: utf8Source("Final answer") }]);
      await r.artifacts.save(saved, at);
      const wStop = workerStopped(s2.value.state, { outcome: "succeeded", at });
      assert.ok(wStop.ok);
      const item = { type: "artifact" as const, id: saved.id, receipt: saved.receipt };
      const del = submitManifest(wStop.value.state, {
        operationId: "del-tm",
        origin: "contract",
        check: "accepted",
        items: [item],
        digest: "sha256:" + hash(JSON.stringify([item])),
        trajectoryReceipt: `sql-evidence:${rawRef.digest}`,
        at,
      });
      assert.ok(del.ok);
      await r.taskRuns.save(s1.value.state, run.version);
      await r.taskRuns.save(s2.value.state, s1.value.state.version);
      await r.taskRuns.save(wStop.value.state, s2.value.state.version);
      await r.taskRuns.save(del.value.state, wStop.value.state.version);
    });

    const admitted = await members.measure(launch.value.batchId, key, "tool-audit", "grade-tm-1");
    assert.ok(admitted.ok);

    // GradingRecord.materials MUST pin worker-trace-events with exact digest!
    const gradingRec = await units.run("read", r => r.gradings.get(admitted.value.gradingId));
    assert.ok(gradingRec);
    assert.ok(
      gradingRec.materials.some(m => m.id === "worker-trace-events" && m.digest === expectedEventsDigest),
      "GradingRecord.materials must include worker-trace-events digest when binding enables includeTrace",
    );

    let sawTraceInPrompt = false;
    const piJudge = new PiJudgeService({
      ctx,
      ledgerId: async () => "l-tm",
      executor: {
        async runTextNoTools(req) {
          const parsed = JSON.parse(req.prompt) as { workerTrace?: { mode: string; eventsJsonl?: string } };
          sawTraceInPrompt = parsed.workerTrace?.mode === "events" && Boolean(parsed.workerTrace.eventsJsonl?.includes("kb_search"));
          const msg = JSON.stringify({ grade: { form: "category", category: "Pass" }, rationale: "Saw kb_search tool call" });
          return {
            isolation: "text-no-tools",
            piVersion: "1.1.0",
            exitCode: 0,
            providerFailed: false,
            finalMessage: msg,
            rawStdout: Buffer.from(msg, "utf8"),
            rawStderr: Buffer.alloc(0),
            normalizedEventsJsonl: Buffer.from(msg + "\n", "utf8"),
            metrics: { wallDurationMs: 50, usageCoverage: "complete", reportedTurns: 1, totalTokens: 40 },
            observedToolCalls: 0,
          };
        },
        async runContainerReadonly() { throw new Error("unused"); },
      },
    });
    const judged = await piJudge.run({ gradingId: admitted.value.gradingId });
    assert.ok(judged.ok);
    assert.equal(sawTraceInPrompt, true);
    assert.equal(judged.value.judgeMetadata.traceIncluded, "events");
    assert.equal(judged.value.judgeMetadata.piVersion, "1.1.0");

    // Verify adoptGrading adopts this trace-bound grading cleanly in ExperimentResults (via ExperimentComparison)
    const inspect = await (new (await import("../src/work/application/experiment-results.js")).ExperimentResults(ctx)).inspect(launch.value.batchId);
    assert.ok(inspect.ok && "batch" in inspect.value);
    assert.equal(inspect.value.counts.fullyGraded, 1);
    assert.equal(inspect.value.dimensions[0]!.adopted, 1);
    assert.equal(inspect.value.dimensions[0]!.categories.Pass, 1);
    assert.ok(comparison);
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
