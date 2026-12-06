import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acceptExecution,
  attachSandbox,
  beginExecution,
  claimRunner,
  createDefinition,
  createTaskRun,
  markReady,
  prepareExecution,
  publishRevision,
  refOf,
  requestSandbox,
  type RevisionRef,
} from "../src/work/domain/index.js";
import { composeWork } from "../src/work/composition.js";
import { ContainerIntervention } from "../src/work/application/container-intervention.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { executeWorkCommand, WORK_WRITE_ACTIONS } from "../src/work/entry/work-cli.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { probeMicrosandbox } from "../src/work/adapters/microsandbox/index.js";
import { openLedger } from "./backends.js";
import { hash } from "./work-fixtures.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

const T0 = "2026-12-07T01:00:00.000Z";
const D_A = `sha256:${"a".repeat(64)}`;

async function seedManagedRun(units: SqlWorkUnitOfWork, opts: { runId: string; sandboxId: string; instanceId: string; inExperiment?: boolean }) {
  await units.run("write", async r => {
    const taskDef = createDefinition({ id: `task-${opts.runId}`, kind: "task", name: "demo", at: T0 });
    assert.ok(taskDef.ok);
    await r.definitions.create(taskDef.value.state);
    const taskRev = publishRevision(taskDef.value.state, {
      revisionId: `task-rev-${opts.runId}`,
      expectedSeq: 0,
      at: T0,
      content: { kind: "working", schemaVersion: 1, summary: "demo task", criteria: [{ id: "c1", statement: "done" }] },
    }, hash);
    assert.ok(taskRev.ok);
    await r.definitions.save(taskRev.value.state, taskDef.value.state.version);
    await r.definitions.addRevision(taskRev.value.outcome);

    const agentRef: RevisionRef = { kind: "agent", definitionId: "agent-1", revisionId: "agent-rev-1", seq: 1, digest: D_A };
    const runDec = createTaskRun({
      id: opts.runId,
      taskRevision: refOf(taskRev.value.outcome),
      workerMode: "managed",
      retention: "keep",
      at: T0,
    });
    assert.ok(runDec.ok);
    await r.taskRuns.create(runDec.value.state);
    const attached = attachSandbox(runDec.value.state, { sandboxId: opts.sandboxId, at: T0 });
    assert.ok(attached.ok);
    await r.taskRuns.save(attached.value.state, runDec.value.state.version);
    if (opts.inExperiment) {
      await r.intents.register({
        id: `exp-intent-${opts.runId}`,
        requestId: `exp-req-${opts.runId}`,
        requestHash: D_A,
        kind: "start-experiment-member",
        subject: { type: "task_run", id: opts.runId },
        state: "completed",
        payload: { experimentRunId: "exp-1", caseKey: "case-1", repeatIndex: 0 },
        result: { runId: opts.runId },
        createdAt: T0,
        updatedAt: T0,
        version: 1,
      });
    }

    const sbReq = requestSandbox({
      id: opts.sandboxId,
      owner: { type: "task_run", id: opts.runId },
      retention: "keep",
      location: { hostId: "test-host", daemonId: "microsandbox-local", runtimeId: "microsandbox-local" },
      at: T0,
    });
    assert.ok(sbReq.ok);
    await r.sandboxes.create(sbReq.value.state);
    const sbReady = markReady(sbReq.value.state, {
      workspace: { ref: "ws-1", origin: "own" },
      runtime: { instanceId: opts.instanceId, environmentRevisionId: "env-rev-1", backend: "microsandbox", isolation: "microvm" },
      at: T0,
    });
    assert.ok(sbReady.ok);
    await r.sandboxes.save(sbReady.value.state, sbReq.value.state.version);

    const acc = acceptExecution({
      id: `exec-${opts.runId}`,
      owner: { type: "task_run", id: opts.runId },
      role: "worker",
      agentRevision: agentRef,
      capabilities: { resume: false, verifiableStop: true, events: "partial" },
      at: T0,
    });
    assert.ok(acc.ok);
    await r.executions.create(acc.value.state);
    const prep = prepareExecution(acc.value.state, { sandboxId: opts.sandboxId, at: T0 });
    assert.ok(prep.ok);
    await r.executions.save(prep.value.state, acc.value.state.version);
    const claim = claimRunner(prep.value.state, { runnerId: "runner-1", at: T0 });
    assert.ok(claim.ok);
    await r.executions.save(claim.value.state, prep.value.state.version);
    const running = beginExecution(claim.value.state, { runnerId: "runner-1", at: T0 });
    assert.ok(running.ok);
    await r.executions.save(running.value.state, claim.value.state.version);
  });
}

