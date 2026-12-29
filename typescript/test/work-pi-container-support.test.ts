// Focused regression tests for container `pi` bundle + sanitized proxy secret wiring (ADR 0005, ADR 0007).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareContainerPiSetup, sanitizeHostPiConfig } from "../src/work/adapters/providers/pi-container-support.js";
import { commandLineProviders } from "../src/work/adapters/providers/command-line.js";
import { SqlWorkUnitOfWork } from "../src/work/adapters/index.js";
import { composeWork } from "../src/work/composition.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { SandboxV2TaskRunner } from "../src/work/driver/sandbox-v2-task-runner.js";
import { SandboxRuntimeError, type SandboxLaunchSpec } from "../src/work/ports/index.js";
import { openLedger } from "./backends.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

test("sanitizeHostPiConfig rewrites loopback, strips plaintext secrets into Microsandbox proxy slots, and respects networkMode", () => {
  const dir = mkdtempSync(join(tmpdir(), "grounds-pi-san-"));
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      defaultProvider: "local-proxy",
      defaultModel: "demo-model",
      defaultThinkingLevel: "low",
      packages: ["host-mac-only-plugin"],
      theme: "dark",
    }));
    writeFileSync(join(dir, "models.json"), JSON.stringify({
      providers: {
        "local-proxy": {
          baseUrl: "http://127.0.0.1:8317/v1",
          api: "openai-completions",
          apiKey: "sk-local-literal-secret-12345",
          models: [{ id: "demo-model" }],
        },
        "remote-https": {
          baseUrl: "https://api.example.com/v1",
          api: "openai-completions",
          apiKey: "CUSTOM_REMOTE_KEY",
          models: [{ id: "remote-1" }],
        },
        "shell-cmd": {
          baseUrl: "https://cmd.example.com/v1",
          api: "openai-completions",
          apiKey: "!cat /etc/passwd",
          models: [],
        },
      },
    }));

    const msb = sanitizeHostPiConfig({
      hostAgentDir: dir,
      backend: "microsandbox",
      networkMode: "default",
      hostEnv: { CUSTOM_REMOTE_KEY: "sk-remote-999", OPENAI_API_KEY: "sk-openai-std" },
    });

    // Settings stripped to safe model selection fields only
    assert.deepEqual(msb.settingsJson, {
      defaultProvider: "local-proxy",
      defaultModel: "demo-model",
      defaultThinkingLevel: "low",
    });
    assert.equal(msb.allowHostLoopback, true);

    // Serialized models.json MUST NOT contain any real secret literal
    const serialized = JSON.stringify(msb.modelsJson);
    assert.ok(!serialized.includes("sk-local-literal-secret-12345"));
    assert.ok(!serialized.includes("sk-remote-999"));
    assert.ok(!serialized.includes("sk-openai-std"));
    assert.ok(!serialized.includes("!cat"));

    const providers = (msb.modelsJson as { providers: Record<string, { baseUrl: string; apiKey?: string }> }).providers;
    assert.equal(providers["local-proxy"]!.baseUrl, "http://host.microsandbox.internal:8317/v1");
    assert.match(providers["local-proxy"]!.apiKey ?? "", /^\$\{GROUNDS_PI_SECRET_\d+\}$/);
    assert.equal(providers["remote-https"]!.baseUrl, "https://api.example.com/v1");
    assert.match(providers["remote-https"]!.apiKey ?? "", /^\$\{GROUNDS_PI_SECRET_\d+\}$/);
    assert.equal(providers["shell-cmd"]!.apiKey, undefined);

    // Local HTTP loopback secret disables TLS identity; remote HTTPS & standard OpenAI keep strict TLS
    const localSec = msb.secrets.find(s => s.value === "sk-local-literal-secret-12345");
    assert.ok(localSec);
    assert.deepEqual(localSec.slot.allowedHosts, ["host.microsandbox.internal"]);
    assert.equal(localSec.requireTlsIdentity, false);

    const remoteSec = msb.secrets.find(s => s.value === "sk-remote-999");
    assert.ok(remoteSec);
    assert.deepEqual(remoteSec.slot.allowedHosts, ["api.example.com"]);
    assert.equal(remoteSec.requireTlsIdentity, true);

    const stdOpenAi = msb.secrets.find(s => s.slot.envVar === "OPENAI_API_KEY");
    assert.ok(stdOpenAi);
    assert.equal(stdOpenAi.value, "sk-openai-std");
    assert.deepEqual(stdOpenAi.slot.allowedHosts, ["api.openai.com"]);
    assert.equal(stdOpenAi.requireTlsIdentity, true);

    // Disabled / allowlist network NEVER enables allowHostLoopback
    const disabledNet = sanitizeHostPiConfig({
      hostAgentDir: dir,
      backend: "microsandbox",
      networkMode: "disabled",
      hostEnv: {},
    });
    assert.equal(disabledNet.allowHostLoopback, false);

    // Docker never receives plaintext secrets (ADR 0005)
    const docker = sanitizeHostPiConfig({
      hostAgentDir: dir,
      backend: "docker",
      networkMode: "default",
      hostEnv: { OPENAI_API_KEY: "sk-openai-std" },
    });
    assert.equal(docker.secrets.length, 0);
    assert.ok(!JSON.stringify(docker.modelsJson).includes("sk-local-literal-secret-12345"));
    const dockerProviders = (docker.modelsJson as { providers: Record<string, { baseUrl: string; apiKey?: string }> }).providers;
    assert.equal(dockerProviders["local-proxy"]!.baseUrl, "http://host.docker.internal:8317/v1");
    assert.equal(dockerProviders["local-proxy"]!.apiKey, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareContainerPiSetup mounts bundle RO + sanitized agent dir RW, rewrites argv, and cleans up", () => {
  const dir = mkdtempSync(join(tmpdir(), "grounds-pi-prep-"));
  const fakeBundleDir = join(dir, "bundle");
  const fakeCli = join(fakeBundleDir, "cli.js");
  const fakeAgentDir = join(dir, "agent");
  try {
    mkdirSync(fakeBundleDir, { recursive: true });
    mkdirSync(fakeAgentDir, { recursive: true });
    writeFileSync(fakeCli, "// fake pi bundle\n");
    writeFileSync(join(fakeAgentDir, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "m1" }));
    writeFileSync(join(fakeAgentDir, "models.json"), JSON.stringify({
      providers: {
        local: { baseUrl: "http://127.0.0.1:8317/v1", api: "openai-completions", apiKey: "sk-secret-xyz", models: [{ id: "m1" }] },
      },
    }));

    const prep = prepareContainerPiSetup(
      {
        backend: "microsandbox",
        image: "node:22-alpine",
        networkMode: "default",
        baseArgv: ["pi", "--mode", "json", "--print", "hello"],
      },
      { hostAgentDir: fakeAgentDir, hostEnv: {}, overrideBundlePath: fakeCli, stagingDir: join(dir, "pi-agent") },
    );

    assert.equal(prep.allowHostLoopback, true);
    assert.deepEqual(prep.argv, ["node", "/grounds-pi/cli.js", "--no-extensions", "--no-mcp", "--mode", "json", "--print", "hello"]);
    assert.equal(prep.env.PI_CODING_AGENT_DIR, "/grounds-pi-agent");
    assert.equal(prep.env.PI_OFFLINE, "1");
    assert.equal(prep.env.PI_TELEMETRY, "0");

    const piMount = prep.mounts.find(m => m.guestPath === "/grounds-pi");
    const agentMount = prep.mounts.find(m => m.guestPath === "/grounds-pi-agent");
    assert.equal(piMount?.mode, "ro");
    assert.equal(agentMount?.mode, "rw");
    assert.ok(agentMount && existsSync(join(agentMount.hostPath, "models.json")));
    assert.ok(!readFileSync(join(agentMount!.hostPath, "models.json"), "utf8").includes("sk-secret-xyz"));

    prep.cleanup();
    assert.equal(existsSync(agentMount!.hostPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SandboxV2TaskRunner wires prepareContainerPi into ensureUp/startJob and reports missing binary cleanly", async () => {
  const fixture = await openLedger("sqlite");
  const wsRoot = mkdtempSync(join(tmpdir(), "grounds-pi-v2ws-"));
  try {
    const units = new SqlWorkUnitOfWork(fixture.store);
    const app = composeWork(fixture.store);
    const ledgerId = async () => (await fixture.store.inspect()).database_id;

    let capturedSpec: SandboxLaunchSpec | undefined;
    let capturedArgv: readonly string[] | undefined;
    let cleanedUp = false;

    const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    const origEnsureUp = mem.ensureUp.bind(mem);
    mem.ensureUp = async (owner, spec) => {
      capturedSpec = spec;
      return origEnsureUp(owner, spec);
    };
    mem.startJob = async (_owner, _id, spec) => {
      capturedArgv = spec.argv;
      throw new SandboxRuntimeError("not-found", 'exec_failed: spawn "pi": No such file or directory (os error 2)');
    };

    const router = new RuntimeRouter([
      { backend: "microsandbox", runtime: mem, probe: async () => ({ available: true }) },
    ]);

    const runner = new SandboxV2TaskRunner({
      units,
      workers: app.workers,
      router,
      providers: commandLineProviders,
      ledgerId,
      now: () => "2026-12-17T00:00:00.000Z",
      newId: () => `id-${Math.random().toString(36).slice(2, 10)}`,
      workspaceStagingRoot: () => wsRoot,
      prepareContainerPi: input => ({
        mounts: [{ hostPath: "/tmp", guestPath: "/grounds-pi", mode: "ro" }],
        env: { PI_CODING_AGENT_DIR: "/grounds-pi-agent" },
        secrets: [{ slot: { name: "pi-local", envVar: "GROUNDS_PI_SECRET_0", allowedHosts: ["host.microsandbox.internal"] }, value: "secret", requireTlsIdentity: false }],
        argv: ["node", "/grounds-pi/cli.js", ...input.baseArgv.slice(1)],
        allowHostLoopback: true,
        cleanup() { cleanedUp = true; },
      }),
    });

    const envRes = await app.environments.publishOci({ requestId: "r-env", name: "node22", image: "node:22-alpine", network: { mode: "default" }, expectedSeq: 0 });
    assert.ok(envRes.ok);
    const agRes = await app.agents.publish({ requestId: "r-ag", name: "pi-ag", provider: "pi", expectedSeq: 0 });
    assert.ok(agRes.ok);
    const tRes = await app.tasks.createTask({
      requestId: "r-t",
      kind: "working",
      summary: "Test pi container",
      criteria: [{ statement: "ok" }],
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      environmentDefinitionId: envRes.value.environmentId,
    });
    assert.ok(tRes.ok);
    const wRes = await app.exec.startWork({
      requestId: "r-w",
      taskDefinitionId: tRes.value.taskId,
      workerMode: "managed",
      agent: { definitionId: agRes.value.agentId, revisionId: agRes.value.revisionId, repositoryPath: process.cwd() },
    });
    assert.ok(wRes.ok);

    const out = await runner.run({ runId: wRes.value.runId, policy: "microsandbox" });
    assert.equal(out.ok, false);
    if (!out.ok) {
      assert.equal(out.error.code, "unavailable");
      assert.match(out.error.message, /failed to launch container job/);
    }
    assert.equal(capturedSpec?.allowHostLoopback, true);
    assert.equal(capturedSpec?.secrets?.length, 1);
    assert.equal(capturedSpec?.env?.PI_CODING_AGENT_DIR, "/grounds-pi-agent");
    assert.equal(capturedArgv?.[0], "node");
    assert.equal(capturedArgv?.[1], "/grounds-pi/cli.js");
    assert.equal(cleanedUp, true);
    void hash;
  } finally {
    await fixture.close();
    rmSync(wsRoot, { recursive: true, force: true });
  }
});
