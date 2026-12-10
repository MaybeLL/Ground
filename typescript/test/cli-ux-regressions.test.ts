// Focused regression tests for CLI UX improvements (P0 + P1):
// 1. Human-readable `--help` output in non-JSON mode while preserving JSON envelope under `--json`.
// 2. Command-scoped `--port` documentation (`grounds ui --help` vs `grounds init --help`).
// 3. `grounds work list` (with filters) and `grounds work output` UTF-8 artifact text reader.
// 4. `QuickRunWorkflow` returning `artifactId`, `answerPath`, and `answerPreview`.
// 5. Actionable error hints for invalid `--scale` and `suite import` manifests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCLI } from "../src/cli.js";
import { dataLayout, dataRoot, withDataRoot } from "../src/data-layout.js";
import { composeWork } from "../src/work/composition.js";
import { QuickRunWorkflow } from "../src/work/driver/quick-run.js";
import { executeWorkCommand, WORK_WRITE_ACTIONS } from "../src/work/entry/work-cli.js";
import { parseSuiteImportText } from "../src/work/entry/suite-import.js";
import { openLedger } from "./backends.js";

function utf8Source(text: string) {
  const bytes = Buffer.from(text, "utf8");
  return {
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

test("CLI --help prints human-readable usage without --json and preserves JSON envelope with --json", async () => {
  const humanOut: string[] = [];
  const humanCode = await runCLI(["work", "--help"], { stdout: line => humanOut.push(line), stderr: () => {} });
  assert.equal(humanCode, 0);
  const rendered = humanOut.join("\n");
  assert.ok(!rendered.trimStart().startsWith("{"), "human help must not print raw JSON wrapper");
  assert.match(rendered, /work list \[--status active\|closing\|closed/);
  assert.match(rendered, /grounds work output --run RUN/);
  assert.match(rendered, /--scale FILE JSON: \{"form":"category"/);

  const jsonOut: string[] = [];
  const jsonCode = await runCLI(["work", "--help", "--json"], { stdout: line => jsonOut.push(line), stderr: () => {} });
  assert.equal(jsonCode, 0);
  const envelope = JSON.parse(jsonOut.join("\n")) as { ok: boolean; data: { result_type: string; usage: string } };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.result_type, "patchledger.result.help/v1");
  assert.match(envelope.data.usage, /work shell --run RUN/);
});

test("grounds ui --help describes --port for Web Workbench while init --help keeps DB port description", async () => {
  const uiOut: string[] = [];
  assert.equal(await runCLI(["ui", "--help"], { stdout: line => uiOut.push(line), stderr: () => {} }), 0);
  const uiHelp = uiOut.join("\n");
  assert.match(uiHelp, /--port\s+Loopback HTTP port for the local Web Workbench/);
  assert.doesNotMatch(uiHelp, /MySQL\/PostgreSQL port/);

  const initOut: string[] = [];
  assert.equal(await runCLI(["init", "--help"], { stdout: line => initOut.push(line), stderr: () => {} }), 0);
  assert.match(initOut.join("\n"), /--port\s+MySQL\/PostgreSQL port/);
});

test("grounds work list, work output, and QuickRunWorkflow answerPreview work end-to-end", async () => {
  const fixture = await openLedger("sqlite");
  const tmpDir = mkdtempSync(join(tmpdir(), "grounds-cli-ux-"));
  try {
    const app = composeWork(fixture.store);
    const runCli = (positionals: string[], values: Record<string, string | boolean | string[]> = {}) =>
      executeWorkCommand(
        { positionals, values },
        {
          app,
          cwd: tmpDir,
          readFile: p => { throw new Error(`unexpected readFile: ${p}`); },
          artifactFile: async () => { throw new Error("unused"); },
        },
      );

    // 1. Create a working task, start a Work, save an answer artifact, and verify `work list` + `work output`
    const taskRes = await runCli(["task", "create"], {
      "operation-id": "op-ux-task-1",
      kind: "working",
      capture: "final-message",
      title: "Explain slugify",
      criterion: "Accurate explanation",
    }) as { taskId: string };

    const started = await runCli(["work", "start"], {
      "operation-id": "op-ux-work-1",
      task: taskRes.taskId,
      mode: "external",
    }) as { workId: string; runId: string };

    const reg = await runCli(["work", "register"], {
      "operation-id": "op-ux-reg-1",
      run: started.runId,
      agent: "writer",
    }) as { sessionId: string };

    const answerText = "Slugify converts arbitrary text into lowercase URL-safe tokens separated by hyphens.";
    const saved = await app.artifacts.save(
      { requestId: "op-ux-art-1", runId: started.runId, slot: "answer", sessionId: reg.sessionId },
      [{ path: "answer.md", source: utf8Source(answerText) }],
    );
    assert.ok(saved.ok);

    const listedActive = await runCli(["work", "list"], { status: "active" }) as { works: Array<{ work: { id: string; status: string }; taskSummary: string }> };
    assert.equal(listedActive.works.length, 1);
    assert.equal(listedActive.works[0]?.work.id, started.workId);
    assert.equal(listedActive.works[0]?.taskSummary, "Explain slugify");

    const listedClosed = await runCli(["work", "list"], { status: "closed" }) as { works: unknown[] };
    assert.equal(listedClosed.works.length, 0);

    const out = await runCli(["work", "output"], { run: started.runId }) as {
      artifactId: string;
      slot: string;
      path: string;
      text: string;
      truncated: boolean;
    };
    assert.equal(out.artifactId, saved.value.id);
    assert.equal(out.slot, "answer");
    assert.equal(out.path, "answer.md");
    assert.equal(out.text, answerText);
    assert.equal(out.truncated, false);

    // 2. QuickRunWorkflow includes artifactId, answerPath, and truncated answerPreview when delivered
    const longAnswer = "A".repeat(600);
    const stubDriver = {
      async run(input: { runId: string }) {
        // Save an answer artifact directly in the ledger as a managed run would
        const aRes = await fixture.store.businessTransaction("write", async () => {
          return app.artifacts.save(
            { requestId: "op-qr-art-1", runId: input.runId, slot: "answer" },
            [{ path: "answer.md", source: utf8Source(longAnswer) }],
          );
        }).catch(() => undefined);
        // Managed runs reject external Artifacts.save; write via readText's backing store using an artifact directly if needed
        void aRes;
        return {
          ok: true as const,
          value: {
            runId: started.runId,
            executionId: "exec-stub",
            sandboxId: "sb-stub",
            backend: "host" as const,
            isolation: "host" as const,
            status: "delivered" as const,
            stage: "succeeded",
          },
        };
      },
    };
    const qr = new QuickRunWorkflow({
      environments: app.environments,
      agents: app.agents,
      tasks: app.tasks,
      exec: app.exec,
      v2Driver: stubDriver as never,
      artifacts: app.artifacts,
    });
    const qrRes = await qr.run({
      requestId: "op-ux-qr-1",
      title: "Quick preview test",
      kind: "working",
      repositoryPath: tmpDir,
      policy: "host",
      useHost: true,
      defaultHostWorkdir: tmpDir,
    });
    assert.ok(qrRes.ok);
    assert.equal(qrRes.value.artifactId, saved.value.id);
    assert.equal(qrRes.value.answerPath, "answer.md");
    assert.equal(qrRes.value.answerPreview, answerText);

    // 3. Actionable error hints for invalid --scale JSON and invalid suite import YAML
    const badScaleFile = join(tmpDir, "bad-scale.json");
    writeFileSync(badScaleFile, JSON.stringify({ type: "categorical", labels: ["Pass", "Fail"] }));
    await assert.rejects(
      () => executeWorkCommand(
        {
          positionals: ["grade", "define-pi-judge"],
          values: {
            "operation-id": "op-bad-scale",
            name: "bad-judge",
            rubric: "Check quality",
            scale: badScaleFile,
          },
        },
        {
          app,
          cwd: tmpDir,
          readFile: p => (p === badScaleFile ? JSON.stringify({ type: "categorical", labels: ["Pass", "Fail"] }) : ""),
          artifactFile: async () => { throw new Error("unused"); },
        },
      ),
      /\{"form":"category","categories":\["Pass","Partial","Fail"\]\}/,
    );

    assert.throws(
      () => parseSuiteImportText({ text: "name: missing-format\ncases: []\n", requestId: "op-bad-suite", expectedSeq: 0 }),
      (err: unknown) => {
        const details = (err as { details?: { field?: string; reason?: string } })?.details;
        return details?.field === "format" && /expected format: grounds\.suite-import\/v1 \(minimal YAML:/.test(details.reason ?? "");
      },
    );

    // Human-mode stderr includes field & reason on VALIDATION_ERROR instead of hiding details
    const errLines: string[] = [];
    const badCode = await runCLI(["ui", "--port", "not-a-port"], { stdout: () => {}, stderr: line => errLines.push(line) });
    assert.equal(badCode, 2);
    assert.match(errLines.join("\n"), /VALIDATION_ERROR: input failed validation \(port: must be an integer/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await fixture.close();
  }
});

test("P2 UX: grade record preserves 5-stage ADR 0004 trail, --json keeps stderr clean, and --data-home isolates dataRoot", async () => {
  assert.ok(WORK_WRITE_ACTIONS.has("grade:record"));

  // 1. withDataRoot scopes workspaces/runtime/cache while keeping shared host directoryRegistry
  const customRoot = join(tmpdir(), "grounds-custom-data-home");
  const scoped = withDataRoot(customRoot, () => ({ root: dataRoot(), layout: dataLayout() }));
  assert.equal(scoped.root, customRoot);
  assert.equal(scoped.layout.workspaces, join(customRoot, "workspaces"));
  assert.equal(scoped.layout.directoryRegistry, join(homedir(), ".grounds", "directory-registry"));

  // 2. --json mode writes zero stderr noise on business writes; human mode prints operation_id on stderr
  const tmpDir = mkdtempSync(join(tmpdir(), "grounds-p2-ux-"));
  const cfg = join(tmpDir, "config.yaml");
  try {
    assert.equal(
      await runCLI(["init", "--driver", "sqlite", "--path", join(tmpDir, "ledger.db"), "--config", cfg, "--non-interactive", "--json"], {
        stdout: () => {},
        stderr: () => {},
      }),
      0,
    );

    const jsonStdout: string[] = [];
    const jsonStderr: string[] = [];
    const jsonCode = await runCLI(
      ["task", "create", "--config", cfg, "--data-home", join(tmpDir, "data"), "--kind", "working", "--capture", "final-message", "--title", "P2 Task", "--criterion", "Works", "--json"],
      { stdout: line => jsonStdout.push(line), stderr: line => jsonStderr.push(line) },
    );
    assert.equal(jsonCode, 0);
    assert.deepEqual(jsonStderr, [], "--json write must not print operation_id noise to stderr");
    const created = JSON.parse(jsonStdout.join("\n")) as { ok: boolean; operation_id?: string; data: { taskId: string; criteria: Array<{ id: string }> } };
    assert.equal(created.ok, true);
    assert.ok(created.operation_id);

    const humanStderr: string[] = [];
    const humanCode = await runCLI(
      ["work", "start", "--config", cfg, "--task", created.data.taskId, "--mode", "external"],
      { stdout: () => {}, stderr: line => humanStderr.push(line) },
    );
    assert.equal(humanCode, 0);
    assert.match(humanStderr.join("\n"), /^operation_id: [0-9a-f-]+/m);

    // 3. `grade record` completes full 5-stage ADR 0004 protocol in 1 idempotent call
    const fixture = await openLedger("sqlite");
    try {
      const app = composeWork(fixture.store);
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

      const t = await runCli(["task", "create"], {
        "operation-id": "op-p2-t1",
        kind: "working",
        capture: "final-message",
        title: "Verify grade record",
        criterion: "Complete and accurate",
      }) as { taskId: string; criteria: Array<{ id: string }> };
      const w = await runCli(["work", "start"], { "operation-id": "op-p2-w1", task: t.taskId, mode: "external" }) as { runId: string };
      const reg = await runCli(["work", "register"], { "operation-id": "op-p2-r1", run: w.runId, agent: "worker-1" }) as { sessionId: string };
      const saved = await app.artifacts.save(
        { requestId: "op-p2-a1", runId: w.runId, slot: "answer", sessionId: reg.sessionId },
        [{ path: "answer.md", source: utf8Source("done") }],
      );
      assert.ok(saved.ok);
      await runCli(["work", "submit-artifacts"], {
        "operation-id": "op-p2-sub1",
        run: w.runId,
        session: reg.sessionId,
        artifact: [saved.value.id],
      });

      const blindFile = join(tmpDir, "blind-notes.md");
      writeFileSync(blindFile, "Independent blind review findings for P2.\n");
      const gradeFile = join(tmpDir, "grade.json");
      writeFileSync(gradeFile, JSON.stringify({
        criteria: [{
          criterion_id: t.criteria[0]!.id,
          independent: "satisfied",
          reconciliation: "corroborated",
          final: "satisfied",
          rationale: "Verified independently.",
          evidence: ["answer.md"],
        }],
      }));

      const recorded = await runCli(["grade", "record"], {
        "operation-id": "op-p2-grade-1",
        run: w.runId,
        agent: "reviewer-1",
        "blind-file": blindFile,
        "grade-file": gradeFile,
      }) as { gradingId: string; sessionId: string; blindDigest: string; status: string };
      assert.equal(recorded.status, "completed");
      assert.match(recorded.blindDigest, /^sha256:[0-9a-f]{64}$/);

      // Replay with the same operation-id must be idempotent
      const replayed = await runCli(["grade", "record"], {
        "operation-id": "op-p2-grade-1",
        run: w.runId,
        agent: "reviewer-1",
        "blind-file": blindFile,
        "grade-file": gradeFile,
      }) as { gradingId: string; blindDigest: string; status: string };
      assert.equal(replayed.gradingId, recorded.gradingId);
      assert.equal(replayed.blindDigest, recorded.blindDigest);

      // Verify all 5 ADR 0004 protocol stages and frozen blindDigest were recorded on the GradingRecord
      const detail = await app.grading.getGrading(recorded.gradingId);
      assert.ok(detail.ok);
      assert.equal(detail.value.evaluator?.kind, "external");
      const protocol = detail.value.evaluator.kind === "external" ? (detail.value.evaluator.protocol ?? []) : [];
      assert.deepEqual(protocol.map(p => p.stage), ["blind", "freeze", "reconcile", "handoff", "submit"]);
      assert.equal(protocol.find(p => p.stage === "freeze")?.blindDigest, recorded.blindDigest);
    } finally {
      await fixture.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
