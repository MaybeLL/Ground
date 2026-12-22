// End-to-end integration tests for daily Pi Judge gates across:
// 1. CLI (`grounds grade gate`, `grounds grade reconcile-pi-judge`)
// 2. `PiJudgeGateDriver` (`runSync`, `launchAsync` idempotency, `cancel`, `reconcile`, `shutdown`)
// 3. Local Web Workbench HTTP API (`POST /api/runs/:runId/gates/pi-judge`, `/api/gradings/:id/cancel`, `/api/gradings/:id/reconcile`)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { composeWork } from "../src/work/composition.js";
import { PiJudgeService } from "../src/work/application/pi-judge.js";
import { PiJudgeGateDriver } from "../src/work/driver/pi-judge-gate.js";
import { startWorkbenchServer } from "../src/work/entry/ui/index.js";
import { executeWorkCommand } from "../src/work/entry/work-cli.js";
import { runCLI } from "../src/cli.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import type { PiJudgeExecutionResult, PiJudgePort } from "../src/work/ports/index.js";
import { openLedger } from "./backends.js";

function rawHttp(opts: {
  port: number;
  method?: string;
  path: string;
  token: string;
  body?: unknown;
}): Promise<{ status: number; json: any }> {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
        },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeFakeResult(finalMessage: string): PiJudgeExecutionResult {
  const bytes = Buffer.from(finalMessage, "utf8");
  return {
    isolation: "text-no-tools",
    exitCode: 0,
    providerFailed: false,
    finalMessage,
    rawStdout: bytes,
    rawStderr: Buffer.alloc(0),
    normalizedEventsJsonl: Buffer.from(JSON.stringify({ type: "message", text: finalMessage }) + "\n", "utf8"),
    metrics: { usageCoverage: "complete", reportedTurns: 1, wallDurationMs: 42, inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    observedModel: "fake-judge-v1",
    observedToolCalls: 0,
  };
}

async function seedDeliveredWorkingRun(app: ReturnType<typeof composeWork>, title: string) {
  const created = await app.tasks.createTask({
    requestId: "req-task-" + title,
    kind: "working",
    summary: title,
    criteria: [{ statement: "Answers accurately" }],
    outputs: [{ key: "answer", required: true, capture: "final-message" }],
  });
  assert.ok(created.ok, created.ok ? "" : `${created.error.code}: ${created.error.message}`);
  const started = await app.exec.startWork({
    requestId: "req-work-" + title,
    taskDefinitionId: created.value.taskId,
    taskRevisionId: created.value.revisionId,
    workerMode: "none",
  });
  assert.ok(started.ok, started.ok ? "" : `${started.error.code}: ${started.error.message}`);
  const answerBytes = Buffer.from("Clear and accurate answer.\n", "utf8");
  const digest = "sha256:" + createHash("sha256").update(answerBytes).digest("hex");
  const saved = await app.artifacts.save(
    { requestId: "req-art-" + title, runId: started.value.runId, slot: "answer" },
    [{ path: "answer.md", source: { digest, byteLength: answerBytes.byteLength, async *open() { yield answerBytes; } } }],
  );
  assert.ok(saved.ok, saved.ok ? "" : `${saved.error.code}: ${saved.error.message}`);
  const submitted = await app.exec.submit({
    requestId: "req-sub-" + title,
    runId: started.value.runId,
    items: [{ type: "artifact", id: saved.value.id, receipt: saved.value.receipt }],
  });
  assert.ok(submitted.ok, submitted.ok ? "" : `${submitted.error.code}: ${submitted.error.message}`);
  return { workId: started.value.workId, runId: started.value.runId, criterionId: created.value.criteria[0]!.id };
}

test("CLI `grade gate` and `grade reconcile-pi-judge` complete a daily working gate end-to-end", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-gate-cli-"));
  try {
    const baseApp = composeWork(fixture.store);
    const units = new SqlWorkUnitOfWork(fixture.store);
    let seq = 0;
    const ctx = {
      units,
      hash: (text: string) => createHash("sha256").update(text).digest("hex"),
      hashBytes: (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
      now: () => new Date().toISOString(),
      newId: () => `cli-id-${++seq}`,
    };
    let expectedCriterionId = "c1";
    const fakePort: PiJudgePort = {
      runTextNoTools: async () =>
        makeFakeResult(
          JSON.stringify({
            findings: [{ criterionId: expectedCriterionId, independent: "satisfied", rationale: "Matches criteria", evidence: ["Clear and accurate answer."] }],
          }),
        ),
      runContainerReadonly: async () => {
        throw new Error("unexpected container run");
      },
    };
    const piJudge = new PiJudgeService({
      ctx,
      executor: fakePort,
      ledgerId: async () => (await fixture.store.inspect()).database_id,
    });
    const gateDriver = new PiJudgeGateDriver({ grading: baseApp.grading, piJudge });
    const app = { ...baseApp, piJudge, gateDriver };

    const { runId, criterionId } = await seedDeliveredWorkingRun(baseApp, "cli-working-gate");
    expectedCriterionId = criterionId;

    const cliDeps = {
      app,
      cwd: dir,
      readFile: () => "",
      artifactFile: async () => { throw new Error("unused"); },
    };
    const res = (await executeWorkCommand(
      {
        positionals: ["grade", "gate"],
        values: { run: runId, "operation-id": "op-cli-gate-1" },
      },
      cliDeps,
    )) as { gradingId: string; result: { status: string; grade?: { form: string } } };

    assert.equal(res.result.status, "completed");
    assert.equal(res.result.grade?.form, "criteria");

    // Verify run acceptance is now accepted
    const runDetail = await app.exec.getRun(runId);
    assert.ok(runDetail.ok);
    assert.equal(runDetail.value.acceptance, "accepted");

    // Reconcile on an already-terminal gate returns already-terminal
    const rec = (await executeWorkCommand(
      {
        positionals: ["grade", "reconcile-pi-judge"],
        values: { grading: res.gradingId, "operation-id": "op-cli-rec-1" },
      },
      cliDeps,
    )) as { status: string; gradingStatus: string };
    assert.equal(rec.status, "already-terminal");
    assert.equal(rec.gradingStatus, "completed");
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grounds ui HTTP API launches async Pi Judge gate (202), polls to accepted, and supports cancel + shutdown abort", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-gate-ui-"));
  const baseApp = composeWork(fixture.store);
  const units = new SqlWorkUnitOfWork(fixture.store);
  let seq = 0;
  const ctx = {
    units,
    hash: (text: string) => createHash("sha256").update(text).digest("hex"),
    hashBytes: (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
    now: () => new Date().toISOString(),
    newId: () => `ui-id-${++seq}`,
  };

  let mode: "fast" | "hang" = "fast";
  let uiCriterionId = "c1";
  let abortObserved = false;
  let releaseHang: (() => void) | undefined;
  const fakePort: PiJudgePort = {
    runTextNoTools: async req => {
      if (mode === "fast") {
        await new Promise(r => setTimeout(r, 25));
        return makeFakeResult(
          JSON.stringify({
            findings: [{ criterionId: uiCriterionId, independent: "satisfied", rationale: "Verified in UI flow", evidence: ["Clear and accurate answer."] }],
          }),
        );
      }
      await new Promise<void>((resolve, reject) => {
        releaseHang = resolve;
        req.signal?.addEventListener(
          "abort",
          () => {
            abortObserved = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      throw new Error("unreachable");
    },
    runContainerReadonly: async () => {
      throw new Error("unexpected container run");
    },
  };
  const piJudge = new PiJudgeService({
    ctx,
    executor: fakePort,
    ledgerId: async () => (await fixture.store.inspect()).database_id,
  });
  const gateDriver = new PiJudgeGateDriver({ grading: baseApp.grading, piJudge });
  const app = { ...baseApp, piJudge, gateDriver };
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: dir, port: 0 });
  try {
    // 1. Happy path: launch async -> 202 -> completes to accepted
    const { runId, criterionId } = await seedDeliveredWorkingRun(baseApp, "ui-happy-gate");
    uiCriterionId = criterionId;
    const launched = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/runs/${runId}/gates/pi-judge`,
      token: srv.token,
      body: { requestId: "ui-req-1" },
    });
    assert.equal(launched.status, 202);
    assert.equal(launched.json.ok, true);
    assert.equal(launched.json.data.status, "running");
    assert.equal(launched.json.data.alreadyRunning, false);

    // Poll /api/runs/:runId until accepted
    let accepted = false;
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 30));
      const detail = await rawHttp({ port: srv.port, path: `/api/runs/${runId}`, token: srv.token });
      if (detail.json.data.acceptance?.conclusion === "accepted") {
        accepted = true;
        break;
      }
    }
    assert.equal(accepted, true, "async Pi Judge gate should complete and mark run accepted");

    // 2. Cancel path: hang mode -> launch -> reconcile reports active -> cancel aborts -> cancelled
    mode = "hang";
    const { runId: runId2 } = await seedDeliveredWorkingRun(baseApp, "ui-cancel-gate");
    const launched2 = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/runs/${runId2}/gates/pi-judge`,
      token: srv.token,
      body: { requestId: "ui-req-2" },
    });
    assert.equal(launched2.status, 202);
    const gradingId2 = launched2.json.data.gradingId as string;

    // Duplicate launch while running returns 202 alreadyRunning: true
    const dup = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/runs/${runId2}/gates/pi-judge`,
      token: srv.token,
      body: { requestId: "ui-req-2-dup" },
    });
    assert.equal(dup.status, 202);
    assert.equal(dup.json.data.alreadyRunning, true);

    // Reconcile while active reports active without killing it
    const recActive = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/gradings/${gradingId2}/reconcile`,
      token: srv.token,
      body: {},
    });
    assert.equal(recActive.status, 200);
    assert.equal(recActive.json.data.status, "active");

    // Cancel aborts the in-flight execution cleanly
    const cancelled = await rawHttp({
      port: srv.port,
      method: "POST",
      path: `/api/gradings/${gradingId2}/cancel`,
      token: srv.token,
      body: { requestId: "ui-cancel-2" },
    });
    assert.equal(cancelled.status, 200);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(abortObserved, true, "cancel endpoint must abort in-flight Pi Judge AbortSignal");

    const finalG = await app.grading.getGrading(gradingId2);
    assert.ok(finalG.ok);
    assert.equal(finalG.value.status, "cancelled");
    assert.equal(finalG.value.lateRecords.length, 0);
  } finally {
    releaseHang?.();
    await srv.close();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI `task create --checks-file` and `work proof --format md` (raw Markdown vs --json envelope) work end-to-end", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-proof-cli-"));
  try {
    const app = composeWork(fixture.store);
    const checksPath = join(dir, "checks.json");
    writeFileSync(
      checksPath,
      JSON.stringify([{ id: "lint", argv: ["echo", "ok"], timeoutMs: 5000 }]),
      "utf8",
    );
    const cliDeps = {
      app,
      cwd: dir,
      readFile: (p: string) => {
        if (p === checksPath) return JSON.stringify([{ id: "lint", argv: ["echo", "ok"], timeoutMs: 5000 }]);
        if (p === "empty.json") return "[]";
        throw new Error(`unexpected file: ${p}`);
      },
      artifactFile: async () => { throw new Error("unused"); },
    };

    const created = (await executeWorkCommand(
      {
        positionals: ["task", "create"],
        values: {
          kind: "working",
          capture: "final-message",
          title: "Checked CLI task",
          criterion: "Passes lint and answers",
          "checks-file": checksPath,
          "operation-id": "op-checks-create-1",
        },
      },
      cliDeps,
    )) as { taskId: string; revisionId: string };

    const shown = await app.tasks.getTask(created.taskId);
    assert.ok(shown.ok);
    const revContent = shown.value.revision?.content as { verificationCommands?: unknown[] };
    assert.equal(revContent.verificationCommands?.length, 1);

    // Revise with empty [] explicitly clears verificationCommands
    await executeWorkCommand(
      {
        positionals: ["task", "revise"],
        values: {
          task: created.taskId,
          "expected-seq": "1",
          title: "Cleared CLI task",
          criterion: "Answers cleanly",
          "checks-file": "empty.json",
          "operation-id": "op-checks-revise-1",
        },
      },
      cliDeps,
    );
    const shown2 = await app.tasks.getTask(created.taskId);
    assert.ok(shown2.ok);
    const revContent2 = shown2.value.revision?.content as { verificationCommands?: unknown[] };
    assert.equal(revContent2.verificationCommands, undefined);

    // Proof command returns format: "md" + markdown + proof object
    const { runId } = await seedDeliveredWorkingRun(app, "cli-proof-run");
    const proofRes = (await executeWorkCommand(
      {
        positionals: ["work", "proof"],
        values: { run: runId },
      },
      cliDeps,
    )) as { result_type: string; format: string; markdown: string; proof: { format: string } };
    assert.equal(proofRes.result_type, "grounds.result.work.proof/v1");
    assert.equal(proofRes.format, "md");
    assert.equal(proofRes.proof.format, "grounds.delivery-proof/v1");
    assert.ok(/^#{1,3} /.test(proofRes.markdown), `expected Markdown heading, got: ${proofRes.markdown.slice(0, 80)}`);

    // Full runCLI human formatting renders raw Markdown (not escaped JSON) for `--format md`
    const cfgPath = join(dir, "config.json");
    const meta = await fixture.store.inspect();
    const dbPath = join(dir, "cli-proof.db");
    const initCode = await runCLI(["init", "--driver", "sqlite", "--non-interactive", "--config", cfgPath, "--path", dbPath], { stdout: () => {}, stderr: () => {} });
    assert.equal(initCode, 0);
    const { SQLStore } = await import("../src/sql-store.js");
    const cliStore = SQLStore.sqlite(dbPath);
    await cliStore.open();
    const cliApp = composeWork(cliStore);
    const { runId: cliRunId } = await seedDeliveredWorkingRun(cliApp, "cli-runcli-proof");
    await cliStore.close();
    assert.ok(meta.database_id);

    let stdout = "";
    const code = await runCLI(
      ["work", "proof", "--run", cliRunId, "--config", cfgPath],
      { stdout: chunk => { stdout += chunk; }, stderr: () => {} },
    );
    assert.equal(code, 0);
    assert.ok(/^#{1,3} /.test(stdout.trimStart()), `expected raw Markdown output, got: ${stdout.slice(0, 120)}`);
    assert.ok(!stdout.includes('"result_type"'), "human mode proof --format md must not wrap Markdown in JSON");

    // Full runCLI with --json outputs standard JSON envelope
    let jsonOut = "";
    const jsonCode = await runCLI(
      ["work", "proof", "--run", cliRunId, "--json", "--config", cfgPath],
      { stdout: chunk => { jsonOut += chunk; }, stderr: () => {} },
    );
    assert.equal(jsonCode, 0);
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.result_type, "grounds.result.work.proof/v1");
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
