import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { test } from "node:test";
import { MicrosandboxAdapter, probeMicrosandbox } from "../src/work/adapters/microsandbox/index.js";
import { SandboxRuntimeError, type RuntimeOwner } from "../src/work/ports/index.js";
import { registerSandboxRuntimeV2ContractTests } from "./helpers/sandbox-runtime-v2-contract.js";

const probe = await probeMicrosandbox();
const skipReason = probe.available ? undefined : `Microsandbox unavailable (${probe.reason}); Microsandbox runtime NOT verified`;
const runTag = `gt${Date.now().toString(36).slice(-5)}`;

function killVmForSandboxName(name: string): void {
  const out = execSync("ps -ax -o pid=,command=", { encoding: "utf8" });
  const pids = out
    .split("\n")
    .filter(line => line.includes(name) && line.includes("msb"))
    .map(line => Number(line.trim().split(/\s+/)[0]))
    .filter(pid => Number.isFinite(pid));
  assert.ok(pids.length > 0, `expected running msb process for ${name}`);
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
}

registerSandboxRuntimeV2ContractTests({
  name: "MicrosandboxAdapter(real-microvm)",
  skipReason,
  async createRuntime() {
    return { runtime: new MicrosandboxAdapter({ namePrefix: runTag }) };
  },
  async simulateCrash(runtime, owner) {
    const adapter = runtime as MicrosandboxAdapter;
    await new Promise(r => setTimeout(r, 250));
    killVmForSandboxName(adapter.sandboxName(owner));
    await new Promise(r => setTimeout(r, 500));
  },
});

test("MicrosandboxAdapter(real-microvm): refuses grounds.devcontainer/v1 with unsupported-environment", { skip: skipReason }, async () => {
  const adapter = new MicrosandboxAdapter({ namePrefix: runTag });
  const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-devc" };
  await assert.rejects(
    () => adapter.ensureUp(owner, {
      environment: {
        format: "grounds.devcontainer/v1",
        config: '{"image":"alpine:latest"}',
        lockfile: null,
        lockfileDigest: null,
        imageDigest: `sha256:${"a".repeat(64)}`,
      },
      mounts: [],
      detached: true,
    }),
    (err: unknown) => err instanceof SandboxRuntimeError && err.code === "unsupported-environment",
  );
});

test("MicrosandboxAdapter(real-microvm): headless job binds stdinNull, never leaks real secret into guest env, and streams cursor logs", { skip: skipReason }, async () => {
  const adapter = new MicrosandboxAdapter({ namePrefix: runTag });
  const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-headless" };
  const realSecret = "sk-grounds-adapter-secret-777";
  let instId: string | undefined;
  try {
    const inst = await adapter.ensureUp(owner, {
      environment: {
        format: "grounds.oci/v1",
        image: "alpine:latest",
        cpus: 1,
        memoryMib: 256,
        network: { mode: "allowlist", allowHosts: ["api.openai.com"] },
      },
      mounts: [],
      secrets: [{
        slot: { name: "openai", envVar: "OPENAI_API_KEY", allowedHosts: ["api.openai.com"], headerFields: ["authorization"] },
        value: realSecret,
      }],
      detached: true,
    });
    instId = inst.instanceId;

    // `cat` with stdinNull exits immediately instead of hanging waiting for EOF
    const started = await adapter.startJob(owner, inst.instanceId, {
      argv: ["sh", "-c", "cat; env | grep OPENAI_API_KEY; echo HEADLESS_DONE"],
      mode: "headless",
      timeoutMs: 10_000,
    });

    let obs = await adapter.inspectJob(owner, inst.instanceId, started.jobId);
    const deadline = Date.now() + 8000;
    while ((obs.state === "starting" || obs.state === "running") && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 80));
      obs = await adapter.inspectJob(owner, inst.instanceId, started.jobId);
    }
    assert.equal(obs.state, "exited");
    assert.equal(obs.exitCode, 0);

    const chunks: string[] = [];
    for await (const chunk of adapter.streamLogs(owner, inst.instanceId, started.jobId)) {
      chunks.push(new TextDecoder().decode(chunk.data));
    }
    const output = chunks.join("");
    assert.ok(output.includes("HEADLESS_DONE"), `expected HEADLESS_DONE in output: ${output}`);
    assert.ok(output.includes("OPENAI_API_KEY=$MSB_OPENAI_API_KEY"), `expected placeholder in output: ${output}`);
    assert.equal(output.includes(realSecret), false, "real secret must NEVER appear inside guest env");
  } finally {
    if (instId) await adapter.destroy(owner, instId).catch(() => {});
  }
});
