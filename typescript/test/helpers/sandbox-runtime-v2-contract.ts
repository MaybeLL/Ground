import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SandboxRuntimeError, type RuntimeOwner, type SandboxLaunchSpec, type SandboxRuntimeV2 } from "../../src/work/ports/index.js";

export interface ContractSuiteHooks {
  readonly name: string;
  readonly skipReason?: string;
  createRuntime(): Promise<{ runtime: SandboxRuntimeV2; dispose?: () => Promise<void> }>;
  /** Optional hook to simulate sudden VM death for crash/lost honesty check. */
  simulateCrash?: (runtime: SandboxRuntimeV2, owner: RuntimeOwner) => Promise<void> | void;
}

function makeTempMounts(): { root: string; rwDir: string; roDir: string; cleanup(): void } {
  const baseDir = process.env.GROUNDS_TEST_CONTAINER_ROOT ?? (process.platform === "darwin" ? join(homedir(), ".cache", "grounds-rt-contract") : tmpdir());
  mkdirSync(baseDir, { recursive: true });
  const root = mkdtempSync(join(baseDir, "case-"));
  const rwDir = join(root, "rw");
  const roDir = join(root, "ro");
  mkdirSync(rwDir);
  mkdirSync(roDir);
  writeFileSync(join(rwDir, "seed.txt"), "seed-rw\n");
  writeFileSync(join(roDir, "hidden.txt"), "hidden-ro\n");
  return { root, rwDir, roDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function ociSpec(rwDir: string, roDir: string, overrides: Partial<SandboxLaunchSpec> = {}): SandboxLaunchSpec {
  return {
    environment: {
      format: "grounds.oci/v1",
      image: "alpine:latest",
      cpus: 1,
      memoryMib: 256,
      network: { mode: "disabled" },
    },
    mounts: [
      { hostPath: rwDir, guestPath: "/workspace", mode: "rw" },
      { hostPath: roDir, guestPath: "/grounds-grader", mode: "ro" },
    ],
    detached: true,
    ...overrides,
  };
}

async function readFirstOutput(events: AsyncIterable<{ type: string; chunk?: { data: Uint8Array } }>, timeoutMs = 5000): Promise<string> {
  const iter = events[Symbol.asyncIterator]();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for terminal output")), Math.max(50, deadline - Date.now()))),
    ]);
    if (next.done) break;
    if (next.value.type === "output" && next.value.chunk) {
      return new TextDecoder().decode(next.value.chunk.data);
    }
  }
  return "";
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise(r => setTimeout(r, 80));
  }
  return false;
}

/**
 * Shared `SandboxRuntimeV2` port contract suite.
 * In-memory drivers, MicrosandboxAdapter (M1-b), and DockerAdapter (M1-c) all
 * run these identical behavioral assertions.
 */
