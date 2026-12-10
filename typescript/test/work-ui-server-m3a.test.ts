// M3-a integration tests for `grounds ui` local HTTP/SSE workbench backend (ADR 0011).
// Verifies:
// 1. Loopback-only 127.0.0.1 binding, random session token -> HttpOnly SameSite=Strict cookie exchange,
//    Host header (DNS rebinding) & cross-Origin (CSRF) rejection (401/403).
// 2. Full REST API flow: health, assets, OCI/Host env publish, YAML suite import, experiments/batches,
//    overview, run detail, artifact file preview, and ExperimentComparison (`/api/compare`).
// 3. Intervention boundaries: experiment runs hard-reject POST /interventions & /steer with 403;
//    read-only SSE `/api/runs/:runId/logs/stream` streams logs while keeping autonomy === "autonomous".
// 4. `grounds ui --help` and `grounds ui --port 0 --no-open` CLI startup & graceful shutdown.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acceptExecution,
  attachSandbox,
  beginExecution,
  claimRunner,
  markReady,
  prepareExecution,
  requestSandbox,
} from "../src/work/domain/index.js";
import { composeWork } from "../src/work/composition.js";
import { startWorkbenchServer, SESSION_COOKIE_NAME } from "../src/work/entry/ui/index.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { HostRuntimeAdapter } from "../src/work/adapters/host/runtime.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { WorkbenchQueries } from "../src/work/application/workbench-queries.js";
import { execute, runCLI } from "../src/cli.js";
import { openLedger } from "./backends.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

