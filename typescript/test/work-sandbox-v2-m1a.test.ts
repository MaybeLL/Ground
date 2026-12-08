import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acceptExecution,
  beginExecution,
  beginIntervention,
  claimRunner,
  endIntervention,
  executionAutonomy,
  executionViolations,
  markReady,
  parseEnvironmentContent,
  parseOciEnvironmentContent,
  prepareExecution,
  requestExecutionCancel,
  requestSandbox,
  runtimeLocationId,
  sandboxViolations,
  type AgentExecution,
  type RevisionRef,
  type Sandbox,
} from "../src/work/domain/index.js";
import { EnvironmentDefinitions } from "../src/work/application/environment-definitions.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { openLedger } from "./backends.js";
import { hash } from "./work-fixtures.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";
import { registerSandboxRuntimeV2ContractTests } from "./helpers/sandbox-runtime-v2-contract.js";

const T0 = "2026-12-06T12:00:00.000Z";
const T1 = "2026-12-06T12:01:00.000Z";
const T2 = "2026-12-06T12:02:00.000Z";
const D_A = `sha256:${"a".repeat(64)}`;
const D_B = `sha256:${"b".repeat(64)}`;

const agentRef: RevisionRef = { kind: "agent", definitionId: "agent-1", revisionId: "agent-rev-1", seq: 1, digest: D_A };

function runningExecution(role: "worker" | "evaluator"): AgentExecution {
  const owner = role === "worker" ? { type: "task_run" as const, id: "run-1" } : { type: "grading_record" as const, id: "grade-1" };
  const accepted = acceptExecution({
    id: `exec-${role}`,
    owner,
    role,
    agentRevision: agentRef,
    capabilities: { resume: false, verifiableStop: true, events: "partial" },
    at: T0,
  });
  assert.ok(accepted.ok);
  const prepared = prepareExecution(accepted.value.state, { sandboxId: "sb-1", at: T0 });
  assert.ok(prepared.ok);
  const claimed = claimRunner(prepared.value.state, { runnerId: "runner-1", at: T0 });
  assert.ok(claimed.ok);
  const started = beginExecution(claimed.value.state, { runnerId: "runner-1", at: T0 });
  assert.ok(started.ok);
  return started.value.state;
}

test("domain/environment: parses valid grounds.oci/v1 and rejects secret values or malformed fields", () => {
  const valid = parseOciEnvironmentContent({
    format: "grounds.oci/v1",
    image: "node:22-alpine",
    imageDigest: D_A,
    cpus: 2,
    memoryMib: 1024,
    workdir: "/workspace",
    network: { mode: "allowlist", allowHosts: ["API.OpenAI.com", "*.anthropic.com"] },
    secretSlots: [{
      name: "openai-key",
      envVar: "OPENAI_API_KEY",
      allowedHosts: ["API.OpenAI.com"],
      headerFields: ["Authorization"],
    }],
  });
  assert.ok(valid.ok);
  assert.deepEqual(valid.value.network, { mode: "allowlist", allowHosts: ["api.openai.com", "*.anthropic.com"] });
  assert.deepEqual(valid.value.secretSlots, [{
    name: "openai-key",
    envVar: "OPENAI_API_KEY",
    allowedHosts: ["api.openai.com"],
    headerFields: ["authorization"],
  }]);

  // Secret values must NEVER be accepted inside environment revisions
  const leaked = parseOciEnvironmentContent({
    format: "grounds.oci/v1",
    image: "node:22-alpine",
    network: { mode: "default" },
    secretSlots: [{ name: "openai-key", envVar: "OPENAI_API_KEY", allowedHosts: ["api.openai.com"], value: "sk-live-nope" }],
  });
  assert.equal(leaked.ok, false);
  assert.match(leaked.error.message, /never store secret values/i);

  // Duplicate envVar rejected
  const dupEnv = parseOciEnvironmentContent({
    format: "grounds.oci/v1",
    image: "node:22-alpine",
    network: { mode: "disabled" },
    secretSlots: [
      { name: "slot-1", envVar: "API_KEY", allowedHosts: ["a.example.com"] },
      { name: "slot-2", envVar: "API_KEY", allowedHosts: ["b.example.com"] },
    ],
  });
  assert.equal(dupEnv.ok, false);

  // Non-absolute workdir rejected
  const badWorkdir = parseOciEnvironmentContent({
    format: "grounds.oci/v1",
    image: "alpine:latest",
    workdir: "relative/path",
    network: { mode: "disabled" },
  });
  assert.equal(badWorkdir.ok, false);

  // Dispatches both OCI and devcontainer formats
  const devc = parseEnvironmentContent({
    format: "grounds.devcontainer/v1",
    config: '{"image":"alpine:latest"}',
    lockfile: null,
    lockfileDigest: null,
    imageDigest: D_B,
  });
  assert.ok(devc.ok);
  assert.equal(devc.value.format, "grounds.devcontainer/v1");
});

