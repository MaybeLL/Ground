// Comprehensive tests for DeliveryProofService, renderDeliveryProofMarkdown,
// host-path/receipt redaction, WorkbenchQueries.readCheckOutput, and UI API routes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { newUUIDv7 } from "../src/identity.js";
import { GitTagArchive, SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { DeliveryProofService, renderDeliveryProofMarkdown } from "../src/work/application/delivery-proof.js";
import { composeWork } from "../src/work/composition.js";
import {
  acceptExecution,
  attachSandbox,
  beginIntervention,
  checksDigest,
  createDefinition,
  createGrading,
  criteriaDigest,
  markReady,
  materialsDigest,
  prepareExecution,
  publishRevision,
  refOf,
  registerExternalEvaluator,
  requestSandbox,
  submitGrade,
  type DeterministicCheckResult,
  type GateBinding,
  type TaskContent,
  type VerificationCommand,
} from "../src/work/domain/index.js";
import { startWorkbenchServer } from "../src/work/entry/ui/index.js";
import { openLedger } from "./backends.js";

const sha256Text = (text: string) => createHash("sha256").update(text).digest("hex");
const sha256Bytes = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();

function makeContext(units: SqlWorkUnitOfWork) {
  let seq = 0;
  return {
    units,
    hash: sha256Text,
    hashBytes: sha256Bytes,
    now: () => new Date(1_740_000_000_000 + ++seq * 1000).toISOString(),
    newId: () => `proof-test-id-${++seq}`,
  };
}

function rawHttp(opts: {
  port: number;
  method?: string;
  path: string;
  token: string;
}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: { Authorization: `Bearer ${opts.token}` },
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
    req.end();
  });
}

async function putBlob(units: SqlWorkUnitOfWork, content: string, opts?: { complete?: boolean; observedBytes?: number }) {
  const bytes = Buffer.from(content, "utf8");
  const digest = "sha256:" + sha256Bytes(bytes);
  const stored = await units.run("write", r =>
    r.blobs.put({
      digest,
      byteLength: bytes.byteLength,
      async *open() {
        yield bytes;
      },
    }),
  );
  return {
    digest: stored.digest,
    byteLength: stored.byteLength,
    chunkCount: stored.chunkCount,
    complete: opts?.complete ?? true,
    ...(opts?.observedBytes !== undefined ? { observedBytes: opts.observedBytes } : {}),
  };
}

async function publishTaskAndGrader(
  units: SqlWorkUnitOfWork,
  taskContent: TaskContent,
  extra?: Record<string, unknown>,
) {
  const at = "2026-01-01T00:00:00.000Z";
  return units.run("write", async r => {
    const tDefRes = createDefinition({ id: newUUIDv7(), kind: "task", name: "proof-task", at });
    assert.ok(tDefRes.ok);
    const tRevRes = publishRevision(
      tDefRes.value.state,
      { revisionId: newUUIDv7(), expectedSeq: 0, content: { ...taskContent, ...(extra ?? {}) } as any, at },
      sha256Text,
    );
    assert.ok(tRevRes.ok, tRevRes.ok ? "" : tRevRes.error.message);
    await r.definitions.create(tDefRes.value.state);
    await r.definitions.save(tRevRes.value.state, tDefRes.value.state.version);
    await r.definitions.addRevision(tRevRes.value.outcome);

    const gDefRes = createDefinition({ id: newUUIDv7(), kind: "grader", name: "proof-grader", at });
    assert.ok(gDefRes.ok);
    const gRevRes = publishRevision(
      gDefRes.value.state,
      { revisionId: newUUIDv7(), expectedSeq: 0, content: { strategy: "agent", scale: { form: "criteria" } }, at },
      sha256Text,
    );
    assert.ok(gRevRes.ok);
    await r.definitions.create(gDefRes.value.state);
    await r.definitions.save(gRevRes.value.state, gDefRes.value.state.version);
    await r.definitions.addRevision(gRevRes.value.outcome);

    return {
      taskDef: tRevRes.value.state,
      taskRev: tRevRes.value.outcome,
      graderRev: gRevRes.value.outcome,
    };
  });
}