function rawHttp(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: {
          ...(opts.body ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(opts.body)) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test("grounds ui server enforces ADR 0011 loopback security: token cookie exchange, 401 unauth, 403 Host/Origin", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-m3a-sec-"));
  const app = composeWork(fixture.store);
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: dir, port: 0 });
  try {
    assert.equal(srv.host, "127.0.0.1");
    assert.ok(srv.port > 0);
    assert.ok(srv.token.length >= 64);

    // 1. Unauthenticated API & root return 401
    const unauthApi = await rawHttp({ port: srv.port, path: "/api/health" });
    assert.equal(unauthApi.status, 401);
    const unauthRoot = await rawHttp({ port: srv.port, path: "/" });
    assert.equal(unauthRoot.status, 401);

    // 2. Wrong Host header (DNS rebinding) rejected with 403 even with valid Bearer token
    const badHost = await rawHttp({
      port: srv.port,
      path: "/api/health",
      headers: { Host: `evil.attacker:${srv.port}`, Authorization: `Bearer ${srv.token}` },
    });
    assert.equal(badHost.status, 403);

    // 3. Cross-origin Origin header (CSRF) rejected with 403 even with valid Bearer token
    const badOrigin = await rawHttp({
      port: srv.port,
      path: "/api/health",
      headers: { Origin: "https://evil.example", Authorization: `Bearer ${srv.token}` },
    });
    assert.equal(badOrigin.status, 403);

    // 4. Invalid token query returns 401
    const badBoot = await rawHttp({ port: srv.port, path: "/?token=wrong-token" });
    assert.equal(badBoot.status, 401);

    // 5. Valid token bootstrap sets HttpOnly SameSite=Strict cookie and redirects 302 to /
    const boot = await rawHttp({ port: srv.port, path: `/?token=${srv.token}` });
    assert.equal(boot.status, 302);
    assert.equal(boot.headers.location, "/");
    const setCookie = Array.isArray(boot.headers["set-cookie"]) ? boot.headers["set-cookie"][0]! : String(boot.headers["set-cookie"] ?? "");
    assert.match(setCookie, new RegExp(`^${SESSION_COOKIE_NAME}=`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = setCookie.split(";")[0]!;

    // 6. Exchanged cookie accesses `/` HTML and `/api/health`
    const home = await rawHttp({ port: srv.port, path: "/", headers: { Cookie: cookiePair } });
    assert.equal(home.status, 200);
    assert.match(home.body, /Grounds/i);

    const health = await rawHttp({ port: srv.port, path: "/api/health", headers: { Cookie: cookiePair } });
    assert.equal(health.status, 200);
    const parsed = JSON.parse(health.body) as { ok: boolean; data: { ledger: { schema_version: number }; integrity: { valid: boolean }; runtimes: unknown[] } };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.ledger.schema_version, 3);
    assert.equal(parsed.data.integrity.valid, true);
    assert.ok(parsed.data.runtimes.length >= 3);

    // 7. Double-slash paths normalize cleanly instead of throwing 500 Invalid URL
    const doubleSlashRoot = await rawHttp({ port: srv.port, path: "//", headers: { Cookie: cookiePair } });
    assert.equal(doubleSlashRoot.status, 200);
    const doubleSlashHealth = await rawHttp({ port: srv.port, path: "///api/health", headers: { Cookie: cookiePair } });
    assert.equal(doubleSlashHealth.status, 200);
  } finally {
    await srv.close();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grounds ui REST API covers assets, YAML suite import, experiments, batches, overview, compare, and 403 experiment intervention guard", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-m3a-api-"));
  const app = composeWork(fixture.store);
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: dir, port: 0 });
  const auth = { Authorization: `Bearer ${srv.token}` };
  try {
    // 1. Publish host environment & agent via API
    const envRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/environments/host",
      headers: auth,
      body: JSON.stringify({ name: "ui-host-env", workdir: dir }),
    });
    assert.equal(envRes.status, 201, envRes.body);
    const envId = JSON.parse(envRes.body).data.environmentId as string;

    const agentRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/agents",
      headers: auth,
      body: JSON.stringify({ name: "ui-pi-agent", provider: "pi", model: "gpt-4o-mini" }),
    });
    assert.equal(agentRes.status, 201, agentRes.body);
    const { agentId, revisionId: agentRevId } = JSON.parse(agentRes.body).data as { agentId: string; revisionId: string };

    // 2. Import YAML suite directly via POST /api/suites/import
    const yamlSuite = `
format: grounds.suite-import/v1
name: ui-qa-suite
defaults:
  kind: working
  capture: final-message
  environment: ${envId}
  grader:
    type: builtin-pi-judge
    isolation: text-no-tools
    rubric: Check answer accuracy.
    scale:
      form: category
      categories: [Pass, Partial, Fail]
cases:
  - key: q1
    title: Explain Grounds schema 3
    prompt: What tables were added in Schema 3?
    referenceAnswer: work_artifacts and work_experiment_plans
`;
    const suiteRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/suites/import",
      headers: auth,
      body: JSON.stringify({ content: yamlSuite, formatHint: "yaml" }),
    });
    assert.equal(suiteRes.status, 201, suiteRes.body);
    const suiteId = JSON.parse(suiteRes.body).data.suiteId as string;

    // 3. Assets view lists published environment, agent, grader, suite, task
    const assetsRes = await rawHttp({ port: srv.port, path: "/api/assets", headers: auth });
    assert.equal(assetsRes.status, 200);
    const assets = JSON.parse(assetsRes.body).data as {
      environments: unknown[];
      agents: unknown[];
      graders: unknown[];
      suites: unknown[];
      tasks: unknown[];
    };
    assert.equal(assets.environments.length, 1);
    assert.equal(assets.agents.length, 1);
    assert.equal(assets.graders.length, 1);
    assert.equal(assets.suites.length, 1);
    assert.equal(assets.tasks.length, 1);

    // 4. Define experiment & launch two batches
    const expRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/experiments",
      headers: auth,
      body: JSON.stringify({ name: "ui-exp-a", suiteId, seq: 1, agentId, agentRevisionId: agentRevId, repositoryPath: dir }),
    });
    assert.equal(expRes.status, 201, expRes.body);
    const expId = JSON.parse(expRes.body).data.experimentId as string;

    const launch1 = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/experiments/${expId}/launch`,
      headers: auth,
      body: JSON.stringify({ repeatCount: 1, taskConcurrency: 1 }),
    });
    const launch2 = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/experiments/${expId}/launch`,
      headers: auth,
      body: JSON.stringify({ repeatCount: 1, taskConcurrency: 1 }),
    });
    assert.equal(launch1.status, 201);
    assert.equal(launch2.status, 201);
    const batch1 = JSON.parse(launch1.body).data.batchId as string;
    const batch2 = JSON.parse(launch2.body).data.batchId as string;

    // 5. Batches list & Compare endpoint work end-to-end
    const batchesRes = await rawHttp({ port: srv.port, path: "/api/batches", headers: auth });
    assert.equal(batchesRes.status, 200);
    assert.equal(JSON.parse(batchesRes.body).data.length, 2);

    const compareRes = await rawHttp({ port: srv.port, path: `/api/compare?batches=${batch1},${batch2}`, headers: auth });
    assert.equal(compareRes.status, 200, compareRes.body);
    const cmp = JSON.parse(compareRes.body).data as { comparability: { status: string }; batches: unknown[]; caseDiffs: unknown[] };
    assert.equal(cmp.comparability.status, "comparable");
    assert.equal(cmp.batches.length, 2);
    assert.equal(cmp.caseDiffs.length, 1);

    // 6. Admit an experiment member run and verify write intervention & steer HARD-REJECT with 403!
    const started = await app.members.next(batch1);
    assert.ok(started.ok && started.value.state === "started");
    const expRunId = started.value.runId;

    const runDetailRes = await rawHttp({ port: srv.port, path: `/api/runs/${expRunId}`, headers: auth });
    assert.equal(runDetailRes.status, 200);
    assert.equal(JSON.parse(runDetailRes.body).data.inExperiment, true);

    const expIntRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/runs/${expRunId}/interventions`,
      headers: auth,
      body: JSON.stringify({ kind: "container-shell", actor: "web-ui" }),
    });
    assert.equal(expIntRes.status, 403, expIntRes.body);
    assert.equal(JSON.parse(expIntRes.body).error.code, "forbidden");

    const expSteerRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/runs/${expRunId}/steer`,
      headers: auth,
      body: JSON.stringify({ instruction: "try harder" }),
    });
    assert.equal(expSteerRes.status, 403, expSteerRes.body);

    // 7. Overview returns active run & recent batches
    const overviewRes = await rawHttp({ port: srv.port, path: "/api/overview", headers: auth });
    assert.equal(overviewRes.status, 200);
    const overview = JSON.parse(overviewRes.body).data as { activeRuns: unknown[]; recentBatches: unknown[] };
    assert.ok(overview.activeRuns.length >= 1);
    assert.equal(overview.recentBatches.length, 2);
  } finally {
    await srv.close();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grounds ui read-only SSE log stream delivers cursor events without flipping autonomy", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-m3a-sse-"));
  const baseApp = composeWork(fixture.store);
  const units = new SqlWorkUnitOfWork(fixture.store);
  const ledgerId = async () => (await fixture.store.inspect()).database_id;
  const memRuntime = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
  const customRouter = new RuntimeRouter([
    { backend: "microsandbox", runtime: memRuntime, probe: async () => ({ available: true }) },
    { backend: "host", runtime: new HostRuntimeAdapter(), probe: async () => ({ available: true }) },
  ]);
  const workbench = new WorkbenchQueries({
    ctx: { units, hash: s => s, now: () => new Date().toISOString(), newId: () => "id-1" },
    router: customRouter,
    ledgerId,
  });
  const app = { ...baseApp, runtimeRouter: customRouter, workbench };
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: dir, port: 0 });
  const auth = { Authorization: `Bearer ${srv.token}` };
  try {
    // Create a dev task & work run + live MemorySandboxRuntimeV2 job
    const envRes = await app.environments.publishOci({ requestId: "e-sse", name: "sse-oci", image: "node:22-alpine", network: { mode: "default" }, expectedSeq: 0 });
    assert.ok(envRes.ok);
    const agRes = await app.agents.publish({ requestId: "a-sse", name: "sse-pi", provider: "pi", expectedSeq: 0 });
    assert.ok(agRes.ok);
    const taskRes = await app.tasks.createTask({
      requestId: "t-sse",
      kind: "working",
      summary: "Stream logs safely",
      criteria: [{ statement: "streams logs" }],
      environmentDefinitionId: envRes.value.environmentId,
    });
    assert.ok(taskRes.ok);
    const workRes = await app.exec.startWork({
      requestId: "w-sse",
      taskDefinitionId: taskRes.value.taskId,
      taskRevisionId: taskRes.value.revisionId,
      workerMode: "managed",
      agent: { definitionId: agRes.value.agentId, revisionId: agRes.value.revisionId, repositoryPath: dir },
    });
    assert.ok(workRes.ok);

    const lid = await ledgerId();
    const sbId = "sb-sse-1";
    const inst = await memRuntime.ensureUp({ ledgerId: lid, sandboxId: sbId }, {
      environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "default" } },
      mounts: [],
      detached: true,
    });
    const job = await memRuntime.startJob({ ledgerId: lid, sandboxId: sbId }, inst.instanceId, { argv: ["echo", "hello-sse"], mode: "headless" });
    memRuntime.appendJobLog({ ledgerId: lid, sandboxId: sbId }, inst.instanceId, job.jobId, "line-from-microvm\n");
    memRuntime.completeJob({ ledgerId: lid, sandboxId: sbId }, inst.instanceId, job.jobId, 0);

    await units.run("write", async r => {
      const run = await r.taskRuns.get(workRes.value.runId, { lock: true });
      const execs = await r.executions.listByOwner({ type: "task_run", id: workRes.value.runId });
      const exec = await r.executions.get(execs[0]!.id, { lock: true });
      assert.ok(run && exec);
      const at = "2026-12-08T00:00:00.000Z";
      const sb = requestSandbox({
        id: sbId,
        owner: { type: "task_run", id: run.id },
        retention: "keep",
        location: { hostId: "test-host", daemonId: "microsandbox-local", runtimeId: "microsandbox-local" },
        at,
      });
      assert.ok(sb.ok);
      const ready = markReady(sb.value.state, {
        workspace: { ref: dir, origin: "own" },
        runtime: { instanceId: inst.instanceId, environmentRevisionId: envRes.value.revisionId, backend: "microsandbox", isolation: "microvm" },
        at,
      });
      assert.ok(ready.ok);
      await r.sandboxes.create(sb.value.state);
      await r.sandboxes.save(ready.value.state, sb.value.state.version);
      const attached = attachSandbox(run, { sandboxId: sbId, at });
      assert.ok(attached.ok);
      await r.taskRuns.save(attached.value.state, run.version);

      const e1 = prepareExecution(exec, { sandboxId: sbId, at });
      assert.ok(e1.ok);
      const e2 = claimRunner(e1.value.state, { runnerId: "r-sse", at });
      assert.ok(e2.ok);
      const e3 = beginExecution(e2.value.state, { runnerId: "r-sse", sessionRef: job.jobId, at });
      assert.ok(e3.ok);
      await r.executions.save(e1.value.state, exec.version);
      await r.executions.save(e2.value.state, e1.value.state.version);
      await r.executions.save(e3.value.state, e2.value.state.version);
    });

    const sseRes = await rawHttp({
      port: srv.port,
      path: `/api/runs/${workRes.value.runId}/logs/stream?follow=false`,
      headers: auth,
    });
    assert.equal(sseRes.status, 200);
    assert.match(String(sseRes.headers["content-type"]), /text\/event-stream/);
    assert.match(sseRes.body, /event: ready/);
    assert.match(sseRes.body, /line-from-microvm/);
    assert.match(sseRes.body, /event: end/);

    // Read-only SSE streaming MUST leave autonomy untouched ("autonomous")
    const intAfter = await rawHttp({ port: srv.port, path: `/api/runs/${workRes.value.runId}/interventions`, headers: auth });
    assert.equal(intAfter.status, 200);
    assert.equal(JSON.parse(intAfter.body).data.autonomy, "autonomous");
    assert.equal(JSON.parse(intAfter.body).data.interventions.length, 0);
  } finally {
    await srv.close();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI `grounds ui --help` and `grounds ui --port 0 --no-open` start and shut down cleanly", async () => {
  const helpOut: string[] = [];
  const helpCode = await runCLI(["ui", "--help", "--json"], { stdout: l => helpOut.push(l), stderr: () => {} });
  assert.equal(helpCode, 0);
  assert.match(helpOut[0]!, /--port/);
  assert.match(helpOut[0]!, /--no-open/);

  const dir = mkdtempSync(join(tmpdir(), "grounds-ui-cli-"));
  try {
    const config = join(dir, "config.yaml");
    const db = join(dir, "ledger.db");
    await execute(["init", "--driver", "sqlite", "--non-interactive", "--config", config, "--path", db]);

    const controller = new AbortController();
    const lines: string[] = [];
    const running = execute(["ui", "--port", "0", "--no-open", "--json", "--config", config], {
      cwd: dir,
      signal: controller.signal,
      stdout: line => {
        lines.push(line);
        // Abort cleanly right after server announces listening!
        controller.abort();
      },
      stderr: () => {},
    });
    const res = await running as { command: string; port: number; stopped: boolean };
    assert.equal(res.command, "ui");
    assert.ok(res.port > 0);
    assert.equal(res.stopped, true);
    assert.ok(lines.length >= 1);
    const listening = JSON.parse(lines[0]!) as { event: string; authUrl: string; port: number };
    assert.equal(listening.event, "listening");
    assert.match(listening.authUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