test("domain/sandbox: enforces consistent runtime backend and isolation metadata", () => {
  const req = requestSandbox({
    id: "sb-1",
    owner: { type: "task_run", id: "run-1" },
    retention: "release",
    location: { hostId: "mac-arm64", daemonId: "microsandbox-local", runtimeId: "microsandbox-local" },
    at: T0,
  });
  assert.ok(req.ok);
  assert.equal(runtimeLocationId(req.value.state.location!), "microsandbox-local");
  assert.equal(runtimeLocationId({ hostId: "h", daemonId: "docker-legacy" }), "docker-legacy");

  const readyMsb = markReady(req.value.state, {
    workspace: { ref: "ws-1", origin: "own" },
    runtime: { instanceId: "inst-1", environmentRevisionId: "env-rev-1", backend: "microsandbox", isolation: "microvm" },
    at: T1,
  });
  assert.ok(readyMsb.ok);
  assert.deepEqual(sandboxViolations(readyMsb.value.state), []);

  // Docker backend cannot claim microvm isolation
  const badDocker = markReady(req.value.state, {
    workspace: { ref: "ws-1", origin: "own" },
    runtime: { instanceId: "inst-1", environmentRevisionId: "env-rev-1", backend: "docker", isolation: "microvm" },
    at: T1,
  });
  assert.equal(badDocker.ok, false);
  assert.equal(badDocker.error.code, "invalid");

  // Tampered persisted sandbox fails sandboxViolations
  const tampered: Sandbox = {
    ...readyMsb.value.state,
    runtime: { instanceId: "inst-1", environmentRevisionId: "env-rev-1", backend: "docker", isolation: "microvm" },
  };
  assert.ok(sandboxViolations(tampered).some(v => v.includes("backend and isolation")));
});

test("domain/agent-execution: intervention audit trail, derived autonomy, and evaluator/experiment guardrails", () => {
  const worker = runningExecution("worker");
  assert.equal(executionAutonomy(worker), "autonomous");
  assert.deepEqual(executionViolations(worker), []);

  // Evaluation batches forbid intervention
  const expRefused = beginIntervention(worker, {
    id: "int-exp",
    kind: "container-shell",
    actor: "web-ui",
    at: T1,
    inExperiment: true,
  });
  assert.equal(expRefused.ok, false);
  assert.equal(expRefused.error.code, "forbidden");

  // Evaluators forbid intervention
  const evaluator = runningExecution("evaluator");
  const evalRefused = beginIntervention(evaluator, {
    id: "int-eval",
    kind: "container-shell",
    actor: "cli",
    at: T1,
  });
  assert.equal(evalRefused.ok, false);
  assert.equal(evalRefused.error.code, "forbidden");

  // Tampered evaluator with intervention fails executionViolations
  const tamperedEval: AgentExecution = {
    ...evaluator,
    interventions: [{ id: "int-bad", kind: "container-shell", actor: "cli", startedAt: T1 }],
  };
  assert.ok(executionViolations(tamperedEval).some(v => v.includes("evaluators cannot record human interventions")));

  // Dev worker records intervention -> derived autonomy flips to human-assisted
  const started = beginIntervention(worker, {
    id: "int-1",
    kind: "container-shell",
    actor: "web-ui",
    reason: "inspect missing dependency",
    at: T1,
  });
  assert.ok(started.ok);
  assert.equal(executionAutonomy(started.value.state), "human-assisted");
  assert.equal(started.value.events[0]?.type, "intervention-started");
  assert.deepEqual(executionViolations(started.value.state), []);

  // Ending before start is rejected
  const badEnd = endIntervention(started.value.state, { id: "int-1", at: T0 });
  assert.equal(badEnd.ok, false);
  assert.equal(badEnd.error.code, "invalid");

  // Valid end + idempotent replay
  const ended = endIntervention(started.value.state, { id: "int-1", at: T2 });
  assert.ok(ended.ok);
  assert.equal(ended.value.state.interventions?.[0]?.endedAt, T2);
  const replayedEnd = endIntervention(ended.value.state, { id: "int-1", at: T2 });
  assert.ok(replayedEnd.ok);
  assert.equal(replayedEnd.value.state.version, ended.value.state.version);

  // Cancelled worker forbids new intervention
  const cancelling = requestExecutionCancel(ended.value.state, { at: T2 });
  assert.ok(cancelling.ok);
  const afterCancel = beginIntervention(cancelling.value.state, { id: "int-2", kind: "stop-and-steer", actor: "cli", at: T2 });
  assert.equal(afterCancel.ok, false);
  assert.equal(afterCancel.error.code, "conflict");
});

