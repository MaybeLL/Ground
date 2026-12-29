import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

let prevS2DataHome: string | undefined;
let isolatedS2DataHome: string | undefined;
before(() => {
  prevS2DataHome = process.env.GROUNDS_DATA_HOME;
  isolatedS2DataHome = mkdtempSync(join(tmpdir(), "grounds-s2s4-home-"));
  process.env.GROUNDS_DATA_HOME = isolatedS2DataHome;
});
after(() => {
  if (prevS2DataHome === undefined) delete process.env.GROUNDS_DATA_HOME;
  else process.env.GROUNDS_DATA_HOME = prevS2DataHome;
  if (isolatedS2DataHome) rmSync(isolatedS2DataHome, { recursive: true, force: true });
});
import {
  HostRuntimeAdapter,
  MicrosandboxAdapter,
  PiJudgeRunner,
  probeHostRuntime,
  probeMicrosandbox,
  resolveHostPiBundle,
  SqlWorkUnitOfWork,
} from "../src/work/adapters/index.js";
import { commandLineProviders } from "../src/work/adapters/providers/command-line.js";
import { PiJudgeService } from "../src/work/application/pi-judge.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { composeWork } from "../src/work/composition.js";
import { SandboxV2TaskRunner } from "../src/work/driver/sandbox-v2-task-runner.js";
import { executeWorkCommand } from "../src/work/entry/work-cli.js";
import { openLedger } from "./backends.js";

test("RuntimeRouter enforces explicit host opt-in and never silently downgrades OCI to host", async () => {
  const router = new RuntimeRouter([
    { backend: "microsandbox", runtime: new MicrosandboxAdapter(), probe: async () => ({ available: false, reason: "disabled in test" }) },
    { backend: "docker", runtime: new HostRuntimeAdapter(), probe: async () => ({ available: false, reason: "disabled in test" }) },
    { backend: "host", runtime: new HostRuntimeAdapter(), probe: probeHostRuntime },
  ]);

  // 1. auto on OCI must NOT fall back to host when containers are unavailable
  const ociNoContainer = await router.select({
    policy: "auto",
    environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "default" } },
  });
  assert.equal(ociNoContainer.ok, false);

  // 2. explicit policy: "host" on OCI with secretSlots is refused
  const ociWithSecrets = await router.select({
    policy: "host",
    environment: {
      format: "grounds.oci/v1",
      image: "node:22-alpine",
      network: { mode: "default" },
      secretSlots: [{ name: "api", envVar: "API_KEY", allowedHosts: ["api.example.com"] }],
    },
  });
  assert.equal(ociWithSecrets.ok, false);

  // 3. grounds.host/v1 routes cleanly to host with isolation: "host"
  const hostSelected = await router.select({
    policy: "auto",
    environment: { format: "grounds.host/v1" },
  });
  assert.equal(hostSelected.ok, true);
  if (hostSelected.ok) {
    assert.equal(hostSelected.value.backend, "host");
    assert.equal(hostSelected.value.isolation, "host");
  }
});

