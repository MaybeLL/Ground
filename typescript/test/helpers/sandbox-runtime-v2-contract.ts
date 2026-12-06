import assert from "node:assert/strict";
import { test } from "node:test";
import { SandboxRuntimeError, type RuntimeOwner, type SandboxLaunchSpec, type SandboxRuntimeV2 } from "../../src/work/ports/index.js";

export interface ContractSuiteHooks {
  readonly name: string;
  createRuntime(): Promise<{ runtime: SandboxRuntimeV2; dispose?: () => Promise<void> }>;
  /** Optional hook to simulate sudden VM death for crash/lost honesty check. */
  simulateCrash?: (runtime: SandboxRuntimeV2, owner: RuntimeOwner) => Promise<void> | void;
}

const ociSpec = (overrides: Partial<SandboxLaunchSpec> = {}): SandboxLaunchSpec => ({
  environment: {
    format: "grounds.oci/v1",
    image: "alpine:latest",
    network: { mode: "disabled" },
  },
  mounts: [
    { hostPath: "/tmp/rw", guestPath: "/workspace", mode: "rw" },
    { hostPath: "/tmp/ro", guestPath: "/grounds-grader", mode: "ro" },
  ],
  detached: true,
  ...overrides,
});

/**
 * Shared `SandboxRuntimeV2` port contract suite.
 * In-memory drivers, MicrosandboxAdapter (M1-b), and DockerAdapter (M1-c) all
 * run these identical behavioral assertions.
 */
export function registerSandboxRuntimeV2ContractTests(hooks: ContractSuiteHooks): void {
  test(`${hooks.name}: lifecycle, ownership verification, and non-Git file I/O with RO protection`, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const ownerA: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-a" };
    const intruder: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-other" };
    let instId: string | undefined;
    try {
      const desc = await runtime.describe();
      assert.ok(desc.backend === "microsandbox" || desc.backend === "docker");
      assert.ok(desc.location.hostId.length > 0 && desc.location.runtimeId.length > 0);

      const inst = await runtime.ensureUp(ownerA, ociSpec());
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
      await dispose?.();
    }
  });

  test(`${hooks.name}: secret proxy capability is enforced honestly (no silent plaintext fallback)`, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-secret" };
    let instId: string | undefined;
    try {
      const desc = await runtime.describe();
      const spec = ociSpec({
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
      await dispose?.();
    }
  });

  test(`${hooks.name}: durable job logs, readonly vs interactive attach, and non-destructive detach`, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-job" };
    let instId: string | undefined;
    try {
      const inst = await runtime.ensureUp(owner, ociSpec());
      instId = inst.instanceId;

      const started = await runtime.startJob(owner, inst.instanceId, {
        argv: ["sh", "-c", "echo hello"],
        mode: "headless",
      });
      assert.ok(started.jobId.length > 0);
      const jobObs = await runtime.inspectJob(owner, inst.instanceId, started.jobId);
      assert.equal(jobObs.state, "running");

      // Read-only session has no writeStdin/resize and detaching never kills the job
      const roSession = await runtime.attachJob(owner, inst.instanceId, started.jobId, { access: "readonly" });
      assert.equal(roSession.access, "readonly");
      assert.equal(roSession.writeStdin, undefined);
      assert.equal(roSession.resize, undefined);
      const roChunks: string[] = [];
      for await (const ev of roSession.events) {
        if (ev.type === "output") roChunks.push(new TextDecoder().decode(ev.chunk.data));
      }
      assert.ok(roChunks.length > 0);
      await roSession.detach();
      assert.equal((await runtime.inspectJob(owner, inst.instanceId, started.jobId)).state, "running");

      // Interactive shell exposes writeStdin + resize and detach leaves instance running
      const shell = await runtime.openInteractiveShell(owner, inst.instanceId, { cwd: "/workspace" });
      assert.equal(shell.access, "interactive");
      assert.equal(typeof shell.writeStdin, "function");
      assert.equal(typeof shell.resize, "function");
      await shell.resize!(42, 132);
      await shell.writeStdin!(new TextEncoder().encode("echo intervened\n"));
      await shell.detach();
      assert.equal((await runtime.observe(owner))?.state, "running");

      await runtime.killJob(owner, inst.instanceId, started.jobId, true);
      const afterKill = await runtime.inspectJob(owner, inst.instanceId, started.jobId);
      assert.notEqual(afterKill.state, "running");
    } finally {
      if (instId) await runtime.destroy(owner, instId).catch(() => {});
      await dispose?.();
    }
  });

  test(`${hooks.name}: live fork capability produces isolated children when supported`, async () => {
    const { runtime, dispose } = await hooks.createRuntime();
    const baseOwner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-base" };
    const childA: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-fork-a" };
    const childB: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-fork-b" };
    const cleanup: Array<{ owner: RuntimeOwner; id: string }> = [];
    try {
      const desc = await runtime.describe();
      const base = await runtime.ensureUp(baseOwner, ociSpec());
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
      assert.ok(forked[0]?.instance && forked[1]?.instance);
      cleanup.push({ owner: childA, id: forked[0].instance.instanceId }, { owner: childB, id: forked[1].instance.instanceId });

      // Mutate childA and confirm childB stays isolated
      await runtime.writeFiles(childA, forked[0].instance.instanceId, [{ guestPath: "/root/base.txt", content: new TextEncoder().encode("mutated-a") }]);
      const [readB] = await runtime.readFiles(childB, forked[1].instance.instanceId, ["/root/base.txt"]);
      assert.equal(new TextDecoder().decode(readB?.content), "v1");
    } finally {
      for (const item of cleanup.reverse()) await runtime.destroy(item.owner, item.id).catch(() => {});
      await dispose?.();
    }
  });

  if (hooks.simulateCrash) {
    test(`${hooks.name}: VM crash reports crashed instance and lost job (never silent success)`, async () => {
      const { runtime, dispose } = await hooks.createRuntime();
      const owner: RuntimeOwner = { ledgerId: "ledger-1", sandboxId: "sb-crash" };
      let instId: string | undefined;
      try {
        const inst = await runtime.ensureUp(owner, ociSpec());
        instId = inst.instanceId;
        const job = await runtime.startJob(owner, inst.instanceId, { argv: ["sleep", "60"], mode: "headless" });

        await hooks.simulateCrash!(runtime, owner);

        assert.equal((await runtime.observe(owner))?.state, "crashed");
        const obs = await runtime.inspectJob(owner, inst.instanceId, job.jobId);
        assert.equal(obs.state, "lost");
        assert.equal(obs.exitCode, undefined);
      } finally {
        if (instId) await runtime.destroy(owner, instId).catch(() => {});
        await dispose?.();
      }
    });
  }
}
