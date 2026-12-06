import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import type { DevcontainerEnvironmentContent, OciEnvironmentContent } from "../src/work/domain/index.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { DockerRuntimeV2Adapter, probeDocker } from "../src/work/adapters/docker/index.js";
import { SandboxRuntimeError, type RuntimeOwner } from "../src/work/ports/index.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";
import { registerSandboxRuntimeV2ContractTests } from "./helpers/sandbox-runtime-v2-contract.js";

const D_A = `sha256:${"a".repeat(64)}`;

const ociSimple: OciEnvironmentContent = {
  format: "grounds.oci/v1",
  image: "alpine:latest",
  network: { mode: "disabled" },
};

const ociWithSecrets: OciEnvironmentContent = {
  format: "grounds.oci/v1",
  image: "node:22-alpine",
  network: { mode: "default" },
  secretSlots: [{ name: "openai", envVar: "OPENAI_API_KEY", allowedHosts: ["api.openai.com"], headerFields: ["authorization"] }],
};

const ociWithAllowlist: OciEnvironmentContent = {
  format: "grounds.oci/v1",
  image: "node:22-alpine",
  network: { mode: "allowlist", allowHosts: ["api.anthropic.com"] },
};

const devcontainerEnv: DevcontainerEnvironmentContent = {
  format: "grounds.devcontainer/v1",
  config: '{"image":"alpine:latest"}',
  lockfile: null,
  lockfileDigest: null,
  imageDigest: D_A,
};

function makeRouter(opts: { msbAvailable: boolean; msbReason?: string; dockerAvailable: boolean; dockerReason?: string }) {
  return new RuntimeRouter([
    {
      backend: "microsandbox",
      runtime: new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } }),
      probe: async () => (opts.msbAvailable ? { available: true } : { available: false, reason: opts.msbReason ?? "no /dev/kvm" }),
    },
    {
      backend: "docker",
      runtime: new MemorySandboxRuntimeV2({ descriptor: { backend: "docker" } }),
      probe: async () => (opts.dockerAvailable ? { available: true } : { available: false, reason: opts.dockerReason ?? "docker daemon stopped" }),
    },
  ]);
}

test("RuntimeRouter: routes devcontainer strictly to docker and refuses microsandbox pin", async () => {
  const router = makeRouter({ msbAvailable: true, dockerAvailable: true });
  const autoRes = await router.select({ policy: "auto", environment: devcontainerEnv });
  assert.ok(autoRes.ok);
  assert.equal(autoRes.value.backend, "docker");
  assert.equal(autoRes.value.isolation, "shared-kernel");
  assert.equal(autoRes.value.fallbackFrom, undefined);

  const msbPin = await router.select({ policy: "microsandbox", environment: devcontainerEnv });
  assert.equal(msbPin.ok, false);
  assert.equal(msbPin.error.code, "unsupported");
});

test("RuntimeRouter: auto prefers microsandbox (microvm) for OCI when available", async () => {
  const router = makeRouter({ msbAvailable: true, dockerAvailable: true });
  const res = await router.select({ policy: "auto", environment: ociWithSecrets });
  assert.ok(res.ok);
  assert.equal(res.value.backend, "microsandbox");
  assert.equal(res.value.isolation, "microvm");
  assert.equal(res.value.fallbackFrom, undefined);
});

test("RuntimeRouter: auto explicitly falls back to docker (shared-kernel + fallbackFrom) when KVM/microsandbox unavailable", async () => {
  const router = makeRouter({ msbAvailable: false, msbReason: "no /dev/kvm", dockerAvailable: true });
  const res = await router.select({ policy: "auto", environment: ociSimple });
  assert.ok(res.ok);
  assert.equal(res.value.backend, "docker");
  assert.equal(res.value.isolation, "shared-kernel");
  assert.deepEqual(res.value.fallbackFrom, { backend: "microsandbox", reason: "no /dev/kvm" });
});

test("RuntimeRouter: pinned --runtime microsandbox refuses fallback when unavailable", async () => {
  const router = makeRouter({ msbAvailable: false, msbReason: "no /dev/kvm", dockerAvailable: true });
  const res = await router.select({ policy: "microsandbox", environment: ociSimple });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "unavailable");
  assert.match(res.error.message, /no \/dev\/kvm/);
});

test("RuntimeRouter: refuses silent fallback to docker when secretSlots or network allowlist require microsandbox guarantees", async () => {
  const router = makeRouter({ msbAvailable: false, msbReason: "no /dev/kvm", dockerAvailable: true });

  const secretRes = await router.select({ policy: "auto", environment: ociWithSecrets });
  assert.equal(secretRes.ok, false);
  assert.equal(secretRes.error.code, "unsupported");
  assert.match(secretRes.error.message, /secretSlots|TLS proxy/i);

  const allowlistRes = await router.select({ policy: "auto", environment: ociWithAllowlist });
  assert.equal(allowlistRes.ok, false);
  assert.equal(allowlistRes.error.code, "unsupported");
  assert.match(allowlistRes.error.message, /allowlist/i);

  const explicitDockerSecrets = await router.select({ policy: "docker", environment: ociWithSecrets });
  assert.equal(explicitDockerSecrets.ok, false);
  assert.equal(explicitDockerSecrets.error.code, "unsupported");
});