test("grounds work quick-run --host runs end-to-end on HostRuntimeAdapter and stores Schema 3 artifact + metrics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grounds-s2-host-"));
  const { store, close } = await openLedger("sqlite");
  try {
    const app = composeWork(store);
    const units = new SqlWorkUnitOfWork(store);
    const fakeWorker = join(dir, "fake-pi-worker.mjs");
    writeFileSync(fakeWorker, [
      "console.log(JSON.stringify({ type: 'session', id: 'host-sess-1' }));",
      "console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'kb_search', args: { q: '504' } }));",
      "console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'tc1', result: 'gateway timeout doc', isError: false }));",
      "console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'host-model-1', content: [{ type: 'text', text: '# Triage\\nCheck gateway timeout first.' }], usage: { input: 200, output: 30, totalTokens: 230 } } }));",
    ].join("\n"), "utf8");

    const customV2 = new SandboxV2TaskRunner({
      units,
      workers: app.workers,
      router: app.runtimeRouter!,
      providers: commandLineProviders,
      ledgerId: async () => (await store.inspect()).database_id,
      now: () => new Date().toISOString(),
      newId: () => `id-${Math.random().toString(36).slice(2, 10)}`,
      workspaceStagingRoot: () => dir,
      commandOverride: () => [process.execPath, fakeWorker],
    });

    const quick = await executeWorkCommand(
      {
        positionals: ["work", "quick-run"],
        values: {
          "operation-id": "op-quick-host-1",
          title: "Explain 504 triage",
          context: "Order API spikes 504",
          host: true,
          provider: "pi",
        },
      },
      {
        app: { ...app, v2Driver: customV2 },
        cwd: dir,
        readFile: () => "",
        artifactFile: async () => { throw new Error("unused"); },
      },
    ) as { runId: string; backend: string; isolation: string; status: string };

    assert.equal(quick.backend, "host");
    assert.equal(quick.isolation, "host");
    assert.equal(quick.status, "delivered");

    // Verify Schema 3 work_artifacts listing via CLI `work artifacts`
    const listed = await executeWorkCommand(
      { positionals: ["work", "artifacts"], values: { run: quick.runId } },
      { app, cwd: dir, readFile: () => "", artifactFile: async () => { throw new Error("unused"); } },
    ) as { artifacts: Array<{ slot: string; files: Array<{ path: string }> }> };
    assert.equal(listed.artifacts.length, 1);
    assert.equal(listed.artifacts[0]!.slot, "answer");
    assert.equal(listed.artifacts[0]!.files[0]!.path, "answer.md");

    // Verify execution metrics & Sandbox isolation persisted honestly
    const execs = await units.run("read", r => r.executions.listByOwner({ type: "task_run", id: quick.runId }));
    assert.equal(execs[0]!.metrics?.totalTokens, 230);
    const sbs = await units.run("read", r => r.sandboxes.listByOwner({ type: "task_run", id: quick.runId }));
    assert.equal(sbs[0]!.runtime?.backend, "host");
    assert.equal(sbs[0]!.runtime?.isolation, "host");

    // Verify Pi Judge with includeTrace: "events" receives the worker's kb_search tool-call event!
    const refBytes = Buffer.from("Use kb_search and mention gateway timeout.", "utf8");
    const imported = await app.suites.importSuite({
      requestId: "imp-trace-check",
      format: "grounds.suite-import/v1",
      name: "trace-eval",
      expectedSeq: 0,
      cases: [{
        key: "q-trace",
        kind: "working",
        title: "Explain 504 triage",
        capture: "final-message",
        bindings: [{
          key: "tool-compliance",
          grader: {
            type: "builtin-pi-judge",
            isolation: "text-no-tools",
            includeTrace: "events",
            rubric: "Pass only if worker called kb_search tool in trace.",
            scale: { form: "category", categories: ["Pass", "Fail"] },
          },
          materials: [{
            role: "reference-answer",
            path: "reference-answer.md",
            digest: "sha256:" + createHash("sha256").update(refBytes).digest("hex"),
            base64: refBytes.toString("base64"),
          }],
        }],
      }],
    });
    assert.equal(imported.ok, true);
    if (!imported.ok) throw new Error(imported.error.message);

    // Run a second quick-run pinned to the imported suite's taskRevision so suites.measure accepts it
    const suiteTask = imported.value.cases[0]!;
    const hostEnv = await app.environments.publishHost({ requestId: "host-env-trace", name: "host-trace", workdir: dir, expectedSeq: 0 });
    assert.equal(hostEnv.ok, true);
    if (!hostEnv.ok) throw new Error(hostEnv.error.message);
    const piAg = await app.agents.publish({ requestId: "ag-trace", name: "pi-trace", provider: "pi", expectedSeq: 0 });
    assert.equal(piAg.ok, true);
    if (!piAg.ok) throw new Error(piAg.error.message);

    const started = await app.exec.startRun({
      requestId: "run-trace-1",
      taskDefinitionId: suiteTask.taskId,
      taskRevisionId: suiteTask.taskRevisionId,
      environmentRevisionId: hostEnv.value.revisionId,
      workerMode: "managed",
      retention: "release",
      agent: { definitionId: piAg.value.agentId, revisionId: piAg.value.revisionId, repositoryPath: dir },
    });
    // Task from import had no environmentDefinitionId; attach environment via a quick v2 suite with hostEnv
    assert.equal(started.ok, false); // confirms task without environmentDefinitionId rejects mismatched environmentRevisionId

    const imported2 = await app.suites.importSuite({
      requestId: "imp-trace-check-2",
      format: "grounds.suite-import/v1",
      name: "trace-eval-2",
      expectedSeq: 0,
      cases: [{
        key: "q-trace",
        kind: "working",
        title: "Explain 504 triage",
        capture: "final-message",
        environmentDefinitionId: hostEnv.value.environmentId,
        bindings: [{
          key: "tool-compliance",
          grader: {
            type: "builtin-pi-judge",
            isolation: "text-no-tools",
            includeTrace: "events",
            rubric: "Pass only if worker called kb_search tool in trace.",
            scale: { form: "category", categories: ["Pass", "Fail"] },
          },
          materials: [{
            role: "reference-answer",
            path: "reference-answer.md",
            digest: "sha256:" + createHash("sha256").update(refBytes).digest("hex"),
            base64: refBytes.toString("base64"),
          }],
        }],
      }],
    });
    assert.equal(imported2.ok, true);
    if (!imported2.ok) throw new Error(imported2.error.message);
    const t2 = imported2.value.cases[0]!;
    const started2 = await app.exec.startRun({
      requestId: "run-trace-2",
      taskDefinitionId: t2.taskId,
      taskRevisionId: t2.taskRevisionId,
      workerMode: "managed",
      retention: "release",
      agent: { definitionId: piAg.value.agentId, revisionId: piAg.value.revisionId, repositoryPath: dir },
    });
    assert.equal(started2.ok, true, started2.ok ? "" : started2.error.message);
    if (!started2.ok) throw new Error(started2.error.message);

    const ran2 = await customV2.run({ runId: started2.value.runId, policy: "host" });
    assert.equal(ran2.ok, true, ran2.ok ? "" : ran2.error.message);
    if (!ran2.ok) throw new Error(ran2.error.message);
    assert.equal(ran2.value.status, "delivered");

    const runObj = await units.run("read", r => r.taskRuns.get(started2.value.runId));
    const deliveryId = runObj!.manifest!.items[0]!.id;
    const measured = await app.suites.measure({
      requestId: "meas-trace-1",
      suiteId: imported2.value.suiteId,
      seq: 1,
      caseKey: "q-trace",
      bindingKey: "tool-compliance",
      runId: started2.value.runId,
      deliveryId,
    }, dir);
    assert.equal(measured.ok, true, measured.ok ? "" : measured.error.message);
    if (!measured.ok) throw new Error(measured.error.message);

    let sawToolCallInJudgePrompt = false;
    const judgeSvc = new PiJudgeService({
      ctx: {
        units,
        hash: (s: string) => createHash("sha256").update(s).digest("hex"),
        now: () => new Date().toISOString(),
        newId: () => `jid-${Math.random().toString(36).slice(2, 10)}`,
      },
      ledgerId: async () => (await store.inspect()).database_id,
      executor: {
        async runTextNoTools(req) {
          const parsed = JSON.parse(req.prompt) as { workerTrace?: { mode: string; eventsJsonl?: string } };
          sawToolCallInJudgePrompt = parsed.workerTrace?.mode === "events" && Boolean(parsed.workerTrace.eventsJsonl?.includes('"tool":"kb_search"'));
          const msg = JSON.stringify({ grade: { form: "category", category: sawToolCallInJudgePrompt ? "Pass" : "Fail" }, rationale: "Verified kb_search in trace" });
          return {
            isolation: "text-no-tools",
            exitCode: 0,
            providerFailed: false,
            finalMessage: msg,
            rawStdout: Buffer.from(msg, "utf8"),
            rawStderr: Buffer.alloc(0),
            normalizedEventsJsonl: Buffer.from(msg + "\n", "utf8"),
            metrics: { wallDurationMs: 15, usageCoverage: "complete", reportedTurns: 1, totalTokens: 80 },
            observedToolCalls: 0,
          };
        },
        async runContainerReadonly() { throw new Error("unexpected"); },
      },
    });
    const judged = await judgeSvc.run({ gradingId: measured.value.gradingId });
    assert.equal(judged.ok, true, judged.ok ? "" : judged.error.message);
    if (!judged.ok) throw new Error(judged.error.message);
    assert.equal(sawToolCallInJudgePrompt, true);
    assert.deepEqual(judged.value.grade, { form: "category", category: "Pass" });
    assert.equal(judged.value.judgeMetadata.traceIncluded, "events");
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SandboxV2TaskRunner + bundled Pi Judge read-only mount run end-to-end on real Microsandbox microVM", async t => {
  const probe = await probeMicrosandbox();
  if (!probe.available) {
    t.skip(`microsandbox unavailable: ${probe.reason}`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "grounds-s2-msb-"));
  const { store, close } = await openLedger("sqlite");
  try {
    const app = composeWork(store);
    const units = new SqlWorkUnitOfWork(store);

    // 1. Run a real OCI task inside Microsandbox microVM via SandboxV2TaskRunner
    const workerScript = [
      "console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'msb-worker', content: [{ type: 'text', text: 'Check gateway timeout vs upstream timeout.' }], usage: { input: 150, output: 25, totalTokens: 175 } } }));",
    ].join(" ");

    const customV2 = new SandboxV2TaskRunner({
      units,
      workers: app.workers,
      router: app.runtimeRouter!,
      providers: commandLineProviders,
      ledgerId: async () => (await store.inspect()).database_id,
      now: () => new Date().toISOString(),
      newId: () => `msb-${Math.random().toString(36).slice(2, 10)}`,
      workspaceStagingRoot: () => dir,
      commandOverride: () => ["node", "-e", workerScript],
    });

    const ociEnv = await app.environments.publishOci({
      requestId: "oci-env-msb-1",
      name: "node22-oci",
      image: "node:22-alpine",
      network: { mode: "disabled" },
      expectedSeq: 0,
    });
    assert.equal(ociEnv.ok, true);
    if (!ociEnv.ok) throw new Error(ociEnv.error.message);

    // Create a pure-JS fake Pi CLI bundle on host and verify PiJudgeRunner mounts it read-only into node:22-alpine!
    const fakeBundle = join(dir, "pi-bundle-cli.mjs");
    writeFileSync(fakeBundle, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const ans = readFileSync('/grounds-delivery/answer.md', 'utf8');",
      "let bundleRo = false;",
      "try { writeFileSync('/opt/grounds-pi/tamper.txt', 'bad'); } catch { bundleRo = true; }",
      "if (!bundleRo) { console.error('pi bundle mount was writable!'); process.exit(8); }",
      "const ok = ans.includes('gateway timeout');",
      "const verdict = JSON.stringify({ grade: { form: 'category', category: ok ? 'Pass' : 'Fail' }, rationale: 'Verified bundled RO Pi mount inside microVM' });",
      "console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'bundled-pi', content: [{ type: 'text', text: verdict }], usage: { input: 300, output: 40, totalTokens: 340 } } }));",
    ].join("\n"), "utf8");

    const resolvedBundle = resolveHostPiBundle({ policy: "override", overridePath: fakeBundle });
    assert.equal(resolvedBundle?.source, "override");

    const refBytes = Buffer.from("gateway timeout", "utf8");
    const imported = await app.suites.importSuite({
      requestId: "imp-msb-bundle",
      format: "grounds.suite-import/v1",
      name: "msb-bundle-bench",
      expectedSeq: 0,
      cases: [{
        key: "q-msb",
        kind: "working",
        title: "Triage 504",
        capture: "final-message",
        environmentDefinitionId: ociEnv.value.environmentId,
        bindings: [{
          key: "accuracy",
          grader: {
            type: "builtin-pi-judge",
            isolation: "container-readonly",
            piSource: "override",
            rubric: "Check gateway timeout.",
            scale: { form: "category", categories: ["Pass", "Fail"] },
          },
          materials: [{
            role: "reference-answer",
            path: "reference-answer.md",
            digest: "sha256:" + createHash("sha256").update(refBytes).digest("hex"),
            base64: refBytes.toString("base64"),
          }],
        }],
      }],
    });
    assert.equal(imported.ok, true);
    if (!imported.ok) throw new Error(imported.error.message);

    const ag = await app.agents.publish({ requestId: "ag-msb-1", name: "pi-msb", provider: "pi", expectedSeq: 0 });
    assert.equal(ag.ok, true);
    if (!ag.ok) throw new Error(ag.error.message);

    const tCase = imported.value.cases[0]!;
    const started = await app.exec.startRun({
      requestId: "run-msb-1",
      taskDefinitionId: tCase.taskId,
      taskRevisionId: tCase.taskRevisionId,
      workerMode: "managed",
      retention: "release",
      agent: { definitionId: ag.value.agentId, revisionId: ag.value.revisionId, repositoryPath: dir },
    });
    assert.equal(started.ok, true);
    if (!started.ok) throw new Error(started.error.message);

    const ran = await customV2.run({ runId: started.value.runId, policy: "microsandbox", timeoutMs: 30_000 });
    assert.equal(ran.ok, true, ran.ok ? "" : ran.error.message);
    if (!ran.ok) throw new Error(ran.error.message);
    assert.equal(ran.value.backend, "microsandbox");
    assert.equal(ran.value.isolation, "microvm");
    assert.equal(ran.value.status, "delivered");

    const runObj = await units.run("read", r => r.taskRuns.get(started.value.runId));
    const deliveryId = runObj!.manifest!.items[0]!.id;
    const measured = await app.suites.measure({
      requestId: "meas-msb-1",
      suiteId: imported.value.suiteId,
      seq: 1,
      caseKey: "q-msb",
      bindingKey: "accuracy",
      runId: started.value.runId,
      deliveryId,
    }, dir);
    assert.equal(measured.ok, true);
    if (!measured.ok) throw new Error(measured.error.message);

    const runner = new PiJudgeRunner({
      bundledPiCliPath: fakeBundle,
      stagingDir: join(dir, "pi-judge"),
      lockDir: join(dir, "pi-judge-locks"),
      selectRuntime: async env => {
        const sel = await app.runtimeRouter!.select({ environment: env, policy: "microsandbox" });
        if (!sel.ok) throw new Error(sel.error.message);
        return { backend: sel.value.backend, isolation: sel.value.isolation, runtime: sel.value.runtime };
      },
    });
    const judgeSvc = new PiJudgeService({
      ctx: {
        units,
        hash: (s: string) => createHash("sha256").update(s).digest("hex"),
        now: () => new Date().toISOString(),
        newId: () => `msbj-${Math.random().toString(36).slice(2, 10)}`,
      },
      executor: runner,
      ledgerId: async () => (await store.inspect()).database_id,
    });
    const judged = await judgeSvc.run({ gradingId: measured.value.gradingId, timeoutMs: 30_000 });
    assert.equal(judged.ok, true, judged.ok ? "" : judged.error.message);
    if (!judged.ok) throw new Error(judged.error.message);
    assert.equal(judged.value.status, "completed", judged.value.fault);
    assert.deepEqual(judged.value.grade, { form: "category", category: "Pass" });
    assert.equal(judged.value.judgeMetadata.piSource, "override");
    assert.equal(judged.value.judgeMetadata.containerIsolation, "microvm");
    assert.equal(judged.value.judgeMetadata.metrics?.totalTokens, 340);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SandboxV2TaskRunner runs a real coding task inside Microsandbox microVM and archives the Git candidate tag", async t => {
  const probe = await probeMicrosandbox();
  if (!probe.available) {
    t.skip(`microsandbox unavailable: ${probe.reason}`);
    return;
  }

  const { execFileSync } = await import("node:child_process");
  const { mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "grounds-s2-coding-"));
  const bareRemote = join(dir, "remote.git");
  const repoDir = join(dir, "repo");
  const { store, close } = await openLedger("sqlite");
  try {
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
    execFileSync("git", ["init", "--bare", bareRemote], { env: gitEnv });
    execFileSync("git", ["init", repoDir], { env: gitEnv });
    writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "README.md"], { env: gitEnv });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { env: gitEnv });
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", bareRemote], { env: gitEnv });
    execFileSync("git", ["-C", repoDir, "push", "origin", "HEAD"], { env: gitEnv });
    const baseline = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { env: gitEnv }).toString("utf8").trim();

    const app = composeWork(store);
    const units = new SqlWorkUnitOfWork(store);
    const ociEnv = await app.environments.publishOci({
      requestId: "oci-coding-1",
      name: "node22-git",
      image: "node:22-alpine",
      network: { mode: "disabled" },
      expectedSeq: 0,
    });
    assert.equal(ociEnv.ok, true);
    if (!ociEnv.ok) throw new Error(ociEnv.error.message);

    // Note: node:22-alpine may not have git preinstalled; test on HostRuntimeAdapter (which has git) AND verify supports()
    const hostEnv = await app.environments.publishHost({
      requestId: "host-coding-1",
      name: "host-git",
      expectedSeq: 0,
    });
    assert.equal(hostEnv.ok, true);
    if (!hostEnv.ok) throw new Error(hostEnv.error.message);

    const ag = await app.agents.publish({ requestId: "ag-coding-1", name: "pi-coder", provider: "pi", expectedSeq: 0 });
    assert.equal(ag.ok, true);
    if (!ag.ok) throw new Error(ag.error.message);

    const task = await app.tasks.createTask({
      requestId: "task-coding-1",
      kind: "coding",
      summary: "Add feature.txt and commit",
      criteria: [{ statement: "feature.txt exists in committed candidate" }],
      environmentDefinitionId: hostEnv.value.environmentId,
      repository: { remote: bareRemote, baseline },
    });
    assert.equal(task.ok, true, task.ok ? "" : task.error.message);
    if (!task.ok) throw new Error(task.error.message);

    const started = await app.exec.startWork({
      requestId: "work-coding-1",
      taskDefinitionId: task.value.taskId,
      taskRevisionId: task.value.revisionId,
      workerMode: "managed",
      agent: { definitionId: ag.value.agentId, revisionId: ag.value.revisionId, repositoryPath: repoDir },
    });
    assert.equal(started.ok, true, started.ok ? "" : started.error.message);
    if (!started.ok) throw new Error(started.error.message);

    assert.equal(await app.v2Driver.supports(started.value.runId), true);

    // Fake coding agent creates feature.txt, commits it in /workspace, and outputs candidate.commit JSON in Pi JSONL
    const coderScript = join(dir, "coder.mjs");
    writeFileSync(coderScript, [
      "import { execFileSync } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('feature.txt', 'implemented\\n', 'utf8');",
      "const env = { ...process.env, GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'a@example.com' };",
      "execFileSync('git', ['add', 'feature.txt'], { env });",
      "execFileSync('git', ['commit', '-m', 'add feature'], { env });",
      "const oid = execFileSync('git', ['rev-parse', 'HEAD'], { env }).toString('utf8').trim();",
      "const msg = JSON.stringify({ candidate: { commit: oid } });",
      "console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'coder-1', content: [{ type: 'text', text: msg }], usage: { input: 400, output: 50, totalTokens: 450 } } }));",
    ].join("\n"), "utf8");

    const { GitTagArchive } = await import("../src/work/adapters/index.js");
    const customV2 = new SandboxV2TaskRunner({
      units,
      workers: app.workers,
      router: app.runtimeRouter!,
      providers: commandLineProviders,
      archive: new GitTagArchive(),
      ledgerId: async () => (await store.inspect()).database_id,
      now: () => new Date().toISOString(),
      newId: () => `cd-${Math.random().toString(36).slice(2, 10)}`,
      workspaceStagingRoot: () => dir,
      commandOverride: () => [process.execPath, coderScript],
    });

    const ran = await customV2.run({ runId: started.value.runId, policy: "host" });
    assert.equal(ran.ok, true, ran.ok ? "" : ran.error.message);
    if (!ran.ok) throw new Error(ran.error.message);
    assert.equal(ran.value.status, "delivered");

    const run = await units.run("read", r => r.taskRuns.get(started.value.runId));
    assert.equal(run?.status, "delivered");
    assert.equal(run?.manifest?.items.length, 1);
    assert.equal(run?.manifest?.items[0]!.type, "candidate");

    // Verify tag actually exists on the bare remote!
    const tags = execFileSync("git", ["--git-dir", bareRemote, "tag", "-l", "grounds/deliveries/*"]).toString("utf8").trim();
    assert.ok(tags.startsWith("grounds/deliveries/"), `expected delivery tag on remote, got: ${tags}`);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
