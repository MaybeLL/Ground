import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

let prevM2cDataHome: string | undefined;
let isolatedM2cDataHome: string | undefined;
before(() => {
  prevM2cDataHome = process.env.GROUNDS_DATA_HOME;
  isolatedM2cDataHome = mkdtempSync(join(tmpdir(), "grounds-m2c-home-"));
  process.env.GROUNDS_DATA_HOME = isolatedM2cDataHome;
});
after(() => {
  if (prevM2cDataHome === undefined) delete process.env.GROUNDS_DATA_HOME;
  else process.env.GROUNDS_DATA_HOME = prevM2cDataHome;
  if (isolatedM2cDataHome) rmSync(isolatedM2cDataHome, { recursive: true, force: true });
});
import {
  beginIntervention,
  createTaskRun,
  start,
  submitManifest,
  type CodeArchivePort,
  type OciEnvironmentContent,
} from "../src/work/domain/index.js";
import type { PiJudgePort } from "../src/work/ports/index.js";
import {
  MicrosandboxAdapter,
  PiJudgeRunner,
  probeMicrosandbox,
  SqlWorkUnitOfWork,
} from "../src/work/adapters/index.js";
import { ArchiveRepairs } from "../src/work/application/archive-repairs.js";
import { Artifacts } from "../src/work/application/artifacts.js";
import { EvaluationSuites } from "../src/work/application/evaluation-suites.js";
import {
  PiJudgeService,
  parsePiJudgeVerdict,
  resolveJudgeIsolation,
} from "../src/work/application/pi-judge.js";
import { openLedger } from "./backends.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function utf8Source(text: string) {
  const bytes = Buffer.from(text, "utf8");
  return {
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    async *open() { yield bytes; },
  };
}

