// M3-b integration tests for `grounds ui` compiled SPA hosting (`dist/ui/`) and
// Evaluation & Multi-Batch Comparison Lab end-to-end API payloads.
// Verifies:
// 1. `startWorkbenchServer` automatically discovers `typescript/dist/ui/index.html`, serves
//    the Vite bundle (`assets/*.js`, `assets/*.css`) with immutable cache headers and proper MIME,
//    falls back SPA paths (`/compare`, `/evaluations`) to `index.html`, and returns 404 for missing `.js`.
// 2. End-to-end Evaluation & Compare Lab flow with two graded batches (`microvm` vs `host`):
//    - YAML suite import -> 2 batches -> delivered artifacts + execution metrics + Pi Judge grading
//    - `/api/compare?batches=b1,b2` exposes `comparability.status === "warning"` (`worker:host` vs `worker:microvm`),
//      accurate `categoryRates`, honest partial `coverageLabel` ("1/2 runs reported usage"),
//      per-case `deltaVsBaseline === "improved"` with Pi Judge `rationale`/`evidence`,
//      and frozen answer preview via `/api/runs/:runId` + `/api/runs/:runId/artifacts/:artifactId/file`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  attachSandbox,
  beginExecution,
  claimRunner,
  confirmExecutionStopped,
  markReady,
  prepareExecution,
  providerEnded,
  recordExecutionMetrics,
  registerManagedWorker,
  requestSandbox,
  start,
  submitManifest,
  workerStopped,
  type ExecutionMetrics,
  type IsolationLevel,
  type RuntimeBackend,
} from "../src/work/domain/index.js";
import type { PiJudgePort } from "../src/work/ports/index.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { archiveFiles } from "../src/work/application/artifacts.js";
import { PiJudgeService } from "../src/work/application/pi-judge.js";
import { composeWork } from "../src/work/composition.js";
import { startWorkbenchServer } from "../src/work/entry/ui/index.js";
import { openLedger } from "./backends.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function utf8Source(text: string) {
  const bytes = Buffer.from(text, "utf8");
  return {
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    async *open() {
      yield bytes;
    },
  };
}

