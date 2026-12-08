// M3-c integration tests for `grounds ui`:
// 1. WebSocket PTY bridge (`WS /ws/runs/:runId/shell`) via `ContainerIntervention.openShell`:
//    - Ready control frame, binary PTY output, stdin input, terminal resize, clean detach
//      closing the InterventionRecord without killing the container, flipping autonomy to human-assisted.
// 2. Security & Evaluation Isolation BEFORE WebSocket upgrade:
//    - Missing auth -> 401; cross-origin Origin -> 403; experiment run -> 403 before upgrade
//      while keeping autonomy === "autonomous" and opening zero container shells.
// 3. Coding delivery Git diff extraction (`GET /api/runs/:runId/diff`) against a real local Git repo.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import {
  attachSandbox,
  beginExecution,
  claimRunner,
  confirmExecutionStopped,
  markReady,
  prepareExecution,
  providerEnded,
  registerManagedWorker,
  requestSandbox,
  start,
  submitManifest,
  workerStopped,
} from "../src/work/domain/index.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { encodeReceipt } from "../src/work/adapters/git/tag-archive.js";
import { HostRuntimeAdapter } from "../src/work/adapters/host/runtime.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { WorkbenchQueries } from "../src/work/application/workbench-queries.js";
import { composeWork } from "../src/work/composition.js";
import { startWorkbenchServer } from "../src/work/entry/ui/index.js";
import { openLedger } from "./backends.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function rawHttp(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: {
          ...(opts.body
            ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(opts.body)) }
            : {}),
          ...(opts.headers ?? {}),
        },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(Buffer.from(c)));
        res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function expectWsRejected(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolveCode, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`expected WebSocket upgrade to fail for ${url}`));
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolveCode(res.statusCode ?? 0);
    });
    ws.once("error", () => {
      // Handled by unexpected-response
    });
  });
}