async function recordCompletedGate(opts: {
  units: SqlWorkUnitOfWork;
  runId: string;
  taskRev: ReturnType<typeof refOf>;
  taskContent: TaskContent;
  manifestDigest: string;
  frozenAt: string;
  graderRev: ReturnType<typeof refOf>;
  requestSeq: number;
  finalVerdict: "satisfied" | "unsatisfied";
  rationale: string;
  evidence: readonly string[];
  checks?: readonly DeterministicCheckResult[];
}) {
  const cDigest = criteriaDigest(opts.taskContent, sha256Text);
  assert.ok(cDigest.ok);
  const kDigest = checksDigest(opts.taskContent, sha256Text);
  assert.ok(kDigest.ok);
  const mDigest = materialsDigest([], sha256Text);
  assert.ok(mDigest.ok);

  const binding: GateBinding = {
    taskRevision: opts.taskRev,
    criteriaDigest: cDigest.value,
    manifestDigest: opts.manifestDigest,
    graderRevision: opts.graderRev,
    materialsDigest: mDigest.value,
    expectedCriteria: opts.taskContent.criteria.map(c => c.id),
    ...(kDigest.value && opts.taskContent.verificationCommands?.length
      ? {
          checksDigest: kDigest.value,
          expectedChecks: opts.taskContent.verificationCommands.map(c => c.id),
        }
      : {}),
  };

  const at = new Date(Date.parse(opts.frozenAt) + opts.requestSeq * 1000).toISOString();
  const created = createGrading({
    id: newUUIDv7(),
    purpose: "gate",
    origin: { type: "gate", taskRunId: opts.runId },
    requestSeq: opts.requestSeq,
    targets: [{ type: "artifact", id: "target-1", digest: opts.manifestDigest }],
    graderRevision: opts.graderRev,
    grader: { strategy: "agent", scale: { form: "criteria" } },
    materials: [],
    binding,
    at,
  });
  assert.ok(created.ok, created.ok ? "" : created.error.message);

  const sessionId = newUUIDv7();
  const reg = registerExternalEvaluator(created.value.state, {
    sessionId,
    agentId: "pi-judge",
    sessionIssuedAt: at,
    targetsFrozenAt: opts.frozenAt,
    at,
  });
  assert.ok(reg.ok, reg.ok ? "" : reg.error.message);

  const submitted = submitGrade(reg.value.state, {
    sessionId,
    grade: {
      form: "criteria",
      items: opts.taskContent.criteria.map(c => ({
        criterionId: c.id,
        independent: opts.finalVerdict,
        reconciliation: opts.finalVerdict === "satisfied" ? "corroborated" : "contradicted",
        final: opts.finalVerdict,
        rationale: opts.rationale,
        evidence: opts.evidence,
      })),
    },
    judgeMetadata: {
      judgeProvider: "anthropic",
      judgeModel: "claude-sonnet-4",
      rubricDigest: "sha256:" + "a".repeat(64),
      judgeIsolation: "container-readonly",
      containerIsolation: "microvm",
      runtimeBackend: "microsandbox",
      traceIncluded: "events",
      metrics: {
        reportedTurns: 1,
        wallDurationMs: 1250,
        inputTokens: 400,
        outputTokens: 120,
        totalTokens: 520,
        usageCoverage: "complete",
      },
    },
    ...(opts.checks ? { checks: opts.checks } : {}),
    at,
  });
  assert.ok(submitted.ok, submitted.ok ? "" : submitted.error.message);

  await opts.units.run("write", async r => {
    await r.gradings.create(created.value.state);
    await r.gradings.save(reg.value.state, created.value.state.version);
    await r.gradings.save(submitted.value.state, reg.value.state.version);
  });
  return submitted.value.state;
}