test("ContainerIntervention: read-only logs stay autonomous; openShell & steer record audited human-assisted trail; experiment runs reject forbidden", async () => {
  const fixture = await openLedger("sqlite");
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    const runtime = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    const ledgerId = async () => (await fixture.store.inspect()).database_id;
    const router = new RuntimeRouter([
      { backend: "microsandbox", runtime, probe: async () => ({ available: true }) },
    ]);
    let seq = 0;
    let tick = 0;
    const intervention = new ContainerIntervention({
      ctx: {
        units,
        hash,
        now: () => new Date(Date.parse(T0) + (++tick) * 1000).toISOString(),
        newId: () => `int-id-${++seq}`,
      },
      router,
      ledgerId,
    });

    const lid = await ledgerId();
    const devInst = await runtime.ensureUp({ ledgerId: lid, sandboxId: "sb-dev" }, {
      environment: { format: "grounds.oci/v1", image: "alpine:latest", network: { mode: "disabled" } },
      mounts: [],
      detached: true,
    });
    const job = await runtime.startJob({ ledgerId: lid, sandboxId: "sb-dev" }, devInst.instanceId, {
      argv: ["sh", "-c", "sleep 60"],
      mode: "headless",
    });
    await seedManagedRun(units, { runId: "run-dev", sandboxId: "sb-dev", instanceId: devInst.instanceId });

    // 1. Read-only log observation NEVER flips autonomy
    const logs = await intervention.readLogs({ runId: "run-dev", jobId: job.jobId, runtime });
    assert.ok(logs.ok);
    assert.equal(logs.value.autonomy, "autonomous");
    assert.ok(logs.value.chunks.length > 0);
    const beforeSummary = await intervention.inspect("run-dev");
    assert.ok(beforeSummary.ok);
    assert.equal(beforeSummary.value.autonomy, "autonomous");
    assert.equal(beforeSummary.value.interventions.length, 0);
    assert.deepEqual(beforeSummary.value.runtime, { backend: "microsandbox", isolation: "microvm", instanceId: devInst.instanceId });

    // 2. Level 1 openShell flips autonomy to human-assisted and closes audit record on detach()
    const opened = await intervention.openShell({
      requestId: "req-shell-1",
      runId: "run-dev",
      actor: "web-ui",
      reason: "check failing test dependency",
      runtime,
    });
    assert.ok(opened.ok);
    assert.equal(opened.value.intervention.autonomy, "human-assisted");
    assert.equal(opened.value.session.access, "interactive");
    await opened.value.session.resize!(40, 120);
    await opened.value.session.writeStdin!(new TextEncoder().encode("ls\n"));
    await opened.value.session.detach();

    // Container stays running after detach, and intervention record is closed
    assert.equal((await runtime.observe({ ledgerId: lid, sandboxId: "sb-dev" }))?.state, "running");
    const afterShell = await intervention.inspect("run-dev");
    assert.ok(afterShell.ok);
    assert.equal(afterShell.value.autonomy, "human-assisted");
    assert.equal(afterShell.value.interventions.length, 1);
    assert.equal(afterShell.value.interventions[0]?.kind, "container-shell");
    assert.ok(afterShell.value.interventions[0]?.endedAt);

    // 3. Level 2 steer kills running job and appends stop-and-steer audit record
    const steered = await intervention.steer({
      requestId: "req-steer-1",
      runId: "run-dev",
      actor: "cli",
      instruction: "Fix the edge case in parser.ts instead of rewriting tests",
      activeJob: { runtime, jobId: job.jobId },
    });
    assert.ok(steered.ok);
    assert.equal(steered.value.stoppedJobId, job.jobId);
    assert.notEqual((await runtime.inspectJob({ ledgerId: lid, sandboxId: "sb-dev" }, devInst.instanceId, job.jobId)).state, "running");
    const afterSteer = await intervention.inspect("run-dev");
    assert.ok(afterSteer.ok);
    assert.equal(afterSteer.value.interventions.length, 2);
    assert.equal(afterSteer.value.interventions[1]?.kind, "stop-and-steer");

    // 4. Evaluation batch (experiment) run hard-rejects ALL write interventions BEFORE touching container
    const expInst = await runtime.ensureUp({ ledgerId: lid, sandboxId: "sb-exp" }, {
      environment: { format: "grounds.oci/v1", image: "alpine:latest", network: { mode: "disabled" } },
      mounts: [],
      detached: true,
    });
    await seedManagedRun(units, { runId: "run-exp", sandboxId: "sb-exp", instanceId: expInst.instanceId, inExperiment: true });

    const expShell = await intervention.openShell({ requestId: "req-exp-shell", runId: "run-exp", actor: "web-ui", runtime });
    assert.equal(expShell.ok, false);
    assert.equal(expShell.error.code, "forbidden");

    const expSteer = await intervention.steer({ requestId: "req-exp-steer", runId: "run-exp", actor: "cli", instruction: "help" });
    assert.equal(expSteer.ok, false);
    assert.equal(expSteer.error.code, "forbidden");
  } finally {
    await fixture.close();
  }
});