test("application/environment-definitions: publishOci is idempotent, versioned, and coexists with devcontainer", async () => {
  const fixture = await openLedger("sqlite");
  try {
    let seq = 0;
    const defs = new EnvironmentDefinitions(
      {
        units: new SqlWorkUnitOfWork(fixture.store),
        hash,
        now: () => T0,
        newId: () => `id-${++seq}`,
      },
      () => {},
    );

    const pub1 = await defs.publishOci({
      requestId: "req-oci-1",
      name: "node22-microvm",
      image: "node:22-alpine",
      cpus: 2,
      memoryMib: 512,
      workdir: "/workspace",
      network: { mode: "allowlist", allowHosts: ["api.anthropic.com"] },
      secretSlots: [{ name: "anthropic", envVar: "ANTHROPIC_API_KEY", allowedHosts: ["api.anthropic.com"], headerFields: ["x-api-key"] }],
      expectedSeq: 0,
    });
    assert.ok(pub1.ok);
    assert.equal(pub1.value.seq, 1);

    // Idempotent replay with same requestId
    const replay = await defs.publishOci({
      requestId: "req-oci-1",
      name: "node22-microvm",
      image: "node:22-alpine",
      cpus: 2,
      memoryMib: 512,
      workdir: "/workspace",
      network: { mode: "allowlist", allowHosts: ["api.anthropic.com"] },
      secretSlots: [{ name: "anthropic", envVar: "ANTHROPIC_API_KEY", allowedHosts: ["api.anthropic.com"], headerFields: ["x-api-key"] }],
      expectedSeq: 0,
    });
    assert.ok(replay.ok);
    assert.equal(replay.value.revisionId, pub1.value.revisionId);

    // Publish revision 2
    const pub2 = await defs.publishOci({
      requestId: "req-oci-2",
      name: "node22-microvm",
      definitionId: pub1.value.environmentId,
      image: "node:22-alpine",
      imageDigest: D_A,
      network: { mode: "disabled" },
      expectedSeq: 1,
    });
    assert.ok(pub2.ok);
    assert.equal(pub2.value.seq, 2);

    const shown = await defs.show(pub1.value.environmentId, 2);
    assert.ok(shown.ok);
    assert.equal((shown.value.content as { format: string }).format, "grounds.oci/v1");

    // Existing devcontainer publication continues to work alongside OCI
    const devc = await defs.publish({
      requestId: "req-devc-1",
      name: "legacy-devcontainer",
      config: '{"image":"alpine:latest"}',
      imageDigest: D_B,
      expectedSeq: 0,
    });
    assert.ok(devc.ok);
    assert.equal(devc.value.seq, 1);
  } finally {
    await fixture.close();
  }
});

// Shared SandboxRuntimeV2 port contract tests run against both capability profiles
registerSandboxRuntimeV2ContractTests({
  name: "MemorySandboxRuntimeV2(microsandbox-profile)",
  async createRuntime() {
    return { runtime: new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } }) };
  },
  simulateCrash(runtime, owner) {
    (runtime as MemorySandboxRuntimeV2).simulateVmCrash(owner);
  },
});

registerSandboxRuntimeV2ContractTests({
  name: "MemorySandboxRuntimeV2(docker-profile)",
  async createRuntime() {
    return { runtime: new MemorySandboxRuntimeV2({ descriptor: { backend: "docker" } }) };
  },
  simulateCrash(runtime, owner) {
    (runtime as MemorySandboxRuntimeV2).simulateVmCrash(owner);
  },
});
