import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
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
import { WorkbenchQueries } from "../src/work/application/workbench-queries.js";
import { executeWorkCommand, WORK_WRITE_ACTIONS, workHelp } from "../src/work/entry/work-cli.js";
import type { CliTerminalIO } from "../src/work/entry/cli-shell.js";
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

test("CLI native PTY shell (`grounds work shell`): bridges TTY I/O & resize, restores raw mode, detaches without killing container, and guards experiments", async () => {
  assert.ok(WORK_WRITE_ACTIONS.has("work:shell"));
  assert.match(workHelp(), /work shell --run RUN/);

  const fixture = await openLedger("sqlite");
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    const ledgerId = async () => (await fixture.store.inspect()).database_id;
    const baseApp = composeWork(fixture.store);
    const memoryRuntime = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    // Wrap openInteractiveShell with a live bidirectional PTY stream (mirrors real Microsandbox/Docker PTY)
    const recordedResizes: Array<{ rows: number; cols: number }> = [];
    const recordedShellOpts: Array<{ cwd?: string; argv?: readonly string[] }> = [];
    const origOpenShell = memoryRuntime.openInteractiveShell.bind(memoryRuntime);
    memoryRuntime.openInteractiveShell = async (owner, instanceId, opts) => {
      recordedShellOpts.push(opts ?? {});
      const base = await origOpenShell(owner, instanceId, opts);
      const queue: Array<import("../src/work/ports/index.js").TerminalEvent> = [];
      let waiter: (() => void) | undefined;
      let closed = false;
      const push = (ev: import("../src/work/ports/index.js").TerminalEvent) => {
        queue.push(ev);
        const w = waiter;
        waiter = undefined;
        w?.();
      };
      push({
        type: "output",
        chunk: { cursor: "0", timestamp: Date.now(), source: "output", data: new TextEncoder().encode("ready$\n") },
      });
      const events: AsyncIterable<import("../src/work/ports/index.js").TerminalEvent> = {
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (queue.length > 0) {
              const ev = queue.shift()!;
              yield ev;
              if (ev.type === "completed") return;
              continue;
            }
            if (closed) return;
            await new Promise<void>(resolve => { waiter = resolve; });
          }
        },
      };
      return {
        access: "interactive",
        events,
        async writeStdin(data: Uint8Array) {
          await base.writeStdin?.(data);
          const text = new TextDecoder().decode(data);
          push({ type: "output", chunk: { cursor: "1", timestamp: Date.now(), source: "output", data } });
          if (text.includes("exit")) {
            closed = true;
            push({ type: "completed", observation: { jobId: "shell-live", state: "exited", exitCode: 0 } });
          }
        },
        async resize(rows: number, cols: number) {
          recordedResizes.push({ rows, cols });
          await base.resize?.(rows, cols);
        },
        async detach() {
          closed = true;
          const w = waiter;
          waiter = undefined;
          w?.();
          await base.detach();
        },
      };
    };
    const router = new RuntimeRouter([
      { backend: "microsandbox", runtime: memoryRuntime, probe: async () => ({ available: true }) },
    ]);
    const workbench = new WorkbenchQueries({ ctx: { units, hash, now: () => T0, newId: () => "wb-cli-shell" }, router, ledgerId });
    const app = { ...baseApp, runtimeRouter: router, workbench };

    const lid = await ledgerId();
    const ociEnv = { format: "grounds.oci/v1" as const, image: "alpine:latest", network: { mode: "default" as const } };

    // 1. Seed a running managed dev container + run
    const devOwner = { ledgerId: lid, sandboxId: "sb-shell-dev" };
    const devInst = await memoryRuntime.ensureUp(devOwner, { environment: ociEnv, mounts: [], detached: true });
    await seedManagedRun(units, { runId: "run-shell-dev", sandboxId: "sb-shell-dev", instanceId: devInst.instanceId });

    // Virtual TTY with raw mode & resize tracking
    const makeVirtualTerminal = (signal?: AbortSignal) => {
      const rawModes: boolean[] = [];
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode(mode: boolean) { rawModes.push(mode); },
      });
      const outChunks: Buffer[] = [];
      const stdout = Object.assign(new PassThrough(), {
        isTTY: true,
        rows: 24,
        columns: 80,
      });
      stdout.on("data", chunk => outChunks.push(Buffer.from(chunk)));
      const errChunks: Buffer[] = [];
      const stderr = new PassThrough();
      stderr.on("data", chunk => errChunks.push(Buffer.from(chunk)));
      const terminal: CliTerminalIO = { stdin, stdout, stderr, ...(signal ? { signal } : {}) };
      return {
        terminal,
        stdin,
        stdout,
        rawModes,
        outText: () => Buffer.concat(outChunks).toString("utf8"),
        errText: () => Buffer.concat(errChunks).toString("utf8"),
      };
    };

    const vt1 = makeVirtualTerminal();
    const shellPromise = executeWorkCommand(
      {
        positionals: ["work", "shell"],
        values: {
          "operation-id": "op-shell-1",
          run: "run-shell-dev",
          workdir: "/workspace",
          cmd: ["/bin/sh"],
          reason: "inspect failing test",
        },
      },
      {
        app,
        cwd: process.cwd(),
        readFile: () => { throw new Error("unused"); },
        artifactFile: async () => { throw new Error("unused"); },
        terminal: vt1.terminal,
      },
    ) as Promise<{
      runId: string;
      interventionId: string;
      autonomy: string;
      instanceId: string;
      backend: string;
      detached: boolean;
      exitCode?: number;
    }>;

    // Wait briefly for attach banner, send resize + stdin command, then exit shell
    await new Promise(r => setTimeout(r, 20));
    vt1.stdout.rows = 40;
    vt1.stdout.columns = 120;
    vt1.stdout.emit("resize");
    vt1.stdin.write("echo hello-cli-pty\n");
    vt1.stdin.write("exit\n");

    const res1 = await shellPromise;
    assert.equal(res1.runId, "run-shell-dev");
    assert.equal(res1.autonomy, "human-assisted");
    assert.equal(res1.instanceId, devInst.instanceId);
    assert.equal(res1.backend, "microsandbox");
    assert.equal(res1.detached, true);
    assert.equal(res1.exitCode, 0);
    assert.match(vt1.errText(), /Attached to microsandbox container/);
    assert.match(vt1.outText(), /hello-cli-pty/);
    assert.deepEqual(recordedShellOpts[0], { cwd: "/workspace", argv: ["/bin/sh"] });
    assert.deepEqual(recordedResizes, [{ rows: 24, cols: 80 }, { rows: 40, cols: 120 }]);
    // Raw mode must be enabled on attach and restored to false on exit
    assert.deepEqual(vt1.rawModes, [true, false]);

    // Container must remain running after detach, and intervention must be cleanly closed
    const observed1 = await memoryRuntime.observe(devOwner);
    assert.equal(observed1?.state, "running");
    const summary1 = await app.intervention.inspect("run-shell-dev");
    assert.ok(summary1.ok);
    assert.equal(summary1.value.autonomy, "human-assisted");
    assert.equal(summary1.value.interventions.length, 1);
    assert.equal(summary1.value.interventions[0]?.kind, "container-shell");
    assert.ok(summary1.value.interventions[0]?.endedAt, "detaching CLI shell must close the intervention record");

    // 2. AbortSignal / external SIGTERM cleanly detaches without killing the container
    const ac = new AbortController();
    const vt2 = makeVirtualTerminal(ac.signal);
    const shellPromise2 = executeWorkCommand(
      {
        positionals: ["work", "shell"],
        values: { "operation-id": "op-shell-2", run: "run-shell-dev" },
      },
      {
        app,
        cwd: process.cwd(),
        readFile: () => { throw new Error("unused"); },
        artifactFile: async () => { throw new Error("unused"); },
        terminal: vt2.terminal,
      },
    ) as Promise<{ detached: boolean }>;

    await new Promise(r => setTimeout(r, 20));
    ac.abort();
    const res2 = await shellPromise2;
    assert.equal(res2.detached, true);
    assert.deepEqual(vt2.rawModes, [true, false]);
    assert.equal((await memoryRuntime.observe(devOwner))?.state, "running");
    const summary2 = await app.intervention.inspect("run-shell-dev");
    assert.ok(summary2.ok);
    assert.equal(summary2.value.interventions.length, 2);
    assert.ok(summary2.value.interventions[1]?.endedAt);

    // 3. Experiment run MUST be rejected before touching runtime or polluting autonomy
    const expOwner = { ledgerId: lid, sandboxId: "sb-shell-exp" };
    const expInst = await memoryRuntime.ensureUp(expOwner, { environment: ociEnv, mounts: [], detached: true });
    await seedManagedRun(units, { runId: "run-shell-exp", sandboxId: "sb-shell-exp", instanceId: expInst.instanceId, inExperiment: true });
    const vtExp = makeVirtualTerminal();
    await assert.rejects(
      () => executeWorkCommand(
        {
          positionals: ["work", "shell"],
          values: { "operation-id": "op-shell-exp", run: "run-shell-exp" },
        },
        {
          app,
          cwd: process.cwd(),
          readFile: () => { throw new Error("unused"); },
          artifactFile: async () => { throw new Error("unused"); },
          terminal: vtExp.terminal,
        },
      ),
      /forbid interactive container shells/i,
    );
    assert.deepEqual(vtExp.rawModes, []);
    const expSummary = await app.intervention.inspect("run-shell-exp");
    assert.ok(expSummary.ok);
    assert.equal(expSummary.value.autonomy, "autonomous");
    assert.equal(expSummary.value.interventions.length, 0);

    // 4. Stopped container fails cleanly without polluting autonomy
    const stoppedOwner = { ledgerId: lid, sandboxId: "sb-shell-stopped" };
    const stoppedInst = await memoryRuntime.ensureUp(stoppedOwner, { environment: ociEnv, mounts: [], detached: true });
    await memoryRuntime.stop(stoppedOwner, stoppedInst.instanceId);
    await seedManagedRun(units, { runId: "run-shell-stopped", sandboxId: "sb-shell-stopped", instanceId: stoppedInst.instanceId });
    const vtStopped = makeVirtualTerminal();
    await assert.rejects(
      () => executeWorkCommand(
        {
          positionals: ["work", "shell"],
          values: { "operation-id": "op-shell-stopped", run: "run-shell-stopped" },
        },
        {
          app,
          cwd: process.cwd(),
          readFile: () => { throw new Error("unused"); },
          artifactFile: async () => { throw new Error("unused"); },
          terminal: vtStopped.terminal,
        },
      ),
      /not running/i,
    );
    assert.deepEqual(vtStopped.rawModes, []);
    const stoppedSummary = await app.intervention.inspect("run-shell-stopped");
    assert.ok(stoppedSummary.ok);
    assert.equal(stoppedSummary.value.autonomy, "autonomous");
    assert.equal(stoppedSummary.value.interventions.length, 0);
  } finally {
    await fixture.close();
  }
});