function rawHttp(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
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
        res.on("end", () => {
          resolveReq({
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

test("grounds ui serves compiled dist/ui Vite SPA bundle, MIME types, SPA fallback, and 404 for missing assets", async () => {
  const distUiDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "../dist/ui");
  assert.equal(existsSync(join(distUiDir, "index.html")), true, `expected built frontend at ${distUiDir}/index.html`);

  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-m3b-static-"));
  const app = composeWork(fixture.store);
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: dir, port: 0 });
  const auth = { Authorization: `Bearer ${srv.token}` };
  try {
    // Root returns compiled Vite index.html (not the fallback HTML)
    const root = await rawHttp({ port: srv.port, path: "/", headers: auth });
    assert.equal(root.status, 200);
    assert.match(String(root.headers["content-type"]), /^text\/html/);
    assert.match(root.body, /<div id="root"><\/div>/);
    assert.doesNotMatch(root.body, /not built yet/i);

    // Extract compiled JS and CSS asset paths from index.html and fetch them
    const jsMatch = root.body.match(/src="(\/assets\/[^"]+\.js)"/);
    const cssMatch = root.body.match(/href="(\/assets\/[^"]+\.css)"/);
    assert.ok(jsMatch?.[1], `expected Vite JS bundle link in index.html:\n${root.body}`);
    assert.ok(cssMatch?.[1], `expected Vite CSS bundle link in index.html:\n${root.body}`);

    const jsRes = await rawHttp({ port: srv.port, path: jsMatch[1], headers: auth });
    assert.equal(jsRes.status, 200);
    assert.match(String(jsRes.headers["content-type"]), /javascript/);
    assert.match(String(jsRes.headers["cache-control"]), /immutable/);
    assert.ok(jsRes.body.length > 10_000);

    const cssRes = await rawHttp({ port: srv.port, path: cssMatch[1], headers: auth });
    assert.equal(cssRes.status, 200);
    assert.match(String(cssRes.headers["content-type"]), /text\/css/);
    assert.ok(cssRes.body.length > 1_000);

    // SPA fallback for client routes
    const spaRoute = await rawHttp({ port: srv.port, path: "/compare?tab=compare", headers: auth });
    assert.equal(spaRoute.status, 200);
    assert.match(spaRoute.body, /<div id="root"><\/div>/);

    // Missing asset with file extension returns 404 (not index.html)
    const missingAsset = await rawHttp({ port: srv.port, path: "/assets/does-not-exist.js", headers: auth });
    assert.equal(missingAsset.status, 404);
  } finally {
    await srv.close();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grounds ui Compare Lab APIs deliver isolation warning, honest token coverage, categoryRates, and per-case answer preview", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-m3b-compare-"));
  const app = composeWork(fixture.store);
  const units = new SqlWorkUnitOfWork(fixture.store);
  const srv = await startWorkbenchServer({ app, store: fixture.store, cwd: dir, port: 0 });
  const auth = { Authorization: `Bearer ${srv.token}` };

  let seq = 0;
  let clockMs = Date.parse("2026-12-08T06:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return new Date(clockMs).toISOString();
  };
  const newId = () => `m3b-${++seq}`;

  try {
    // 1. Publish OCI environment, agent & import a 2-case YAML suite with builtin Pi Judge via HTTP API
    const envRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/environments/oci",
      headers: auth,
      body: JSON.stringify({ name: "eval-oci-env", image: "node:22-alpine", network: { mode: "default" } }),
    });
    assert.equal(envRes.status, 201, envRes.body);
    const { environmentId: envId, revisionId: envRevId } = JSON.parse(envRes.body).data as {
      environmentId: string;
      revisionId: string;
    };

    const agentRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/agents",
      headers: auth,
      body: JSON.stringify({ name: "eval-pi", provider: "pi", model: "gpt-4o-mini" }),
    });
    assert.equal(agentRes.status, 201, agentRes.body);
    const { agentId, revisionId: agentRevId } = JSON.parse(agentRes.body).data as {
      agentId: string;
      revisionId: string;
    };

    const graderRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/graders/pi-judge",
      headers: auth,
      body: JSON.stringify({
        name: "shared-qa-judge",
        rubric: "Grade Pass when all required facts match the reference answer; Partial if incomplete; Fail otherwise.",
        scale: { form: "category", categories: ["Pass", "Partial", "Fail"] },
        isolation: "text-no-tools",
      }),
    });
    assert.equal(graderRes.status, 201, graderRes.body);
    const { graderId, revisionId: graderRevId } = JSON.parse(graderRes.body).data as {
      graderId: string;
      revisionId: string;
    };

    const suiteYaml = [
      "format: grounds.suite-import/v1",
      "name: billing-qa",
      "cases:",
      "  - key: refund-window",
      "    kind: working",
      `    environment: ${envId}`,
      "    title: State the refund eligibility window",
      "    capture: final-message",
      "    bindings:",
      "      - key: accuracy",
      "        grader:",
      "          type: ref",
      `          definitionId: ${graderId}`,
      `          revisionId: ${graderRevId}`,
      "        materials:",
      "          - role: reference-answer",
      "            path: ref.md",
      "            content: 14 days for unused items.",
      "  - key: invoice-pdf",
      "    kind: working",
      `    environment: ${envId}`,
      "    title: Explain how to download an invoice PDF",
      "    capture: final-message",
      "    bindings:",
      "      - key: accuracy",
      "        grader:",
      "          type: ref",
      `          definitionId: ${graderId}`,
      `          revisionId: ${graderRevId}`,
      "        materials:",
      "          - role: reference-answer",
      "            path: ref.md",
      "            content: Open Billing Settings and click Download PDF.",
    ].join("\n");

    const importRes = await rawHttp({
      port: srv.port,
      method: "POST",
      path: "/api/suites/import",
      headers: auth,
      body: JSON.stringify({ content: suiteYaml, formatHint: "yaml" }),
    });
    assert.equal(importRes.status, 201, importRes.body);
    const suiteId = JSON.parse(importRes.body).data.suiteId as string;

    // Verify GET /api/suites/:suiteId/revisions/1 returns both cases
    const suiteRevRes = await rawHttp({ port: srv.port, path: `/api/suites/${suiteId}/revisions/1`, headers: auth });
    assert.equal(suiteRevRes.status, 200, suiteRevRes.body);
    assert.equal(JSON.parse(suiteRevRes.body).data.cases.length, 2);

    // 2. Define 2 experiments on the exact same suite & launch 2 batches
    const defineAndLaunch = async (expName: string) => {
      const expRes = await rawHttp({
        port: srv.port,
        method: "POST",
        path: "/api/experiments",
        headers: auth,
        body: JSON.stringify({ name: expName, suiteId, seq: 1, agentId, agentRevisionId: agentRevId, repositoryPath: dir }),
      });
      assert.equal(expRes.status, 201, expRes.body);
      const experimentId = JSON.parse(expRes.body).data.experimentId as string;
      const launchRes = await rawHttp({
        port: srv.port,
        method: "POST",
        path: `/api/experiments/${experimentId}/launch`,
        headers: auth,
        body: JSON.stringify({ repeatCount: 1, taskConcurrency: 2 }),
      });
      assert.equal(launchRes.status, 201, launchRes.body);
      return JSON.parse(launchRes.body).data.batchId as string;
    };

    const batchMicrovm = await defineAndLaunch("baseline-microvm");
    const batchHost = await defineAndLaunch("candidate-host");

    // Helper to execute members with deterministic sandbox isolation, frozen answer artifact, metrics, and Pi Judge grade
    const judgeSpec = new Map<string, { category: string; rationale: string; evidence: string[]; tokens: number }>();
    const executor: PiJudgePort = {
      async runTextNoTools(req) {
        const parsed = JSON.parse(req.prompt) as { frozenAnswer: string };
        const s = judgeSpec.get(parsed.frozenAnswer)!;
        const msg = JSON.stringify({
          grade: { form: "category", category: s.category },
          rationale: s.rationale,
          evidence: s.evidence,
        });
        return {
          isolation: "text-no-tools",
          exitCode: 0,
          providerFailed: false,
          finalMessage: msg,
          rawStdout: Buffer.from(msg, "utf8"),
          rawStderr: Buffer.alloc(0),
          normalizedEventsJsonl: Buffer.from(msg + "\n", "utf8"),
          metrics: {
            wallDurationMs: 210,
            usageCoverage: "complete",
            reportedTurns: 1,
            inputTokens: s.tokens - 25,
            outputTokens: 25,
            totalTokens: s.tokens,
          },
          observedModel: "judge-mini",
          observedToolCalls: 0,
        };
      },
      async runContainerReadonly() {
        throw new Error("unused");
      },
    };
    const piJudge = new PiJudgeService({
      ctx: { units, hash, now, newId },
      executor,
      ledgerId: async () => (await fixture.store.inspect()).database_id,
    });

    const driveBatch = async (
      batchId: string,
      backend: RuntimeBackend,
      isolation: IsolationLevel,
      specs: Record<string, { answer: string; metrics: ExecutionMetrics; category: string; rationale: string; evidence: string[] }>,
    ) => {
      const ctx = { units, hash, now, newId };
      for (;;) {
        const next = await app.members.next(batchId);
        assert.ok(next.ok, next.ok ? "" : next.error.message);
        if (next.value.state !== "started") break;
        const { key: memberKey, runId, executionId } = next.value;
        const caseKey = memberKey.replace(/#\d+$/, "");
        const spec = specs[caseKey]!;
        judgeSpec.set(spec.answer, {
          category: spec.category,
          rationale: spec.rationale,
          evidence: spec.evidence,
          tokens: 180,
        });

        await units.run("write", async r => {
          const run = await r.taskRuns.get(runId, { lock: true });
          const exec = await r.executions.get(executionId, { lock: true });
          assert.ok(run && exec);
          const at = now();
          const sbId = newId();
          const sbReq = requestSandbox({
            id: sbId,
            owner: { type: "task_run", id: run.id },
            retention: "keep",
            location: { hostId: "test-host", daemonId: `${backend}-local`, runtimeId: `${backend}-local` },
            at,
          });
          assert.ok(sbReq.ok, sbReq.ok ? "" : sbReq.error.message);
          const sbReady = markReady(sbReq.value.state, {
            workspace: { ref: dir, origin: "own" },
            runtime: { instanceId: `inst-${sbId}`, environmentRevisionId: envRevId, backend, isolation },
            at,
          });
          assert.ok(sbReady.ok, sbReady.ok ? "" : sbReady.error.message);
          await r.sandboxes.create(sbReq.value.state);
          await r.sandboxes.save(sbReady.value.state, sbReq.value.state.version);

          const attached = attachSandbox(run, { sandboxId: sbId, at });
          assert.ok(attached.ok, attached.ok ? "" : attached.error.message);
          const s1 = start(attached.value.state, { at });
          assert.ok(s1.ok, s1.ok ? "" : s1.error.message);
          const s2 = registerManagedWorker(s1.value.state, { executionId, at });
          assert.ok(s2.ok, s2.ok ? "" : s2.error.message);

          const e1 = prepareExecution(exec, { sandboxId: sbId, at });
          assert.ok(e1.ok);
          const e2 = claimRunner(e1.value.state, { runnerId: `runner-${runId}`, at });
          assert.ok(e2.ok);
          const e3 = beginExecution(e2.value.state, { runnerId: `runner-${runId}`, sessionRef: `sess-${runId}`, at });
          assert.ok(e3.ok);
          const e4 = providerEnded(e3.value.state, { outcome: "succeeded", at });
          assert.ok(e4.ok);
          const e5 = recordExecutionMetrics(e4.value.state, { metrics: spec.metrics, at });
          assert.ok(e5.ok);
          const e6 = confirmExecutionStopped(e5.value.state, { at });
          assert.ok(e6.ok);

          await r.executions.save(e1.value.state, exec.version);
          await r.executions.save(e2.value.state, e1.value.state.version);
          await r.executions.save(e3.value.state, e2.value.state.version);
          await r.executions.save(e4.value.state, e3.value.state.version);
          await r.executions.save(e5.value.state, e4.value.state.version);
          await r.executions.save(e6.value.state, e5.value.state.version);

          const artId = `art-${runId}`;
          const saved = await archiveFiles(r, ctx, { id: artId, runId, slot: "answer", executionId }, [
            { path: "answer.md", source: utf8Source(spec.answer) },
          ]);
          await r.artifacts.save(saved, at);

          const wStop = workerStopped(s2.value.state, { outcome: "succeeded", at });
          assert.ok(wStop.ok, wStop.ok ? "" : wStop.error.message);
          const item = { type: "artifact" as const, id: artId, receipt: saved.receipt };
          const del = submitManifest(wStop.value.state, {
            operationId: `deliv-${runId}`,
            origin: "contract",
            check: "accepted",
            items: [item],
            digest: "sha256:" + hash(JSON.stringify([item])),
            trajectoryReceipt: "sql-evidence:sha256:" + hash(runId),
            at,
          });
          assert.ok(del.ok, del.ok ? "" : del.error.message);
          await r.taskRuns.save(attached.value.state, run.version);
          await r.taskRuns.save(s1.value.state, attached.value.state.version);
          await r.taskRuns.save(s2.value.state, s1.value.state.version);
          await r.taskRuns.save(wStop.value.state, s2.value.state.version);
          await r.taskRuns.save(del.value.state, wStop.value.state.version);
          return { ok: true as const, value: null };
        });

        const admitted = await app.members.measure(batchId, memberKey, "accuracy", `m-${runId}`);
        assert.ok(admitted.ok, admitted.ok ? "" : admitted.error.message);
        const gradingId = (admitted.value as { gradingId: string }).gradingId;
        const graded = await piJudge.run({ gradingId });
        assert.ok(graded.ok, graded.ok ? "" : graded.error.message);
      }
    };

    await driveBatch(batchMicrovm, "microsandbox", "microvm", {
      "refund-window": {
        answer: "Refunds are allowed within 14 days.",
        metrics: { wallDurationMs: 1400, usageCoverage: "complete", reportedTurns: 1, inputTokens: 300, outputTokens: 100, totalTokens: 400 },
        category: "Partial",
        rationale: "Mentioned 14 days but omitted unused item condition.",
        evidence: ["Refunds are allowed within 14 days."],
      },
      "invoice-pdf": {
        answer: "Go to Billing Settings and click Download PDF.",
        metrics: { wallDurationMs: 900, usageCoverage: "complete", reportedTurns: 1, inputTokens: 250, outputTokens: 80, totalTokens: 330 },
        category: "Pass",
        rationale: "Accurately stated Billing Settings -> Download PDF.",
        evidence: ["Go to Billing Settings and click Download PDF."],
      },
    });

    await driveBatch(batchHost, "host", "host", {
      "refund-window": {
        answer: "Full refunds are granted within 14 days for unused items.",
        metrics: { wallDurationMs: 1100, usageCoverage: "complete", reportedTurns: 1, inputTokens: 320, outputTokens: 130, totalTokens: 450 },
        category: "Pass",
        rationale: "Covered both the 14-day window and unused condition.",
        evidence: ["14 days", "unused items"],
      },
      "invoice-pdf": {
        answer: "Open Billing Settings and click Download PDF to save your invoice.",
        metrics: { wallDurationMs: 850, usageCoverage: "unavailable", reportedTurns: 0 },
        category: "Pass",
        rationale: "Clear and exact steps.",
        evidence: ["Billing Settings", "Download PDF"],
      },
    });

    // 3. Call /api/compare and verify all M3-b visualization payloads
    const cmpRes = await rawHttp({
      port: srv.port,
      path: `/api/compare?batches=${batchMicrovm},${batchHost}`,
      headers: auth,
    });
    assert.equal(cmpRes.status, 200, cmpRes.body);
    const cmp = JSON.parse(cmpRes.body).data as {
      comparability: { status: string; issues: { severity: string; field: string; detail: string }[] };
      batches: {
        batchId: string;
        isolationTags: string[];
        dimensions: { requirement: string; categoryRates: Record<string, number> }[];
        tokens: { coverageLabel: string; meanTotalTokens: number | null };
        judgeTokens: { coverageLabel: string; meanTotalTokens: number | null };
      }[];
      caseDiffs: {
        caseKey: string;
        batches: {
          batchId: string;
          deltaVsBaseline: string;
          repeats: { runId: string; rationale?: string; evidence?: string[] }[];
        }[];
      }[];
    };

    // Comparability warning for worker:host vs worker:microvm
    assert.equal(cmp.comparability.status, "warning");
    assert.ok(
      cmp.comparability.issues.some(i => i.severity === "warning" && i.field === "isolation"),
      JSON.stringify(cmp.comparability.issues),
    );

    // Quality categoryRates & honest token coverage denominator
    const baseBatch = cmp.batches[0]!;
    const candBatch = cmp.batches[1]!;
    assert.equal(baseBatch.dimensions[0]!.categoryRates.Pass, 50);
    assert.equal(baseBatch.dimensions[0]!.categoryRates.Partial, 50);
    assert.equal(candBatch.dimensions[0]!.categoryRates.Pass, 100);
    assert.equal(baseBatch.tokens.coverageLabel, "2/2 runs reported usage");
    assert.equal(candBatch.tokens.coverageLabel, "1/2 runs reported usage");
    assert.equal(candBatch.tokens.meanTotalTokens, 450); // Never zero-filled for the unavailable run!
    assert.equal(candBatch.judgeTokens.coverageLabel, "2/2 runs reported usage");

    // Per-case diff improved + rationale/evidence + frozen answer preview drill-down
    const refundRow = cmp.caseDiffs.find(r => r.caseKey === "refund-window")!;
    assert.equal(refundRow.batches[1]!.deltaVsBaseline, "improved");
    assert.match(refundRow.batches[1]!.repeats[0]!.rationale ?? "", /14-day window/);
    assert.deepEqual(refundRow.batches[1]!.repeats[0]!.evidence, ["14 days", "unused items"]);

    const candRunId = refundRow.batches[1]!.repeats[0]!.runId;
    const runRes = await rawHttp({ port: srv.port, path: `/api/runs/${candRunId}`, headers: auth });
    assert.equal(runRes.status, 200);
    const runDetail = JSON.parse(runRes.body).data as {
      artifacts: { id: string; files: { path: string }[] }[];
    };
    const artId = runDetail.artifacts[0]!.id;
    const artPath = runDetail.artifacts[0]!.files[0]!.path;

    const fileRes = await rawHttp({
      port: srv.port,
      path: `/api/runs/${candRunId}/artifacts/${artId}/file?path=${encodeURIComponent(artPath)}`,
      headers: auth,
    });
    assert.equal(fileRes.status, 200, fileRes.body);
    assert.equal(
      JSON.parse(fileRes.body).data.text,
      "Full refunds are granted within 14 days for unused items.",
    );
  } finally {
    await srv.close();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