test("CLI entry: define-oci-environment, runtime-select, intervene, end-intervention, steer, and interventions round-trip", async () => {
  const fixture = await openLedger("sqlite");
  const tmpDir = mkdtempSync(join(tmpdir(), "grounds-m1d-cli-"));
  try {
    const app = composeWork(fixture.store);
    const units = new SqlWorkUnitOfWork(fixture.store);
    const slotsPath = join(tmpDir, "slots.json");
    writeFileSync(slotsPath, JSON.stringify([
      { name: "openai", envVar: "OPENAI_API_KEY", allowedHosts: ["api.openai.com"], headerFields: ["authorization"] },
    ]));

    const runCli = (positionals: string[], values: Record<string, string | boolean | string[]> = {}) =>
      executeWorkCommand(
        { positionals, values },
        {
          app,
          cwd: tmpDir,
          readFile: p => readFileSync(p, "utf8"),
          artifactFile: async () => { throw new Error("unused"); },
        },
      );

    assert.ok(WORK_WRITE_ACTIONS.has("work:define-oci-environment"));
    assert.ok(WORK_WRITE_ACTIONS.has("work:intervene"));
    assert.ok(WORK_WRITE_ACTIONS.has("work:end-intervention"));
    assert.ok(WORK_WRITE_ACTIONS.has("work:steer"));

    // 1. Publish grounds.oci/v1 environment via CLI
    const published = await runCli(["work", "define-oci-environment"], {
      "operation-id": "op-oci-1",
      name: "node22-eval",
      image: "node:22-alpine",
      cpus: "2",
      "memory-mib": "512",
      workdir: "/workspace",
      network: "allowlist",
      "allow-host": ["api.openai.com"],
      "secret-slots": slotsPath,
    }) as { environmentId: string; seq: number };
    assert.equal(published.seq, 1);

    // 2. Dry-run runtime-select: docker must refuse secretSlots + allowlist
    await assert.rejects(
      () => runCli(["work", "runtime-select"], { environment: published.environmentId, revision: "1", runtime: "docker" }),
      /TLS proxy|allowlist/i,
    );

    // On Apple Silicon / KVM hosts where Microsandbox is available, auto selects microsandbox + microvm
    const msbProbe = await probeMicrosandbox();
    if (msbProbe.available) {
      const selected = await runCli(["work", "runtime-select"], { environment: published.environmentId, revision: "1", runtime: "auto" }) as { backend: string; isolation: string };
      assert.equal(selected.backend, "microsandbox");
      assert.equal(selected.isolation, "microvm");
    }

    // 3. Seed a managed dev run and exercise CLI intervene -> interventions -> end-intervention -> steer
    await seedManagedRun(units, { runId: "run-cli-dev", sandboxId: "sb-cli-dev", instanceId: "inst-cli-1" });

    const before = await runCli(["work", "interventions"], { run: "run-cli-dev" }) as { autonomy: string; interventions: unknown[] };
    assert.equal(before.autonomy, "autonomous");
    assert.equal(before.interventions.length, 0);

    const started = await runCli(["work", "intervene"], {
      "operation-id": "op-int-1",
      run: "run-cli-dev",
      kind: "container-shell",
      actor: "cli",
      reason: "inspect build error",
    }) as { interventionId: string; autonomy: string };
    assert.equal(started.autonomy, "human-assisted");

    const ended = await runCli(["work", "end-intervention"], {
      "operation-id": "op-int-end-1",
      run: "run-cli-dev",
      intervention: started.interventionId,
    }) as { endedAt: string };
    assert.ok(ended.endedAt);

    const steered = await runCli(["work", "steer"], {
      "operation-id": "op-steer-1",
      run: "run-cli-dev",
      instruction: "Add missing null check in router",
    }) as { kind: string; instruction: string };
    assert.equal(steered.kind, "stop-and-steer");
    assert.equal(steered.instruction, "Add missing null check in router");

    const after = await runCli(["work", "interventions"], { run: "run-cli-dev" }) as { autonomy: string; interventions: unknown[] };
    assert.equal(after.autonomy, "human-assisted");
    assert.equal(after.interventions.length, 2);

    // 4. Experiment run rejects CLI work intervene with AUTH_FAILED (forbidden)
    await seedManagedRun(units, { runId: "run-cli-exp", sandboxId: "sb-cli-exp", instanceId: "inst-cli-2", inExperiment: true });
    await assert.rejects(
      () => runCli(["work", "intervene"], { "operation-id": "op-exp-int", run: "run-cli-exp", kind: "container-shell" }),
      /forbid human intervention/i,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await fixture.close();
  }
});