test("RuntimeRouter: reports both reasons when neither runtime is available", async () => {
  const router = makeRouter({ msbAvailable: false, msbReason: "no /dev/kvm", dockerAvailable: false, dockerReason: "daemon offline" });
  const res = await router.select({ policy: "auto", environment: ociSimple });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "unavailable");
  assert.match(res.error.message, /no \/dev\/kvm/);
  assert.match(res.error.message, /daemon offline/);
});

// ---- Real DockerRuntimeV2Adapter shared contract tests --------------------

const dockerProbe = await probeDocker();
const dockerSkip = dockerProbe.available ? undefined : `Docker unavailable (${dockerProbe.reason}); DockerRuntimeV2Adapter NOT verified`;
const dockerRunTag = `gd${Date.now().toString(36).slice(-5)}`;

function scopedOwner(owner: RuntimeOwner): RuntimeOwner {
  const prefix = `${dockerRunTag}-`;
  return owner.ledgerId.startsWith(prefix) ? owner : { ledgerId: `${prefix}${owner.ledgerId}`, sandboxId: owner.sandboxId };
}

class ScopedDockerAdapter extends DockerRuntimeV2Adapter {
  override ensureUp(owner: RuntimeOwner, spec: Parameters<DockerRuntimeV2Adapter["ensureUp"]>[1]) { return super.ensureUp(scopedOwner(owner), spec); }
  override observe(owner: RuntimeOwner) { return super.observe(scopedOwner(owner)); }
  override pause(owner: RuntimeOwner, id: string) { return super.pause(scopedOwner(owner), id); }
  override resume(owner: RuntimeOwner, id: string) { return super.resume(scopedOwner(owner), id); }
  override stop(owner: RuntimeOwner, id: string) { return super.stop(scopedOwner(owner), id); }
  override destroy(owner: RuntimeOwner, id: string) { return super.destroy(scopedOwner(owner), id); }
  override writeFiles(owner: RuntimeOwner, id: string, files: Parameters<DockerRuntimeV2Adapter["writeFiles"]>[2]) { return super.writeFiles(scopedOwner(owner), id, files); }
  override readFiles(owner: RuntimeOwner, id: string, paths: readonly string[]) { return super.readFiles(scopedOwner(owner), id, paths); }
  override startJob(owner: RuntimeOwner, id: string, spec: Parameters<DockerRuntimeV2Adapter["startJob"]>[2]) { return super.startJob(scopedOwner(owner), id, spec); }
  override inspectJob(owner: RuntimeOwner, id: string, jobId: string) { return super.inspectJob(scopedOwner(owner), id, jobId); }
  override killJob(owner: RuntimeOwner, id: string, jobId: string, force?: boolean) { return super.killJob(scopedOwner(owner), id, jobId, force); }
  override streamLogs(owner: RuntimeOwner, id: string, jobId: string, opts?: Parameters<DockerRuntimeV2Adapter["streamLogs"]>[3]) { return super.streamLogs(scopedOwner(owner), id, jobId, opts); }
  override attachJob(owner: RuntimeOwner, id: string, jobId: string, opts: Parameters<DockerRuntimeV2Adapter["attachJob"]>[3]) { return super.attachJob(scopedOwner(owner), id, jobId, opts); }
  override openInteractiveShell(owner: RuntimeOwner, id: string, opts?: Parameters<DockerRuntimeV2Adapter["openInteractiveShell"]>[2]) { return super.openInteractiveShell(scopedOwner(owner), id, opts); }
}

registerSandboxRuntimeV2ContractTests({
  name: "DockerRuntimeV2Adapter(real-docker)",
  skipReason: dockerSkip,
  async createRuntime() {
    return { runtime: new ScopedDockerAdapter() };
  },
  async simulateCrash(runtime, owner) {
    const obs = await runtime.observe(owner);
    assert.ok(obs?.instanceId, "expected running docker container before crash simulation");
    execFileSync("docker", ["kill", "-s", "SIGKILL", obs.instanceId]);
    await new Promise(r => setTimeout(r, 300));
  },
});

test("DockerRuntimeV2Adapter(real-docker): refuses domain allowlist honestly with unsupported-environment", { skip: dockerSkip }, async () => {
  const adapter = new ScopedDockerAdapter();
  await assert.rejects(
    () => adapter.ensureUp({ ledgerId: "ledger-1", sandboxId: "sb-allow" }, {
      environment: ociWithAllowlist,
      mounts: [],
      detached: true,
    }),
    (err: unknown) => err instanceof SandboxRuntimeError && err.code === "unsupported-environment",
  );
});