test("DeliveryProofService builds clean working proof with verified artifacts, deterministic checks, and zero raw log dumps", async () => {
  const fixture = await openLedger("sqlite");
  try {
    const app = composeWork(fixture.store);
    const units = new SqlWorkUnitOfWork(fixture.store);
    const ctx = makeContext(units);
    const proofSvc = new DeliveryProofService({ ctx, repairs: app.repairs });

    const verificationCommands: VerificationCommand[] = [
      { id: "unit-tests", argv: ["node", "--test", "test/sample.test.ts"], workdir: "typescript", timeoutMs: 30_000 },
    ];
    const taskContent: TaskContent = {
      kind: "working",
      schemaVersion: 1,
      summary: "Generate clean architecture summary",
      criteria: [{ id: "c1", statement: "Explains the domain/application boundary" }],
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      materialRepositories: [
        { name: "local-mat", repository: "file:///Users/secret/private-repo", commit: "a".repeat(40) },
        { name: "public-mat", repository: "https://user:token@github.com/org/repo.git", commit: "b".repeat(40) },
      ],
      verificationCommands,
    };

    const { taskDef, taskRev, graderRev } = await publishTaskAndGrader(units, taskContent);

    const started = await app.exec.startWork({
      requestId: "req-w-start",
      taskDefinitionId: taskDef.id,
      taskRevisionId: taskRev.id,
      workerMode: "none",
    });
    assert.ok(started.ok);

    const body = Buffer.from("# Summary\nDomain imports only domain.\n", "utf8");
    const savedArt = await app.artifacts.save(
      { requestId: "req-w-art", runId: started.value.runId, slot: "answer" },
      [{ path: "answer.md", source: { digest: "sha256:" + sha256Bytes(body), byteLength: body.byteLength, async *open() { yield body; } } }],
    );
    assert.ok(savedArt.ok);

    const submitted = await app.exec.submit({
      requestId: "req-w-sub",
      runId: started.value.runId,
      items: [{ type: "artifact", id: savedArt.value.id, receipt: savedArt.value.receipt }],
    });
    assert.ok(submitted.ok);

    const run = await units.run("read", r => r.taskRuns.get(started.value.runId));
    assert.ok(run?.manifest);

    // Attach container sandbox with sensitive hostId & workspace.ref to verify strict redaction.
    const sbReq = requestSandbox({
      id: "sb-working-1",
      owner: { type: "task_run", id: run.id },
      retention: "release",
      location: { hostId: "macbook-secret-host-99", daemonId: "daemon-secret-42" },
      at: run.createdAt,
    });
    assert.ok(sbReq.ok);
    const sbReady = markReady(sbReq.value.state, {
      workspace: { ref: "/Users/alice/private-worktree/run-1", origin: "own" },
      runtime: { instanceId: "inst-1", environmentRevisionId: "env-rev-1", backend: "microsandbox", isolation: "microvm" },
      at: run.createdAt,
    });
    assert.ok(sbReady.ok);
    await units.run("write", async r => {
      await r.sandboxes.create(sbReq.value.state);
      await r.sandboxes.save(sbReady.value.state, sbReq.value.state.version);
      const current = await r.taskRuns.get(run.id);
      assert.ok(current);
      await r.taskRuns.save({ ...current, sandboxId: sbReady.value.state.id, version: current.version + 1 }, current.version);
    });

    const secretStdout = "SECRET_RAW_STDOUT_TOKEN_SHOULD_NOT_BE_IN_PROOF_MARKDOWN\npassed 12/12 tests\n";
    const stdoutRef = await putBlob(units, secretStdout);
    const stderrRef = await putBlob(units, "");

    const checkResult: DeterministicCheckResult = {
      id: "unit-tests",
      argv: ["node", "--test", "test/sample.test.ts"],
      workdir: "typescript",
      status: "passed",
      exitCode: 0,
      durationMs: 412,
      stdout: stdoutRef,
      stderr: stderrRef,
      runtimeBackend: "microsandbox",
      containerIsolation: "microvm",
    };

    const grading = await recordCompletedGate({
      units,
      runId: run.id,
      taskRev: refOf(taskRev),
      taskContent,
      manifestDigest: run.manifest.digest,
      frozenAt: run.manifest.frozenAt,
      graderRev: refOf(graderRev),
      requestSeq: 1,
      finalVerdict: "satisfied",
      rationale: "Verified boundary explanation against /Users/alice/leak/path.ts and file:///tmp/leak.git",
      evidence: ["answer.md line 2"],
      checks: [checkResult],
    });

    const built = await proofSvc.build({ runId: run.id });
    assert.ok(built.ok, built.ok ? "" : built.error.message);
    const proof = built.value;

    assert.equal(proof.format, "grounds.delivery-proof/v1");
    assert.equal(proof.task.kind, "working");
    assert.equal(proof.task.verificationCommands?.length, 1);
    assert.equal(proof.task.materialRepositories?.[0]?.repository, "(local repository)");
    assert.equal(proof.task.materialRepositories?.[1]?.repository, "https://github.com/org/repo.git");
    assert.equal(proof.run.status, "delivered");
    assert.equal(proof.execution.autonomy, "autonomous");
    assert.equal(proof.execution.isolation, "microvm");
    assert.equal(proof.delivery.artifacts.length, 1);
    assert.equal(proof.delivery.artifacts[0]!.verified, true);
    assert.equal(proof.delivery.artifacts[0]!.slot, "answer");
    assert.equal(proof.delivery.artifacts[0]!.files[0]!.path, "answer.md");
    assert.equal(proof.acceptance.conclusion, "accepted");
    assert.equal(proof.acceptance.disputed, false);
    assert.equal(proof.acceptance.adoptedGradingId, grading.id);
    assert.equal(proof.acceptance.checks?.length, 1);
    assert.equal(proof.acceptance.checks![0]!.stdoutDigest, stdoutRef.digest);
    assert.deepEqual(proof.warnings, []);

    const md = renderDeliveryProofMarkdown(proof);
    assert.match(md, /## Grounds Delivery Proof — Generate clean architecture summary/);
    assert.match(md, /\*\*Conclusion:\*\* `accepted`/);
    assert.match(md, /### Deterministic Verification Checks/);
    assert.match(md, /unit-tests/);
    assert.match(md, /### Independent Acceptance Criteria/);
    assert.match(md, /claude-sonnet-4/);
    assert.doesNotMatch(md, /> \[!WARNING\]/);

    // Strict redaction assertions across BOTH JSON and Markdown!
    const serialized = JSON.stringify(proof) + "\n" + md;
    for (const forbidden of [
      "macbook-secret-host-99",
      "daemon-secret-42",
      "/Users/alice",
      "/Users/secret",
      "file://",
      "/tmp/leak.git",
      savedArt.value.receipt,
      "SECRET_RAW_STDOUT_TOKEN",
    ]) {
      assert.ok(!serialized.includes(forbidden), `proof leaked forbidden string: ${forbidden}`);
    }
  } finally {
    await fixture.close();
  }
});

test("DeliveryProofService on coding run tracks intact, ref-changed, unknown (null & omitted repo), disputed, human-assisted, and host warnings with strict redaction", async () => {
  const fixture = await openLedger("sqlite");
  const root = mkdtempSync(join(tmpdir(), "grounds-proof-coding-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  try {
    execFileSync("git", ["init", "-q", "--bare", remote]);
    execFileSync("git", ["init", "-q", "-b", "main", work]);
    writeFileSync(join(work, "app.ts"), "export const v = 1;\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "baseline");
    const baseline = git(work, "rev-parse", "HEAD");
    git(work, "push", "-q", remote, "main");

    writeFileSync(join(work, "app.ts"), "export const v = 2;\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "feature");
    const deliveredCommit = git(work, "rev-parse", "HEAD");

    const app = composeWork(fixture.store);
    const units = new SqlWorkUnitOfWork(fixture.store);
    const ctx = makeContext(units);
    const proofSvc = new DeliveryProofService({ ctx, repairs: app.repairs });

    const taskContent: TaskContent = {
      kind: "coding",
      schemaVersion: 1,
      summary: "Implement feature v2",
      criteria: [{ id: "c1", statement: "Updates app.ts cleanly" }],
    };
    const { taskDef, taskRev, graderRev } = await publishTaskAndGrader(units, taskContent, {
      repository: { remote, baseline },
    });

    const started = await app.exec.startWork({
      requestId: "req-c-start",
      taskDefinitionId: taskDef.id,
      taskRevisionId: taskRev.id,
      workerMode: "none",
    });
    assert.ok(started.ok);

    const delivered = await app.delivery.deliver({
      requestId: "req-c-deliver",
      runId: started.value.runId,
      repositoryPath: work,
      commit: deliveredCommit,
      remote,
      protection: { level: "unprotected", evidence: "local test bare repo" },
    });
    assert.ok(delivered.ok, delivered.ok ? "" : delivered.error.message);

    const run = await units.run("read", r => r.taskRuns.get(started.value.runId));
    assert.ok(run?.manifest);

    // Attach host-isolated sandbox + human-assisted execution intervention.
    const sbReq = requestSandbox({
      id: "sb-coding-host",
      owner: { type: "task_run", id: run.id },
      retention: "release",
      location: { hostId: "secret-dev-laptop", daemonId: "host-daemon-1" },
      at: run.createdAt,
    });
    assert.ok(sbReq.ok);
    const sbReady = markReady(sbReq.value.state, {
      workspace: { ref: work, origin: "own" },
      runtime: { instanceId: "host-inst-1", environmentRevisionId: "env-host-1", backend: "host", isolation: "host" },
      at: run.createdAt,
    });
    assert.ok(sbReady.ok);

    const agentDef = createDefinition({ id: newUUIDv7(), kind: "agent", name: "test-agent", at: run.createdAt });
    assert.ok(agentDef.ok);
    const agentRev = publishRevision(
      agentDef.value.state,
      { revisionId: newUUIDv7(), expectedSeq: 0, content: { provider: "pi" }, at: run.createdAt },
      sha256Text,
    );
    assert.ok(agentRev.ok);

    const execAcc = acceptExecution({
      id: newUUIDv7(),
      owner: { type: "task_run", id: run.id },
      role: "worker",
      agentRevision: refOf(agentRev.value.outcome),
      capabilities: { resume: false, verifiableStop: true, events: "full" },
      at: run.createdAt,
    });
    assert.ok(execAcc.ok);
    const execPrep = prepareExecution(execAcc.value.state, { sandboxId: sbReady.value.state.id, at: run.createdAt });
    assert.ok(execPrep.ok);
    const execIntervened = beginIntervention(execPrep.value.state, {
      id: newUUIDv7(),
      kind: "stop-and-steer",
      actor: "alice",
      reason: `Inspect ${work} and fix edge case`,
      at: run.createdAt,
    });
    assert.ok(execIntervened.ok);

    await units.run("write", async r => {
      await r.sandboxes.create(sbReq.value.state);
      await r.sandboxes.save(sbReady.value.state, sbReq.value.state.version);
      await r.executions.create(execAcc.value.state);
      await r.executions.save(execPrep.value.state, execAcc.value.state.version);
      await r.executions.save(execIntervened.value.state, execPrep.value.state.version);
      const current = await r.taskRuns.get(run.id);
      assert.ok(current);
      await r.taskRuns.save({ ...current, sandboxId: sbReady.value.state.id, version: current.version + 1 }, current.version);
    });

    // Record 2 complete gates with opposite conclusions -> disputed: true!
    await recordCompletedGate({
      units,
      runId: run.id,
      taskRev: refOf(taskRev),
      taskContent,
      manifestDigest: run.manifest.digest,
      frozenAt: run.manifest.frozenAt,
      graderRev: refOf(graderRev),
      requestSeq: 1,
      finalVerdict: "unsatisfied",
      rationale: "Initial review found an issue",
      evidence: ["app.ts"],
    });
    await recordCompletedGate({
      units,
      runId: run.id,
      taskRev: refOf(taskRev),
      taskContent,
      manifestDigest: run.manifest.digest,
      frozenAt: run.manifest.frozenAt,
      graderRev: refOf(graderRev),
      requestSeq: 2,
      finalVerdict: "satisfied",
      rationale: "Confirmed app.ts meets criteria",
      evidence: ["app.ts"],
    });

    // Case 1: Live intact check with repositoryPath supplied
    const intactRes = await proofSvc.build({ runId: run.id, repositoryPath: work });
    assert.ok(intactRes.ok);
    const intactProof = intactRes.value;
    assert.equal(intactProof.delivery.candidates.length, 1);
    assert.equal(intactProof.delivery.candidates[0]!.status, "intact");
    assert.equal(intactProof.delivery.candidates[0]!.recordedCommit, deliveredCommit);
    assert.equal(intactProof.delivery.candidates[0]!.protection.level, "unprotected");
    assert.equal(intactProof.acceptance.conclusion, "accepted");
    assert.equal(intactProof.acceptance.disputed, true);
    assert.equal(intactProof.execution.autonomy, "human-assisted");
    assert.equal(intactProof.execution.interventionCount, 1);
    assert.equal(intactProof.execution.isolation, "host");
    assert.ok(intactProof.warnings.some(w => /disputed/i.test(w)));
    assert.ok(intactProof.warnings.some(w => /isolation: host/i.test(w)));
    assert.ok(intactProof.warnings.some(w => /human-assisted/i.test(w)));

    const intactMd = renderDeliveryProofMarkdown(intactProof);
    assert.match(intactMd, /> \[!WARNING\]/);
    assert.match(intactMd, /\*\*Disputed:\*\* `yes`/);

    // Strict redaction check on coding proof & Markdown!
    const allOutput = JSON.stringify(intactProof) + "\n" + intactMd;
    for (const forbidden of [
      root,
      work,
      remote,
      "secret-dev-laptop",
      "host-daemon-1",
      "git-delivery:v1:",
      "file://",
      "/var/folders",
      "/tmp/",
      "/Users/",
    ]) {
      assert.ok(!allOutput.includes(forbidden), `coding proof leaked forbidden token: ${forbidden}`);
    }

    // Case 2: Omitting repositoryPath reports status: "unknown" honestly (never "unavailable")
    const omittedRes = await proofSvc.build({ runId: run.id });
    assert.ok(omittedRes.ok);
    assert.equal(omittedRes.value.delivery.candidates[0]!.status, "unknown");
    assert.equal(omittedRes.value.delivery.archiveIntegrity?.status, "unknown");
    assert.ok(omittedRes.value.warnings.some(w => /unknown/i.test(w)));

    // Case 3: Move the tag on bare remote -> status: "ref-changed"
    writeFileSync(join(work, "app.ts"), "export const v = 3;\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "tamper");
    const tamperedCommit = git(work, "rev-parse", "HEAD");
    const deliveryRef = `refs/tags/grounds/deliveries/${delivered.value.delivery.id}`;
    git(work, "push", "--force", "-q", remote, `${tamperedCommit}:${deliveryRef}`);

    const changedRes = await proofSvc.build({ runId: run.id, repositoryPath: work });
    assert.ok(changedRes.ok);
    assert.equal(changedRes.value.delivery.candidates[0]!.status, "ref-changed");
    assert.equal(changedRes.value.delivery.candidates[0]!.tag, "moved");
    assert.equal(changedRes.value.delivery.candidates[0]!.remoteCommit, tamperedCommit);
    assert.ok(changedRes.value.warnings.some(w => /ref-changed/i.test(w)));

    // Case 4: Remove remote -> GitTagArchive.inspect returns status: null -> mapped honestly to "unknown"!
    rmSync(remote, { recursive: true, force: true });
    const unreachableRes = await proofSvc.build({ runId: run.id, repositoryPath: work });
    assert.ok(unreachableRes.ok);
    assert.equal(unreachableRes.value.delivery.candidates[0]!.status, "unknown");
    assert.equal(unreachableRes.value.delivery.archiveIntegrity?.status, "unknown");
    assert.ok(unreachableRes.value.warnings.some(w => /unknown/i.test(w)));
  } finally {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorkbenchQueries.readCheckOutput, inspectRunDetail, and UI HTTP endpoints (/proof & /checks/:checkId/output)", async () => {
  const fixture = await openLedger("sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grounds-proof-ui-"));
  try {
    const baseApp = composeWork(fixture.store);
    const units = new SqlWorkUnitOfWork(fixture.store);
    const ctx = makeContext(units);
    const proofSvc = new DeliveryProofService({ ctx, repairs: baseApp.repairs });

    const verificationCommands: VerificationCommand[] = [
      { id: "lint", argv: ["npm", "run", "lint"], workdir: "typescript" },
    ];
    const taskContent: TaskContent = {
      kind: "working",
      schemaVersion: 1,
      summary: "UI checks and proof test",
      criteria: [{ id: "c1", statement: "Lint passes cleanly" }],
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      verificationCommands,
    };
    const { taskDef, taskRev, graderRev } = await publishTaskAndGrader(units, taskContent);

    const started = await baseApp.exec.startWork({
      requestId: "req-ui-start",
      taskDefinitionId: taskDef.id,
      taskRevisionId: taskRev.id,
      workerMode: "none",
    });
    assert.ok(started.ok);

    const ans = Buffer.from("Linted successfully.\n", "utf8");
    const saved = await baseApp.artifacts.save(
      { requestId: "req-ui-art", runId: started.value.runId, slot: "answer" },
      [{ path: "answer.md", source: { digest: "sha256:" + sha256Bytes(ans), byteLength: ans.byteLength, async *open() { yield ans; } } }],
    );
    assert.ok(saved.ok);

    const sub = await baseApp.exec.submit({
      requestId: "req-ui-sub",
      runId: started.value.runId,
      items: [{ type: "artifact", id: saved.value.id, receipt: saved.value.receipt }],
    });
    assert.ok(sub.ok);

    const run = await units.run("read", r => r.taskRuns.get(started.value.runId));
    assert.ok(run?.manifest);

    const longStdout = "0123456789".repeat(30); // 300 bytes
    const stdoutRef = await putBlob(units, longStdout);
    const stderrRef = await putBlob(units, "partial stderr", { complete: false, observedBytes: 9999 });

    const grading = await recordCompletedGate({
      units,
      runId: run.id,
      taskRev: refOf(taskRev),
      taskContent,
      manifestDigest: run.manifest.digest,
      frozenAt: run.manifest.frozenAt,
      graderRev: refOf(graderRev),
      requestSeq: 1,
      finalVerdict: "satisfied",
      rationale: "All checks green",
      evidence: ["lint exit 0"],
      checks: [
        {
          id: "lint",
          argv: ["npm", "run", "lint"],
          workdir: "typescript",
          status: "passed",
          exitCode: 0,
          durationMs: 250,
          stdout: stdoutRef,
          stderr: stderrRef,
        },
      ],
    });

    // 1. WorkbenchQueries.inspectRunDetail exposes verificationCommands & computes acceptance with checksDigest
    const detailRes = await baseApp.workbench.inspectRunDetail(run.id);
    assert.ok(detailRes.ok);
    assert.equal(detailRes.value.acceptance.conclusion, "accepted");
    assert.deepEqual(detailRes.value.task.verificationCommands, verificationCommands);

    // 2. WorkbenchQueries.readCheckOutput bounded preview (full + truncated + incomplete)
    const fullOut = await baseApp.workbench.readCheckOutput({
      gradingId: grading.id,
      checkId: "lint",
      stream: "stdout",
    });
    assert.ok(fullOut.ok);
    assert.equal(fullOut.value.truncated, false);
    assert.equal(fullOut.value.text, longStdout);
    assert.equal(fullOut.value.byteLength, 300);

    const truncOut = await baseApp.workbench.readCheckOutput({
      gradingId: grading.id,
      checkId: "lint",
      stream: "stdout",
      maxBytes: 50,
    });
    assert.ok(truncOut.ok);
    assert.equal(truncOut.value.truncated, true);
    assert.equal(truncOut.value.text, longStdout.slice(0, 50));
    assert.equal(truncOut.value.byteLength, 300);

    const partialErr = await baseApp.workbench.readCheckOutput({
      gradingId: grading.id,
      checkId: "lint",
      stream: "stderr",
    });
    assert.ok(partialErr.ok);
    assert.equal(partialErr.value.complete, false);
    assert.equal(partialErr.value.truncated, true);
    assert.equal(partialErr.value.observedBytes, 9999);

    const missingCheck = await baseApp.workbench.readCheckOutput({
      gradingId: grading.id,
      checkId: "does-not-exist",
      stream: "stdout",
    });
    assert.equal(missingCheck.ok, false);
    if (!missingCheck.ok) assert.equal(missingCheck.error.code, "not-found");

    // 3. HTTP routes: 503 when proof is not configured
    const srvNoProof = await startWorkbenchServer({
      app: { ...baseApp, proof: undefined },
      store: fixture.store,
      cwd: dir,
      port: 0,
    });
    try {
      const noProofRes = await rawHttp({
        port: srvNoProof.port,
        path: `/api/runs/${run.id}/proof`,
        token: srvNoProof.token,
      });
      assert.equal(noProofRes.status, 503);
      assert.equal(noProofRes.json.error.code, "unavailable");
    } finally {
      await srvNoProof.close();
    }

    // 4. HTTP routes with proof service configured
    const srv = await startWorkbenchServer({
      app: { ...baseApp, proof: proofSvc },
      store: fixture.store,
      cwd: dir,
      port: 0,
    });
    try {
      const proofJson = await rawHttp({
        port: srv.port,
        path: `/api/runs/${run.id}/proof`,
        token: srv.token,
      });
      assert.equal(proofJson.status, 200);
      assert.equal(proofJson.json.ok, true);
      assert.equal(proofJson.json.data.proof.format, "grounds.delivery-proof/v1");
      assert.equal(proofJson.json.data.proof.acceptance.conclusion, "accepted");
      assert.match(proofJson.json.data.markdown, /## Grounds Delivery Proof/);

      const proofMd = await rawHttp({
        port: srv.port,
        path: `/api/runs/${run.id}/proof?format=md`,
        token: srv.token,
      });
      assert.equal(proofMd.status, 200);
      assert.equal(proofMd.json.data.format, "md");
      assert.equal(typeof proofMd.json.data.markdown, "string");

      const badFmt = await rawHttp({
        port: srv.port,
        path: `/api/runs/${run.id}/proof?format=xml`,
        token: srv.token,
      });
      assert.equal(badFmt.status, 400);

      const checkOutHttp = await rawHttp({
        port: srv.port,
        path: `/api/gradings/${grading.id}/checks/lint/output?stream=stdout&maxBytes=25`,
        token: srv.token,
      });
      assert.equal(checkOutHttp.status, 200);
      assert.equal(checkOutHttp.json.ok, true);
      assert.equal(checkOutHttp.json.data.truncated, true);
      assert.equal(checkOutHttp.json.data.text, longStdout.slice(0, 25));

      const badStream = await rawHttp({
        port: srv.port,
        path: `/api/gradings/${grading.id}/checks/lint/output?stream=stdin`,
        token: srv.token,
      });
      assert.equal(badStream.status, 400);
    } finally {
      await srv.close();
    }
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DeliveryProofService discloses failed deterministic checks and failed artifact integrity verification", async () => {
  const fixture = await openLedger("sqlite");
  try {
    const app = composeWork(fixture.store);
    const units = new SqlWorkUnitOfWork(fixture.store);
    const ctx = makeContext(units);
    const proofSvc = new DeliveryProofService({ ctx, repairs: app.repairs });

    const verificationCommands: VerificationCommand[] = [
      { id: "typecheck", argv: ["npx", "tsc", "--noEmit"] },
    ];
    const taskContent: TaskContent = {
      kind: "working",
      schemaVersion: 1,
      summary: "Check failure and tampered artifact disclosure",
      criteria: [{ id: "c1", statement: "Types compile cleanly" }],
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      verificationCommands,
    };
    const { taskDef, taskRev, graderRev } = await publishTaskAndGrader(units, taskContent);

    const started = await app.exec.startWork({
      requestId: "req-fail-start",
      taskDefinitionId: taskDef.id,
      taskRevisionId: taskRev.id,
      workerMode: "none",
    });
    assert.ok(started.ok);

    const ans = Buffer.from("Looks good to me.\n", "utf8");
    const saved = await app.artifacts.save(
      { requestId: "req-fail-art", runId: started.value.runId, slot: "answer" },
      [{ path: "answer.md", source: { digest: "sha256:" + sha256Bytes(ans), byteLength: ans.byteLength, async *open() { yield ans; } } }],
    );
    assert.ok(saved.ok);

    const sub = await app.exec.submit({
      requestId: "req-fail-sub",
      runId: started.value.runId,
      items: [{ type: "artifact", id: saved.value.id, receipt: saved.value.receipt }],
    });
    assert.ok(sub.ok);

    const run = await units.run("read", r => r.taskRuns.get(started.value.runId));
    assert.ok(run?.manifest);

    // Even if judge says satisfied, a failed deterministic check forces rejection and produces a warning!
    const errRef = await putBlob(units, "TS2322: Type mismatch\n");
    await recordCompletedGate({
      units,
      runId: run.id,
      taskRev: refOf(taskRev),
      taskContent,
      manifestDigest: run.manifest.digest,
      frozenAt: run.manifest.frozenAt,
      graderRev: refOf(graderRev),
      requestSeq: 1,
      finalVerdict: "satisfied",
      rationale: "Prose looked fine",
      evidence: ["answer.md"],
      checks: [
        {
          id: "typecheck",
          argv: ["npx", "tsc", "--noEmit"],
          status: "failed",
          exitCode: 2,
          durationMs: 910,
          stderr: errRef,
        },
      ],
    });

    // Tamper the stored artifact blob chunk directly in SQL to verify verifiedArtifact catches it
    await fixture.store.transaction(true, async client => {
      await client.run("UPDATE work_evidence_chunks SET bytes = ? WHERE digest = ?", [
        Buffer.from("CORRUPTED_BYTES", "utf8"),
        saved.value.files[0]!.content.digest,
      ]);
    });

    const built = await proofSvc.build({ runId: run.id });
    assert.ok(built.ok);
    assert.equal(built.value.acceptance.conclusion, "rejected");
    assert.equal(built.value.delivery.artifacts[0]!.verified, false);
    assert.ok(built.value.warnings.some(w => /not accepted/i.test(w)));
    assert.ok(built.value.warnings.some(w => /failed integrity verification/i.test(w)));
    assert.ok(built.value.warnings.some(w => /typecheck.*failed.*exitCode=2/i.test(w)));

    const md = renderDeliveryProofMarkdown(built.value);
    assert.match(md, /> \[!WARNING\]/);
    assert.match(md, /FAILED/);
    assert.ok(!md.includes("TS2322: Type mismatch"), "raw stderr must never be dumped into Markdown proof");
  } finally {
    await fixture.close();
  }
});