test("WS /ws/runs/:runId/shell streams PTY I/O, resizes, detaches cleanly without killing container, and rejects unauth/CSRF/experiment upgrades", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-m3c-ws-"));
  const baseApp = composeWork(fixture.store);
  const units = new SqlWorkUnitOfWork(fixture.store);
  const ledgerId = async () => (await fixture.store.inspect()).database_id;
  const memRuntime = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
  const customRouter = new RuntimeRouter([
    { backend: "microsandbox", runtime: memRuntime, probe: async () => ({ available: true }) },
    { backend: "host", runtime: new HostRuntimeAdapter(), probe: async () => ({ available: true }) },
  ]);
  const workbench = new WorkbenchQueries({
    ctx: { units, hash, now: () => new Date().toISOString(), newId: () => "m3c-wb-1" },
    router: customRouter,
    ledgerId,
  });
  const app = { ...baseApp, runtimeRouter: customRouter, workbench };
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: dir, port: 0 });
  const auth = { Authorization: `Bearer ${srv.token}` };

  try {
    // 1. Create dev work run with live Microsandbox container
    const envRes = await app.environments.publishOci({
      requestId: "m3c-env",
      name: "m3c-oci",
      image: "node:22-alpine",
      network: { mode: "default" },
      expectedSeq: 0,
    });
    assert.ok(envRes.ok);
    const agRes = await app.agents.publish({ requestId: "m3c-ag", name: "m3c-pi", provider: "pi", expectedSeq: 0 });
    assert.ok(agRes.ok);
    const taskRes = await app.tasks.createTask({
      requestId: "m3c-task",
      kind: "working",
      summary: "Interactive shell dev task",
      criteria: [{ statement: "shell works" }],
      environmentDefinitionId: envRes.value.environmentId,
    });
    assert.ok(taskRes.ok);
    const workRes = await app.exec.startWork({
      requestId: "m3c-work",
      taskDefinitionId: taskRes.value.taskId,
      taskRevisionId: taskRes.value.revisionId,
      workerMode: "managed",
      agent: { definitionId: agRes.value.agentId, revisionId: agRes.value.revisionId, repositoryPath: dir },
    });
    assert.ok(workRes.ok);
    const devRunId = workRes.value.runId;

    const lid = await ledgerId();
    const sbId = "sb-m3c-dev";
    const owner = { ledgerId: lid, sandboxId: sbId };
    const inst = await memRuntime.ensureUp(owner, {
      environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "default" } },
      mounts: [],
      detached: true,
    });

    await units.run("write", async r => {
      const run = await r.taskRuns.get(devRunId, { lock: true });
      const execs = await r.executions.listByOwner({ type: "task_run", id: devRunId });
      const exec = await r.executions.get(execs[0]!.id, { lock: true });
      assert.ok(run && exec);
      const at = "2026-12-08T07:00:00.000Z";
      const sb = requestSandbox({
        id: sbId,
        owner: { type: "task_run", id: devRunId },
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

      const attached = attachSandbox(run, { sandboxId: sbId });
      assert.ok(attached.ok);
      const started = start(attached.value.state, { at });
      assert.ok(started.ok);
      const reg = registerManagedWorker(started.value.state, { executionId: exec.id, at });
      assert.ok(reg.ok);
      await r.taskRuns.save(attached.value.state, run.version);
      await r.taskRuns.save(started.value.state, attached.value.state.version);
      await r.taskRuns.save(reg.value.state, started.value.state.version);

      const e1 = prepareExecution(exec, { sandboxId: sbId, at });
      assert.ok(e1.ok);
      const e2 = claimRunner(e1.value.state, { runnerId: "runner-m3c", at });
      assert.ok(e2.ok);
      const e3 = beginExecution(e2.value.state, { runnerId: "runner-m3c", sessionRef: "job-dev-1", at });
      assert.ok(e3.ok);
      await r.executions.save(e1.value.state, exec.version);
      await r.executions.save(e2.value.state, e1.value.state.version);
      await r.executions.save(e3.value.state, e2.value.state.version);
      return { ok: true as const, value: null };
    });

    const devWsUrl = `ws://127.0.0.1:${srv.port}/ws/runs/${devRunId}/shell?cols=100&rows=30&actor=alice`;

    // 2. Security guards before upgrade: 401 unauth & 403 bad Origin
    assert.equal(await expectWsRejected(devWsUrl, {}), 401);
    assert.equal(await expectWsRejected(devWsUrl, { ...auth, Origin: "https://evil.example" }), 403);

    // 3. Valid dev run WebSocket PTY round-trip: ready -> binary output -> stdin -> resize -> detach
    const ws = new WebSocket(devWsUrl, { headers: auth });
    const controlMsgs: Record<string, unknown>[] = [];
    const binaryChunks: string[] = [];

    await new Promise<void>((resolveDone, rejectDone) => {
      ws.once("error", rejectDone);
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          binaryChunks.push(Buffer.from(data as Buffer).toString("utf8"));
        } else {
          const parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
          controlMsgs.push(parsed);
          if (parsed.type === "ready") {
            ws.send(JSON.stringify({ type: "input", data: "echo hello-pty\n" }));
            ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
            setTimeout(() => {
              ws.send(JSON.stringify({ type: "detach" }));
            }, 40);
          }
        }
      });
      ws.once("close", () => resolveDone());
    });

    const readyMsg = controlMsgs.find(m => m.type === "ready");
    assert.ok(readyMsg, `expected ready control message, got ${JSON.stringify(controlMsgs)}`);
    assert.equal(readyMsg.autonomy, "human-assisted");
    assert.equal(readyMsg.backend, "microsandbox");
    assert.ok(binaryChunks.join("").includes("started:/bin/sh"), `expected initial PTY output, got ${JSON.stringify(binaryChunks)}`);

    // Wait briefly for async detach write to settle
    await new Promise(r => setTimeout(r, 30));

    // Verify container is STILL running after detach AND intervention audit record is closed
    const observed = await memRuntime.observe(owner);
    assert.equal(observed?.state, "running");

    const ivRes = await rawHttp({ port: srv.port, path: `/api/runs/${devRunId}/interventions`, headers: auth });
    assert.equal(ivRes.status, 200);
    const ivData = JSON.parse(ivRes.body).data as {
      autonomy: string;
      interventions: { kind: string; actor: string; endedAt?: string }[];
    };
    assert.equal(ivData.autonomy, "human-assisted");
    assert.equal(ivData.interventions.length, 1);
    assert.equal(ivData.interventions[0]!.kind, "container-shell");
    assert.equal(ivData.interventions[0]!.actor, "alice");
    assert.ok(ivData.interventions[0]!.endedAt, "detach() must record endedAt on the intervention");

    // 4. Experiment run MUST hard-reject WS upgrade with 403 BEFORE opening any shell!
    const suiteRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/suites/import",
      headers: auth,
      body: JSON.stringify({
        formatHint: "yaml",
        content: [
          "format: grounds.suite-import/v1",
          "name: m3c-eval-suite",
          "cases:",
          "  - key: c1",
          "    kind: working",
          `    environment: ${envRes.value.environmentId}`,
          "    title: eval isolated task",
          "    capture: final-message",
          "    bindings:",
          "      - key: q",
          "        answerPath: answer.md",
          "        grader:",
          "          type: rule",
          "          operation: file-exists",
          "          pass: Pass",
          "          fail: Fail",
          "        materials: []",
        ].join("\n"),
      }),
    });
    assert.equal(suiteRes.status, 201, suiteRes.body);
    const suiteId = JSON.parse(suiteRes.body).data.suiteId as string;

    const expRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/experiments",
      headers: auth,
      body: JSON.stringify({
        name: "m3c-eval-exp",
        suiteId,
        seq: 1,
        agentId: agRes.value.agentId,
        agentRevisionId: agRes.value.revisionId,
        repositoryPath: dir,
      }),
    });
    assert.equal(expRes.status, 201, expRes.body);
    const launchRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/experiments/${JSON.parse(expRes.body).data.experimentId}/launch`,
      headers: auth,
      body: JSON.stringify({ repeatCount: 1, taskConcurrency: 1 }),
    });
    assert.equal(launchRes.status, 201, launchRes.body);
    const startedExp = await app.members.next(JSON.parse(launchRes.body).data.batchId);
    assert.ok(startedExp.ok && startedExp.value.state === "started");
    const expRunId = startedExp.value.runId;

    const expWsCode = await expectWsRejected(`ws://127.0.0.1:${srv.port}/ws/runs/${expRunId}/shell`, auth);
    assert.equal(expWsCode, 403);

    const expIvRes = await rawHttp({ port: srv.port, path: `/api/runs/${expRunId}/interventions`, headers: auth });
    assert.equal(expIvRes.status, 200);
    assert.equal(JSON.parse(expIvRes.body).data.autonomy, "autonomous");
    assert.equal(JSON.parse(expIvRes.body).data.interventions.length, 0);
  } finally {
    await srv.close();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/runs/:runId/diff extracts structured file changes and unified patches from a real Git coding delivery", async () => {
  const fixture = await openLedger("sqlite");
  const repoDir = mkdtempSync(join(tmpdir(), "grounds-m3c-git-"));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test Dev",
    GIT_AUTHOR_EMAIL: "dev@example.com",
    GIT_COMMITTER_NAME: "Test Dev",
    GIT_COMMITTER_EMAIL: "dev@example.com",
  };
  const runGit = (args: string[]) => execFileSync("git", args, { cwd: repoDir, env: gitEnv, encoding: "utf8" }).trim();

  runGit(["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# Grounds Demo\nline one\n");
  runGit(["add", "README.md"]);
  runGit(["commit", "-q", "-m", "chore: baseline"]);
  const baselineOid = runGit(["rev-parse", "HEAD"]);

  writeFileSync(join(repoDir, "README.md"), "# Grounds Demo\nline one\nline two added\n");
  writeFileSync(join(repoDir, "src.ts"), "export const answer = 42;\n");
  runGit(["add", "README.md", "src.ts"]);
  runGit(["commit", "-q", "-m", "feat: add answer module"]);
  const commitOid = runGit(["rev-parse", "HEAD"]);
  const treeOid = runGit(["rev-parse", "HEAD^{tree}"]);

  const app = composeWork(fixture.store);
  const units = new SqlWorkUnitOfWork(fixture.store);
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: repoDir, port: 0 });
  const auth = { Authorization: `Bearer ${srv.token}` };

  try {
    const taskRes = await app.tasks.createTask({
      requestId: "m3c-diff-task",
      kind: "coding",
      summary: "Add answer module",
      criteria: [{ statement: "exports answer = 42" }],
      repository: { remote: repoDir, baseline: baselineOid },
    });
    assert.ok(taskRes.ok, taskRes.ok ? "" : taskRes.error.message);

    const workRes = await app.exec.startWork({
      requestId: "m3c-diff-work",
      taskDefinitionId: taskRes.value.taskId,
      taskRevisionId: taskRes.value.revisionId,
      workerMode: "none",
    });
    assert.ok(workRes.ok, workRes.ok ? "" : workRes.error.message);
    const runId = workRes.value.runId;

    const deliveryId = "deliv-coding-1";
    const receipt = encodeReceipt({
      format: "grounds.git-delivery/v1",
      remote: repoDir,
      ref: `refs/tags/grounds/deliveries/${deliveryId}`,
      commit: commitOid,
      tree: treeOid,
      parents: [baselineOid],
    });

    await units.run("write", async r => {
      const run = await r.taskRuns.get(runId, { lock: true });
      assert.ok(run);
      const at = "2026-12-08T07:10:00.000Z";
      const s1 = start(run, { at });
      assert.ok(s1.ok);
      const item = { type: "candidate" as const, id: deliveryId, receipt };
      const del = submitManifest(s1.value.state, {
        operationId: "op-diff-1",
        origin: "caller",
        check: "accepted",
        items: [item],
        digest: "sha256:" + hash(JSON.stringify([item])),
        at,
      });
      assert.ok(del.ok, del.ok ? "" : del.error.message);
      await r.taskRuns.save(s1.value.state, run.version);
      await r.taskRuns.save(del.value.state, s1.value.state.version);
      return { ok: true as const, value: null };
    });

    const diffRes = await rawHttp({ port: srv.port, path: `/api/runs/${runId}/diff`, headers: auth });
    assert.equal(diffRes.status, 200, diffRes.body);
    const diff = JSON.parse(diffRes.body).data as {
      commit: string;
      baseline: string;
      subject: string;
      totalAdditions: number;
      totalDeletions: number;
      files: { path: string; status: string; additions: number; deletions: number; patch: string }[];
    };
    assert.equal(diff.commit, commitOid);
    assert.equal(diff.baseline, baselineOid);
    assert.equal(diff.subject, "feat: add answer module");
    assert.equal(diff.totalAdditions, 2);
    assert.equal(diff.totalDeletions, 0);
    assert.equal(diff.files.length, 2);
    const srcFile = diff.files.find(f => f.path === "src.ts");
    assert.ok(srcFile);
    assert.equal(srcFile.status, "A");
    assert.match(srcFile.patch, /\+export const answer = 42;/);
    const readmeFile = diff.files.find(f => f.path === "README.md");
    assert.ok(readmeFile);
    assert.equal(readmeFile.status, "M");
    assert.match(readmeFile.patch, /\+line two added/);
  } finally {
    await srv.close();
    await fixture.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});