export function registerSandboxRuntimeV2ContractTests(hooks: ContractSuiteHooks): void {
  const opts = hooks.skipReason ? { skip: hooks.skipReason } : {};

  test(`${hooks.name}: lifecycle, ownership verification, and non-Git file I/O with RO protection`, opts, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const mounts = makeTempMounts();
    const ownerA: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-a" };
    const intruder: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-other" };
    let instId: string | undefined;
    try {
      const desc = await runtime.describe();
      assert.ok(desc.backend === "microsandbox" || desc.backend === "docker");
      assert.ok(desc.location.hostId.length > 0 && desc.location.runtimeId.length > 0);

      const inst = await runtime.ensureUp(ownerA, ociSpec(mounts.rwDir, mounts.roDir));
      instId = inst.instanceId;
      assert.equal(inst.state, "running");
      assert.equal(inst.isolation, desc.capabilities.isolation);

      const observed = await runtime.observe(ownerA);
      assert.equal(observed?.instanceId, inst.instanceId);
      assert.equal(observed?.state, "running");

      // Intruder cannot operate on ownerA's instance
      await assert.rejects(
        () => runtime.stop(intruder, inst.instanceId),
        (err: unknown) => err instanceof SandboxRuntimeError && err.code === "ownership-mismatch",
      );

      // Non-Git write & read
      const payload = new TextEncoder().encode("non-git-eval-answer\n");
      await runtime.writeFiles(ownerA, inst.instanceId, [{ guestPath: "/root/answer.md", content: payload }]);
      const [readBack] = await runtime.readFiles(ownerA, inst.instanceId, ["/root/answer.md"]);
      assert.equal(new TextDecoder().decode(readBack?.content), "non-git-eval-answer\n");

      // Writing under read-only grader mount is rejected
      await assert.rejects(
        () => runtime.writeFiles(ownerA, inst.instanceId, [{ guestPath: "/grounds-grader/tamper.txt", content: payload }]),
        (err: unknown) => err instanceof SandboxRuntimeError,
      );

      await runtime.pause(ownerA, inst.instanceId);
      assert.equal((await runtime.observe(ownerA))?.state, "paused");
      await runtime.resume(ownerA, inst.instanceId);
      assert.equal((await runtime.observe(ownerA))?.state, "running");
    } finally {
      if (instId) await runtime.destroy(ownerA, instId).catch(() => {});
      assert.equal(await runtime.observe(ownerA), null);
      mounts.cleanup();
      await dispose?.();
    }
  });

  test(`${hooks.name}: secret proxy capability is enforced honestly (no silent plaintext fallback)`, opts, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const mounts = makeTempMounts();
    const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-secret" };
    let instId: string | undefined;
    try {
      const desc = await runtime.describe();
      const spec = ociSpec(mounts.rwDir, mounts.roDir, {
        environment: {
          format: "grounds.oci/v1",
          image: "alpine:latest",
          cpus: 1,
          memoryMib: 256,
          network: { mode: "default" },
        },
        secrets: [{
          slot: { name: "openai", envVar: "OPENAI_API_KEY", allowedHosts: ["api.openai.com"], headerFields: ["authorization"] },
          value: "sk-never-plaintext",
        }],
      });
      if (desc.capabilities.supportsSecretProxy) {
        const inst = await runtime.ensureUp(owner, spec);
        instId = inst.instanceId;
        assert.equal(inst.state, "running");
      } else {
        await assert.rejects(
          () => runtime.ensureUp(owner, spec),
          (err: unknown) => err instanceof SandboxRuntimeError && err.code === "secret-proxy-unsupported",
        );
      }
    } finally {
      if (instId) await runtime.destroy(owner, instId).catch(() => {});
      mounts.cleanup();
      await dispose?.();
    }
  });

  test(`${hooks.name}: durable job logs, readonly vs interactive attach, and non-destructive detach`, opts, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const mounts = makeTempMounts();
    const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-job" };
    let instId: string | undefined;
    try {
      const inst = await runtime.ensureUp(owner, ociSpec(mounts.rwDir, mounts.roDir));
      instId = inst.instanceId;

      const started = await runtime.startJob(owner, inst.instanceId, {
        argv: ["sh", "-c", "echo READY_TICK; sleep 30"],
        mode: "headless",
      });
      assert.ok(started.jobId.length > 0);
      const jobObs = await runtime.inspectJob(owner, inst.instanceId, started.jobId);
      assert.ok(jobObs.state === "running" || jobObs.state === "starting");

      // Read-only session has no writeStdin/resize and detaching never kills the job
      const roSession = await runtime.attachJob(owner, inst.instanceId, started.jobId, { access: "readonly", replayBytes: 2048 });
      assert.equal(roSession.access, "readonly");
      assert.equal(roSession.writeStdin, undefined);
      assert.equal(roSession.resize, undefined);
      const sample = await readFirstOutput(roSession.events, 5000);
      assert.ok(sample.length > 0);
      await roSession.detach();
      assert.equal((await runtime.inspectJob(owner, inst.instanceId, started.jobId)).state, "running");

      // Interactive shell exposes writeStdin + resize and detach leaves instance running
      const shell = await runtime.openInteractiveShell(owner, inst.instanceId, { cwd: "/workspace" });
      assert.equal(shell.access, "interactive");
      assert.equal(typeof shell.writeStdin, "function");
      assert.equal(typeof shell.resize, "function");
      await shell.resize!(42, 132);
      await shell.writeStdin!(new TextEncoder().encode("echo intervened\nexit 0\n"));
      await shell.detach();
      assert.equal((await runtime.observe(owner))?.state, "running");

      await runtime.killJob(owner, inst.instanceId, started.jobId, true);
      const stopped = await waitUntil(async () => (await runtime.inspectJob(owner, inst.instanceId, started.jobId)).state !== "running");
      assert.equal(stopped, true);
    } finally {
      if (instId) await runtime.destroy(owner, instId).catch(() => {});
      mounts.cleanup();
      await dispose?.();
    }
  });

  test(`${hooks.name}: live fork capability produces isolated children when supported`, opts, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const mounts = makeTempMounts();
    const baseOwner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-base" };
    const childA: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-fork-a" };
    const childB: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-fork-b" };
    const cleanup: Array<{ owner: RuntimeOwner; id: string }> = [];
    try {
      const desc = await runtime.describe();
      // Forking tests rootfs isolation without shared host bind mounts or host-backed proxy/secret resources
      const base = await runtime.ensureUp(baseOwner, ociSpec(mounts.rwDir, mounts.roDir, {
        environment: { format: "grounds.oci/v1", image: "alpine:latest", cpus: 1, memoryMib: 256, network: { mode: "default" } },
        mounts: [],
      }));
      cleanup.push({ owner: baseOwner, id: base.instanceId });
      await runtime.writeFiles(baseOwner, base.instanceId, [{ guestPath: "/root/base.txt", content: new TextEncoder().encode("v1") }]);

      if (!desc.capabilities.supportsLiveFork) {
        if (runtime.forkMany) {
          await assert.rejects(() => runtime.forkMany!(baseOwner, base.instanceId, [{ owner: childA, name: "a" }]));
        }
        return;
      }

      assert.ok(runtime.forkMany, "runtime declaring supportsLiveFork must implement forkMany");
      const forked = await runtime.forkMany!(baseOwner, base.instanceId, [
        { owner: childA, name: "a" },
        { owner: childB, name: "b" },
      ]);
      assert.equal(forked.length, 2);
      assert.ok(forked[0]?.instance && forked[1]?.instance, `expected both forks to succeed: ${JSON.stringify(forked)}`);
      cleanup.push({ owner: childA, id: forked[0].instance.instanceId }, { owner: childB, id: forked[1].instance.instanceId });

      // Mutate childA and confirm childB stays isolated
      await runtime.writeFiles(childA, forked[0].instance.instanceId, [{ guestPath: "/root/base.txt", content: new TextEncoder().encode("mutated-a") }]);
      const [readB] = await runtime.readFiles(childB, forked[1].instance.instanceId, ["/root/base.txt"]);
      assert.equal(new TextDecoder().decode(readB?.content), "v1");
    } finally {
      for (const item of cleanup.reverse()) await runtime.destroy(item.owner, item.id).catch(() => {});
      mounts.cleanup();
      await dispose?.();
    }
  });

  if (hooks.simulateCrash) {
    test(`${hooks.name}: VM crash reports crashed instance and lost job (never silent success)`, opts, async () => {
      const { runtime, dispose } = await hooks.createRuntime();
      const mounts = makeTempMounts();
      const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-crash" };
      let instId: string | undefined;
      try {
        const inst = await runtime.ensureUp(owner, ociSpec(mounts.rwDir, mounts.roDir));
        instId = inst.instanceId;
        const job = await runtime.startJob(owner, inst.instanceId, { argv: ["sleep", "60"], mode: "headless" });

        await hooks.simulateCrash!(runtime, owner);

        const crashed = await waitUntil(async () => (await runtime.observe(owner))?.state === "crashed");
        assert.equal(crashed, true);
        const obs = await runtime.inspectJob(owner, inst.instanceId, job.jobId);
        assert.equal(obs.state, "lost");
        assert.equal(obs.exitCode, undefined);
      } finally {
        if (instId) await runtime.destroy(owner, instId).catch(() => {});
        mounts.cleanup();
        await dispose?.();
      }
    });
  }
}