async function seedQaGrading(opts: { isolation: "auto" | "container-readonly" | "text-no-tools"; executor: PiJudgePort }) {
  const dir = mkdtempSync(join(tmpdir(), "grounds-m2c-"));
  const { store, close } = await openLedger("sqlite");
  const units = new SqlWorkUnitOfWork(store);
  let seq = 0;
  let clockMs = Date.parse("2026-12-07T02:00:00.000Z");
  const now = () => { clockMs += 1000; return new Date(clockMs).toISOString(); };
  const newId = () => `j-${++seq}`;
  const ctx = { units, hash, now, newId };

  const throwingArchive = {} as unknown as CodeArchivePort;
  const repairs = new ArchiveRepairs({ units, clock: { now }, ids: { next: newId }, hash, archive: throwingArchive });
  const suites = new EvaluationSuites({
    ...ctx,
    archive: throwingArchive,
    repairs,
    capture: bytes => ({ digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), base64: Buffer.from(bytes).toString("base64") }),
  });
  const artifacts = new Artifacts(ctx);
  const piJudge = new PiJudgeService({ ctx, executor: opts.executor, ledgerId: async () => "ledger-m2c" });

  const refBytes = Buffer.from("Check gateway timeout vs upstream service timeout first.", "utf8");
  const imported = await suites.importSuite({
    requestId: "req-imp-m2c",
    format: "grounds.suite-import/v1",
    name: "qa-judge-bench",
    expectedSeq: 0,
    cases: [{
      key: "qa-504",
      kind: "working",
      title: "Triage order API 504 spikes",
      prompt: "What should be checked first when 504 errors spike?",
      capture: "final-message",
      bindings: [{
        key: "accuracy",
        grader: {
          type: "builtin-pi-judge",
          isolation: opts.isolation,
          provider: "openai",
          model: "gpt-4o-mini",
          rubric: "Pass if gateway vs upstream timeout check is mentioned; Partial if vague; Fail if wrong.",
          scale: { form: "category", categories: ["Pass", "Partial", "Fail"] },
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
  assert.equal(imported.ok, true, imported.ok ? "" : imported.error.message);
  if (!imported.ok) throw new Error(imported.error.message);

  // Create a delivered working TaskRun with answer.md frozen in SavedArtifact
  const caseInfo = imported.value.cases[0]!;
  const runId = "run-qa-1";
  await units.run("write", async r => {
    const taskRev = await r.definitions.getRevision(caseInfo.taskId, caseInfo.taskRevisionId);
    assert.ok(taskRev);
    const created = createTaskRun({
      id: runId,
      taskRevision: { kind: "task", definitionId: taskRev.definitionId, revisionId: taskRev.id, seq: taskRev.seq, digest: taskRev.digest },
      workerMode: "none",
      retention: "release",
      at: now(),
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error(created.error.message);
    await r.taskRuns.create(created.value.state);
    const started = start(created.value.state, { at: now() });
    assert.equal(started.ok, true);
    if (!started.ok) throw new Error(started.error.message);
    await r.taskRuns.save(started.value.state, created.value.state.version);
  });

  const saved = await artifacts.save(
    { requestId: "art-ans-1", runId, slot: "answer" },
    [{ path: "answer.md", source: utf8Source("First check the gateway timeout against the upstream order service timeout.") }],
  );
  assert.equal(saved.ok, true, saved.ok ? "" : saved.error.message);
  if (!saved.ok) throw new Error(saved.error.message);

  await units.run("write", async r => {
    const run = await r.taskRuns.get(runId, { lock: true });
    assert.ok(run);
    const item = { type: "artifact" as const, id: saved.value.id, receipt: saved.value.receipt };
    const submitted = submitManifest(run, {
      operationId: "sub-1",
      origin: "caller",
      check: "accepted",
      items: [item],
      digest: "sha256:" + hash(JSON.stringify([item])),
      at: now(),
    });
    assert.equal(submitted.ok, true, submitted.ok ? "" : submitted.error.message);
    if (!submitted.ok) throw new Error(submitted.error.message);
    await r.taskRuns.save(submitted.value.state, run.version);
  });

  const measured = await suites.measure({
    requestId: "req-measure-1",
    suiteId: imported.value.suiteId,
    seq: 1,
    caseKey: "qa-504",
    bindingKey: "accuracy",
    runId,
    deliveryId: saved.value.id,
  }, dir);
  assert.equal(measured.ok, true, measured.ok ? "" : measured.error.message);
  if (!measured.ok) throw new Error(measured.error.message);
  const gradingId = measured.value.gradingId;

  return {
    dir,
    units,
    piJudge,
    gradingId,
    cleanup: async () => {
      await close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("resolveJudgeIsolation selects two-tier isolation accurately", () => {
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message" }), "text-no-tools");
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "files" }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "coding" }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "auto", taskKind: "working", capture: "final-message", hasNonTextMaterials: true }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "container-readonly", taskKind: "working", capture: "final-message" }), "container-readonly");
  assert.equal(resolveJudgeIsolation({ requested: "text-no-tools", taskKind: "coding" }), "text-no-tools");
});

test("parsePiJudgeVerdict enforces strict schema and rejects malformed or unsubstantiated scores", () => {
  const catScale = { form: "category" as const, categories: ["Pass", "Partial", "Fail"] };
  const okCat = parsePiJudgeVerdict(
    '```json\n{"grade":{"form":"category","category":"Pass"},"rationale":"Matches reference","evidence":["gateway timeout"]}\n```',
    catScale,
  );
  assert.equal(okCat.ok, true);
  if (okCat.ok) {
    assert.deepEqual(okCat.value.grade, { form: "category", category: "Pass" });
    assert.equal(okCat.value.rationale, "Matches reference");
  }

  // Unknown category rejected
  assert.equal(parsePiJudgeVerdict('{"grade":{"form":"category","category":"Great"},"rationale":"ok"}', catScale).ok, false);
  // Missing rationale rejected
  assert.equal(parsePiJudgeVerdict('{"grade":{"form":"category","category":"Pass"}}', catScale).ok, false);
  // Non-JSON prose rejected
  assert.equal(parsePiJudgeVerdict("I think this deserves a Pass!", catScale).ok, false);

  // Numeric range validation
  const numScale = { form: "numeric" as const, min: 0, max: 5 };
  assert.equal(parsePiJudgeVerdict('{"grade":{"form":"numeric","value":4.5},"rationale":"Solid"}', numScale).ok, true);
  assert.equal(parsePiJudgeVerdict('{"grade":{"form":"numeric","value":6},"rationale":"Too high"}', numScale).ok, false);

  // Indeterminate accepted cleanly
  const ind = parsePiJudgeVerdict('{"grade":{"form":"indeterminate","reason":"Reference truncated"}}', catScale);
  assert.equal(ind.ok, true);
  if (ind.ok) assert.equal(ind.value.grade.form, "indeterminate");
});

test("PiJudgeService runs text-no-tools via real child process, verifies flags, records metadata/usage, and blocks intervention", async () => {
  const binDir = mkdtempSync(join(tmpdir(), "grounds-fake-pi-"));
  const fakePi = join(binDir, "fake-pi.mjs");
  writeFileSync(fakePi, [
    "const args = process.argv.slice(2);",
    "const required = ['--print', '--mode', 'json', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--no-tools'];",
    "for (const flag of required) {",
    "  if (!args.includes(flag)) { console.error('missing flag ' + flag); process.exit(2); }",
    "}",
    "const prompt = args[args.length - 1] ?? '';",
    "const parsed = JSON.parse(prompt);",
    "if (!parsed.frozenAnswer.includes('gateway timeout')) { console.error('missing answer'); process.exit(3); }",
    "const verdict = JSON.stringify({ grade: { form: 'category', category: 'Pass' }, rationale: 'Matches gateway/upstream check', evidence: ['gateway timeout'] });",
    "console.log(JSON.stringify({ type: 'session', id: 'sess-text-1' }));",
    "console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'gpt-4o-mini', content: [{ type: 'text', text: verdict }], usage: { input: 320, output: 44, totalTokens: 364 } } }));",
  ].join("\n"), "utf8");
  chmodSync(fakePi, 0o755);

  const runner = new PiJudgeRunner({ piBinary: process.execPath, piPrefixArgs: [fakePi] });
  const env = await seedQaGrading({ isolation: "auto", executor: runner });
  try {
    const res = await env.piJudge.run({ gradingId: env.gradingId });
    assert.equal(res.ok, true, res.ok ? "" : res.error.message);
    if (!res.ok) throw new Error(res.error.message);

    assert.equal(res.value.status, "completed", `unexpected fault: ${res.value.fault ?? "none"}`);
    assert.equal(res.value.isolation, "text-no-tools");
    assert.deepEqual(res.value.grade, { form: "category", category: "Pass" });
    assert.equal(res.value.judgeMetadata.judgeProvider, "openai");
    assert.equal(res.value.judgeMetadata.judgeModel, "gpt-4o-mini");
    assert.equal(res.value.judgeMetadata.judgeIsolation, "text-no-tools");
    assert.equal(res.value.judgeMetadata.rationale, "Matches gateway/upstream check");
    assert.equal(res.value.judgeMetadata.metrics?.usageCoverage, "complete");
    assert.equal(res.value.judgeMetadata.metrics?.totalTokens, 364);
    assert.ok(res.value.judgeMetadata.rubricDigest.startsWith("sha256:"));
    assert.ok(res.value.judgeMetadata.traceDigest?.startsWith("sha256:"));

    // Verify evaluator execution permanently forbids human intervention
    const execs = await env.units.run("read", r => r.executions.listByOwner({ type: "grading_record", id: env.gradingId }));
    assert.equal(execs.length, 1);
    assert.equal(execs[0]!.role, "evaluator");
    const intervene = beginIntervention(execs[0]!, {
      id: "int-1",
      kind: "container-shell",
      actor: "cli",
      at: "2026-12-07T02:10:00.000Z",
    });
    assert.equal(intervene.ok, false);
    if (!intervene.ok) assert.equal(intervene.error.code, "forbidden");
  } finally {
    await env.cleanup();
    rmSync(binDir, { recursive: true, force: true });
  }
});

test("PiJudgeService records grader_fault on malformed JSON and on unexpected tool execution in text-no-tools", async () => {
  // Case 1: Malformed output -> grader_fault (never default Pass)
  const malformedExecutor: PiJudgePort = {
    async runTextNoTools() {
      return {
        isolation: "text-no-tools",
        exitCode: 0,
        providerFailed: false,
        finalMessage: "Looks good to me! Pass!",
        rawStdout: Buffer.from("{}", "utf8"),
        rawStderr: Buffer.alloc(0),
        normalizedEventsJsonl: Buffer.alloc(0),
        metrics: { wallDurationMs: 25, usageCoverage: "unavailable", reportedTurns: 0 },
        observedToolCalls: 0,
      };
    },
    async runContainerReadonly() { throw new Error("unexpected"); },
  };
  const env1 = await seedQaGrading({ isolation: "text-no-tools", executor: malformedExecutor });
  try {
    const res = await env1.piJudge.run({ gradingId: env1.gradingId });
    assert.equal(res.ok, true);
    if (!res.ok) throw new Error(res.error.message);
    assert.equal(res.value.status, "grader_fault");
    assert.equal(res.value.grade, undefined);
    assert.match(res.value.fault ?? "", /invalid judge verdict/i);
  } finally {
    await env1.cleanup();
  }

  // Case 2: Unexpected tool call during text-no-tools -> grader_fault
  const rogueToolExecutor: PiJudgePort = {
    async runTextNoTools() {
      return {
        isolation: "text-no-tools",
        exitCode: 0,
        providerFailed: false,
        finalMessage: JSON.stringify({ grade: { form: "category", category: "Pass" }, rationale: "ok" }),
        rawStdout: Buffer.from("{}", "utf8"),
        rawStderr: Buffer.alloc(0),
        normalizedEventsJsonl: Buffer.alloc(0),
        metrics: { wallDurationMs: 20, usageCoverage: "complete", reportedTurns: 1, totalTokens: 50 },
        observedToolCalls: 1,
      };
    },
    async runContainerReadonly() { throw new Error("unexpected"); },
  };
  const env2 = await seedQaGrading({ isolation: "text-no-tools", executor: rogueToolExecutor });
  try {
    const res = await env2.piJudge.run({ gradingId: env2.gradingId });
    assert.equal(res.ok, true);
    if (!res.ok) throw new Error(res.error.message);
    assert.equal(res.value.status, "grader_fault");
    assert.match(res.value.fault ?? "", /tool call/i);
  } finally {
    await env2.cleanup();
  }
});

test("container-readonly PiJudgeRunner enforces read-only mounts inside a real Microsandbox microVM", async t => {
  const probe = await probeMicrosandbox();
  if (!probe.available) {
    t.skip(`microsandbox unavailable: ${probe.reason}`);
    return;
  }

  const adapter = new MicrosandboxAdapter();
  // Run a node script inside the microVM that:
  // 1. Reads /grounds-delivery/answer.md and /grounds-grader/reference-answer.md
  // 2. Attempts to mutate /grounds-delivery/answer.md and asserts EROFS / EACCES failure
  // 3. Emits real Pi-format JSONL message_end with usage
  const guestScript = [
    "const fs = require('node:fs');",
    "const ans = fs.readFileSync('/grounds-delivery/answer.md', 'utf8');",
    "const ref = fs.readFileSync('/grounds-grader/reference-answer.md', 'utf8');",
    "let writeBlocked = false;",
    "try { fs.writeFileSync('/grounds-delivery/tamper.txt', 'x'); } catch (e) { writeBlocked = true; }",
    "if (!writeBlocked) { console.error('RO mount was writable!'); process.exit(9); }",
    "let refWriteBlocked = false;",
    "try { fs.writeFileSync('/grounds-grader/tamper.txt', 'x'); } catch (e) { refWriteBlocked = true; }",
    "if (!refWriteBlocked) { console.error('grader RO mount was writable!'); process.exit(10); }",
    "const ok = ans.includes('gateway timeout') && ref.includes('gateway timeout');",
    "const verdict = JSON.stringify({ grade: { form: 'category', category: ok ? 'Pass' : 'Fail' }, rationale: 'Verified RO mounts in microVM', evidence: ['answer.md', 'reference-answer.md'] });",
    "console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'microvm-judge-1', content: [{ type: 'text', text: verdict }], usage: { input: 512, output: 64, totalTokens: 576 } } }));",
  ].join(" ");

  const stagingDir = mkdtempSync(join(tmpdir(), "grounds-m2c-judge-"));
  const runner = new PiJudgeRunner({
    stagingDir,
    selectRuntime: async (_env: OciEnvironmentContent) => ({
      backend: "microsandbox",
      isolation: "microvm",
      runtime: adapter,
    }),
    containerPiCommand: () => ["node", "-e", guestScript],
  });

  const env = await seedQaGrading({ isolation: "container-readonly", executor: runner });
  try {
    const res = await env.piJudge.run({ gradingId: env.gradingId, timeoutMs: 30_000 });
    assert.equal(res.ok, true, res.ok ? "" : res.error.message);
    if (!res.ok) throw new Error(res.error.message);

    assert.equal(res.value.status, "completed", `unexpected fault: ${res.value.fault ?? "none"}`);
    assert.equal(res.value.isolation, "container-readonly");
    assert.deepEqual(res.value.grade, { form: "category", category: "Pass" });
    assert.equal(res.value.judgeMetadata.judgeIsolation, "container-readonly");
    assert.equal(res.value.judgeMetadata.containerIsolation, "microvm");
    assert.equal(res.value.judgeMetadata.runtimeBackend, "microsandbox");
    assert.equal(res.value.judgeMetadata.judgeModel, "microvm-judge-1");
    assert.equal(res.value.judgeMetadata.metrics?.totalTokens, 576);
  } finally {
    await env.cleanup();
    rmSync(stagingDir, { recursive: true, force: true });
  }
});
