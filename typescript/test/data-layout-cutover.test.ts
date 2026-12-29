import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execute, runCLI } from "../src/cli.js";
import { canonicalizeManagedRoot, dataLayout, withDataRoot } from "../src/data-layout.js";
import { DomainError } from "../src/errors.js";
import { observeManagedHost, queueRoot } from "../src/managed-host-client.js";
import { directoryRegistryRoot, ensureManagedSubdir } from "../src/runtime-files.js";
import {
  PiJudgeRunner,
  prepareContainerPiSetup,
  SqlWorkUnitOfWork,
} from "../src/work/adapters/index.js";
import { DevcontainerRuntime } from "../src/work/adapters/devcontainer/runtime.js";
import { commandLineProviders } from "../src/work/adapters/providers/command-line.js";
import { ManagedWorkers } from "../src/work/application/managed-workers.js";
import { RuntimeRouter } from "../src/work/application/runtime-router.js";
import { SandboxLifecycle } from "../src/work/application/sandbox-lifecycle.js";
import { composeWork } from "../src/work/composition.js";
import { SandboxV2TaskRunner } from "../src/work/driver/sandbox-v2-task-runner.js";
import type { OciEnvironmentContent } from "../src/work/domain/index.js";
import type { SandboxLaunchSpec } from "../src/work/ports/index.js";
import { openLedger } from "./backends.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

const validationErr = (err: unknown) =>
  err instanceof DomainError && err.code === "VALIDATION_ERROR";

test("canonicalizeManagedRoot + ensureManagedSubdir enforce 0o700, reject symlinks, and support existing/nonexistent roots including observeManagedHost & directoryRegistry", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "grounds-managed-subdir-")));
  try {
    // Nonexistent root + existing root both work and enforce 0o700
    const freshRoot = join(scratch, "nonexistent-root");
    const piJudgeDir = ensureManagedSubdir(freshRoot, "cache", "pi-judge");
    assert.equal(piJudgeDir, join(freshRoot, "cache", "pi-judge"));
    assert.equal(lstatSync(piJudgeDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(freshRoot, "cache")).mode & 0o777, 0o700);
    assert.equal(ensureManagedSubdir(freshRoot, "cache", "pi-judge"), piJudgeDir);

    // Invalid segments are rejected
    assert.throws(() => ensureManagedSubdir(freshRoot, ".."), validationErr);
    assert.throws(() => ensureManagedSubdir(freshRoot, "a/b"), validationErr);
    assert.throws(() => ensureManagedSubdir(freshRoot, ""), validationErr);

    // User-created symlink AT root itself is rejected (never silently followed)
    const realTarget = join(scratch, "real-target");
    mkdirSync(realTarget, { mode: 0o700 });
    const symlinkedRoot = join(scratch, "symlinked-root");
    symlinkSync(realTarget, symlinkedRoot);
    assert.throws(() => ensureManagedSubdir(symlinkedRoot, "cache", "pi-judge"), validationErr);

    // User-created symlink UNDER root (cache/pi-agent, workspaces/v2) is rejected
    const rootWithSubSymlink = join(scratch, "sub-symlink-root");
    mkdirSync(join(rootWithSubSymlink, "cache"), { recursive: true, mode: 0o700 });
    symlinkSync(realTarget, join(rootWithSubSymlink, "cache", "pi-agent"));
    assert.throws(() => ensureManagedSubdir(rootWithSubSymlink, "cache", "pi-agent"), validationErr);

    mkdirSync(join(rootWithSubSymlink, "workspaces"), { recursive: true, mode: 0o700 });
    symlinkSync(realTarget, join(rootWithSubSymlink, "workspaces", "v2"));
    assert.throws(() => ensureManagedSubdir(rootWithSubSymlink, "workspaces", "v2"), validationErr);

    // macOS /tmp and /var system root aliases normalize cleanly through real queueRoot(), observeManagedHost(), tryAcquireLock(), and directoryRegistryRoot()
    if (process.platform === "darwin") {
      const aliasBase = `/tmp/grounds-alias-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const canonicalBase = `/private${aliasBase}`;
      assert.equal(canonicalizeManagedRoot(aliasBase), canonicalBase);
      assert.equal(canonicalizeManagedRoot("/var/folders/example"), "/private/var/folders/example");
      try {
        await withDataRoot(aliasBase, async () => {
          const qr = queueRoot();
          assert.equal(qr, join(canonicalBase, "runtime", "managed-host"));
          assert.equal(lstatSync(qr).mode & 0o777, 0o700);

          // Recovery observation under uncanonicalized /tmp alias must read existing recovery-status without throwing symlink error
          const execId = "019a0000-0000-7000-8000-000000000001";
          const ledgerId = "019a0000-0000-7000-8000-000000000002";
          const recoveryDir = join(qr, "recovery-status");
          mkdirSync(recoveryDir, { mode: 0o700 });
          writeFileSync(
            join(recoveryDir, execId),
            JSON.stringify({ ledgerId, state: "interrupted", detail: "reconciled under /tmp alias" }),
            { mode: 0o600 },
          );
          const observed = await observeManagedHost(execId, ledgerId);
          assert.deepEqual(observed, { state: "interrupted", detail: "reconciled under /tmp alias" });

          const runner = new PiJudgeRunner();
          const lock = runner.tryAcquireLock("grading-alias-test");
          assert.ok(lock, "expected PiJudgeRunner.tryAcquireLock to succeed under /tmp alias");
          lock.release();
          assert.equal(lstatSync(join(canonicalBase, "runtime", "pi-judge-locks")).mode & 0o777, 0o700);
        });

        // Shared directoryRegistryRoot() must also work when HOME uses macOS /tmp alias
        const regOut = execFileSync(
          process.execPath,
          [
            "--import", "tsx", "--input-type=module", "-e",
            `import { directoryRegistryRoot } from './src/runtime-files.ts'; console.log(directoryRegistryRoot());`,
          ],
          { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, HOME: aliasBase } },
        ).trim();
        assert.equal(regOut, join(canonicalBase, "grounds", "directory-registry"));
        assert.equal(lstatSync(regOut).mode & 0o777, 0o700);
      } finally {
        rmSync(canonicalBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("CLI --data-home validation, allowlists (work start-run, work host-capacity, env list), and help visibility", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "grounds-data-home-cli-")));
  const inheritedRoot = join(scratch, "inherited");
  const selectedRoot = join(scratch, "selected");
  const cfg = join(selectedRoot, "config.yaml");
  const prevDataHome = process.env.GROUNDS_DATA_HOME;
  try {
    process.env.GROUNDS_DATA_HOME = inheritedRoot;

    // 1. Help text surfaces --data-home with default ~/grounds on both general and env help
    const helpOut: string[] = [];
    const helpCode = await runCLI(["init", "--help"], {
      cwd: scratch,
      stdout: line => helpOut.push(line),
      stderr: () => {},
    });
    assert.equal(helpCode, 0);
    const helpText = helpOut.join("\n");
    assert.match(helpText, /--data-home/);
    assert.match(helpText, /default ~\/grounds or \$GROUNDS_DATA_HOME/);

    const envHelpOut: string[] = [];
    const envHelpCode = await runCLI(["env", "--help"], {
      cwd: scratch,
      stdout: line => envHelpOut.push(line),
      stderr: () => {},
    });
    assert.equal(envHelpCode, 0);
    assert.match(envHelpOut.join("\n"), /--data-home/);

    // 2. Malformed --data-home (missing value -> boolean true, or repeated flags) must be rejected without writing to ./true
    await assert.rejects(
      () => execute(["work", "host-capacity", "--data-home", "--slots", "5"], { cwd: scratch }),
      validationErr,
    );
    assert.equal(existsSync(join(scratch, "true")), false, "missing --data-home value must never write to ./true");

    await assert.rejects(
      () => execute(["work", "host-capacity", "--data-home", selectedRoot, "--data-home", inheritedRoot], { cwd: scratch }),
      validationErr,
    );

    // 3. work host-capacity accepts --data-home and isolates agent-capacity away from inherited GROUNDS_DATA_HOME
    const capRes = (await execute(["work", "host-capacity", "--slots", "7", "--data-home", selectedRoot], {
      cwd: scratch,
    })) as { agentSlots: number };
    assert.equal(capRes.agentSlots, 7);
    assert.equal(
      readFileSync(join(selectedRoot, "runtime", "managed-host", "agent-capacity"), "utf8").trim(),
      "7",
    );
    assert.equal(existsSync(join(inheritedRoot, "runtime", "managed-host", "agent-capacity")), false);

    // 4. work start-run accepts --data-home (does not fail with unknown option)
    await execute(["init", "--driver", "sqlite", "--path", join(selectedRoot, "grounds.db"), "--config", cfg, "--non-interactive"], {
      cwd: scratch,
    });
    const createdTask = (await execute(
      [
        "task", "create", "--operation-id", "op-dl-task-1", "--config", cfg, "--data-home", selectedRoot,
        "--kind", "working", "--capture", "final-message",
        "--title", "Start run allowlist test", "--criterion", "Works",
      ],
      { cwd: scratch },
    )) as { taskId: string };
    const startedRun = (await execute(
      [
        "work", "start-run", "--operation-id", "op-dl-run-1", "--config", cfg, "--data-home", selectedRoot,
        "--task", createdTask.taskId, "--mode", "none",
      ],
      { cwd: scratch },
    )) as { runId: string };
    assert.ok(startedRun.runId);

    // 5. env list accepts --data-home directly (without overriding runtimeHome) and creates runtime/env under selectedRoot
    const envList = (await execute(["env", "list", "--data-home", selectedRoot], {
      cwd: scratch,
    })) as { environments: unknown[] };
    assert.ok(Array.isArray(envList.environments));
    assert.equal(existsSync(join(selectedRoot, "runtime", "env")), true);
    assert.equal(existsSync(join(inheritedRoot, "runtime", "env")), false);
  } finally {
    if (prevDataHome === undefined) delete process.env.GROUNDS_DATA_HOME;
    else process.env.GROUNDS_DATA_HOME = prevDataHome;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("launchManaged propagates resolved --data-home root to both host scheduler and background job processes while keeping job provider env (Node 22.13+ compatible)", () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "grounds-launch-managed-")));
  const inheritedRoot = join(scratch, "inherited");
  const selectedRoot = join(scratch, "selected");
  const logFile = join(scratch, "spawns.jsonl");
  const loaderSource = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'node:child_process' && context.parentURL?.includes('managed-host-client')) {
        return { url: 'grounds-mock:child_process', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
    export async function load(url, context, nextLoad) {
      if (url === 'grounds-mock:child_process') {
        return {
          format: 'module',
          shortCircuit: true,
          source: \`
            import { appendFileSync } from 'node:fs';
            export function spawn(cmd, args, opts) {
              appendFileSync(process.env.GROUNDS_SPAWN_LOG, JSON.stringify({
                entry: args.find(a => a.includes('managed-')),
                dataHome: opts?.env?.GROUNDS_DATA_HOME ?? null,
                providerToken: opts?.env?.GROUNDS_TEST_PROVIDER_TOKEN ?? null,
              }) + '\\\\n');
              return {
                pid: 0,
                unref() {},
                once(ev, fn) { if (ev === 'spawn') queueMicrotask(() => fn()); },
              };
            }
          \`,
        };
      }
      return nextLoad(url, context);
    }
  `;
  const loaderUrl = `data:text/javascript;base64,${Buffer.from(loaderSource, "utf8").toString("base64")}`;
  const script = `
    import { register } from 'node:module';
    register(${JSON.stringify(loaderUrl)});
    const { withDataRoot } = await import('./src/data-layout.ts');
    const { launchManaged } = await import('./src/managed-host-client.ts');
    await withDataRoot(${JSON.stringify(selectedRoot)}, async () => {
      await launchManaged('host');
      await launchManaged('job', ['req-1']);
    });
  `;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        GROUNDS_DATA_HOME: inheritedRoot,
        GROUNDS_TEST_PROVIDER_TOKEN: "kept-secret-token",
        GROUNDS_SPAWN_LOG: logFile,
      },
    });
    const spawned = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as { entry: string; dataHome: string; providerToken: string | null });
    assert.equal(spawned.length, 2);
    assert.match(spawned[0]!.entry, /managed-host-main/);
    assert.equal(spawned[0]!.dataHome, selectedRoot);
    assert.equal(spawned[0]!.providerToken, null, "scheduler host should keep minimal env");

    assert.match(spawned[1]!.entry, /managed-job-main/);
    assert.equal(spawned[1]!.dataHome, selectedRoot, "background job must receive resolved --data-home");
    assert.equal(spawned[1]!.providerToken, "kept-secret-token", "background job must preserve provider env");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("container-mounted staging dirs consolidate under dataRoot (composition v2Driver, release-mode prep failure cleanup, keep/release/caller, cache/pi-judge judge-* & checks-*, cache/pi-agent)", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "grounds-staging-consolidation-")));
  const customRoot = join(scratch, "custom-grounds");
  const { store, close } = await openLedger("sqlite");
  try {
    const units = new SqlWorkUnitOfWork(store);
    const app = composeWork(store);

    // 1. prepareContainerPiSetup stages under <customRoot>/cache/pi-agent and cleans up
    const fakeAgentDir = join(scratch, "host-pi-agent");
    mkdirSync(fakeAgentDir, { recursive: true });
    writeFileSync(join(fakeAgentDir, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "m1" }));
    const prep = withDataRoot(customRoot, () =>
      prepareContainerPiSetup(
        {
          backend: "microsandbox",
          image: "node:22-alpine",
          networkMode: "default",
          baseArgv: ["pi", "--mode", "json", "--print", "hi"],
        },
        { hostAgentDir: fakeAgentDir, hostEnv: {} },
      ),
    );
    const agentMount = prep.mounts.find(m => m.guestPath === "/grounds-pi-agent");
    assert.ok(agentMount, "expected /grounds-pi-agent mount");
    const piAgentParent = join(customRoot, "cache", "pi-agent");
    assert.ok(agentMount.hostPath.startsWith(`${piAgentParent}/grounds-pi-agent-`), `got ${agentMount.hostPath}`);
    assert.equal(lstatSync(piAgentParent).mode & 0o777, 0o700);
    assert.equal(existsSync(agentMount.hostPath), true);
    prep.cleanup();
    assert.equal(existsSync(agentMount.hostPath), false);

    // 2. PiJudgeRunner stages both judge-* and checks-* under <customRoot>/cache/pi-judge and cleans up
    const ociEnv: OciEnvironmentContent = {
      format: "grounds.oci/v1",
      image: "node:22-alpine",
      network: { mode: "disabled" },
    };
    const piJudgeParent = join(customRoot, "cache", "pi-judge");
    let judgeDeliveryHostPath = "";
    let checksWorkspaceHostPath = "";

    const judgeMem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    const origJudgeEnsure = judgeMem.ensureUp.bind(judgeMem);
    judgeMem.ensureUp = async (owner, spec: SandboxLaunchSpec) => {
      const delivery = spec.mounts.find(m => m.guestPath === "/grounds-delivery");
      if (delivery) judgeDeliveryHostPath = delivery.hostPath;
      return origJudgeEnsure(owner, spec);
    };
    const origJudgeStart = judgeMem.startJob.bind(judgeMem);
    judgeMem.startJob = async (owner, inst, spec) => {
      const started = await origJudgeStart(owner, inst, spec);
      judgeMem.appendJobLog(
        owner,
        inst,
        started.jobId,
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", model: "m", content: [{ type: "text", text: '{"grade":{"form":"category","category":"Pass"},"rationale":"ok"}' }] },
        }) + "\n",
        "stdout",
      );
      judgeMem.completeJob(owner, inst, started.jobId, 0);
      return started;
    };

    const checksMem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    const origChecksEnsure = checksMem.ensureUp.bind(checksMem);
    checksMem.ensureUp = async (owner, spec: SandboxLaunchSpec) => {
      const ws = spec.mounts.find(m => m.guestPath === "/workspace");
      if (ws) checksWorkspaceHostPath = ws.hostPath;
      return origChecksEnsure(owner, spec);
    };
    const origChecksStart = checksMem.startJob.bind(checksMem);
    checksMem.startJob = async (owner, inst, spec) => {
      const started = await origChecksStart(owner, inst, spec);
      checksMem.appendJobLog(owner, inst, started.jobId, "ok\n", "stdout");
      checksMem.completeJob(owner, inst, started.jobId, 0);
      return started;
    };

    await withDataRoot(customRoot, async () => {
      const judgeRunner = new PiJudgeRunner({
        selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: judgeMem }),
        containerPiCommand: () => ["fake-pi"],
      });
      await judgeRunner.runContainerReadonly({
        gradingId: "gr-judge-path",
        ledgerId: "l-1",
        sandboxId: "sb-judge-path",
        prompt: "{}",
        environment: ociEnv,
        deliveryFiles: [{ path: "answer.md", bytes: Buffer.from("hello\n") }],
        graderMaterials: [],
      });

      const checksRunner = new PiJudgeRunner({
        selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: checksMem }),
      });
      await checksRunner.runVerificationChecks({
        gradingId: "gr-checks-path",
        ledgerId: "l-1",
        sandboxId: "sb-checks-path",
        environment: ociEnv,
        commands: [{ id: "echo", argv: ["echo", "ok"] }],
        deliveryFiles: [{ path: "index.js", bytes: Buffer.from("console.log(1);\n") }],
      });
    });

    assert.ok(judgeDeliveryHostPath.startsWith(`${piJudgeParent}/judge-`), `got ${judgeDeliveryHostPath}`);
    assert.ok(checksWorkspaceHostPath.startsWith(`${piJudgeParent}/checks-`), `got ${checksWorkspaceHostPath}`);
    assert.equal(lstatSync(piJudgeParent).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(piJudgeParent), [], "judge-* and checks-* staging dirs must be cleaned up");

    // 3. Real composeWork(store).v2Driver wiring on grounds.host/v1 places workspaces under <customRoot>/workspaces/v2
    const v2Parent = join(customRoot, "workspaces", "v2");
    const fakeBinDir = join(scratch, "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakePiBin = join(fakeBinDir, "pi");
    writeFileSync(
      fakePiBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'composed-host', content: [{ type: 'text', text: 'composed-ok' }] } }));
`,
      { mode: 0o755 },
    );
    chmodSync(fakePiBin, 0o755);

    const hostEnvRes = await app.environments.publishHost({
      requestId: "env-v2-composed-host",
      name: "composed-host",
      expectedSeq: 0,
    });
    assert.ok(hostEnvRes.ok);
    const agRes = await app.agents.publish({ requestId: "ag-v2-ret", name: "pi-ret", provider: "pi", expectedSeq: 0 });
    assert.ok(agRes.ok);
    const hostTaskRes = await app.tasks.createTask({
      requestId: "task-v2-composed-host",
      kind: "working",
      summary: "Verify real composition v2Driver wiring",
      criteria: [{ statement: "ok" }],
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      environmentDefinitionId: hostEnvRes.value.environmentId,
    });
    assert.ok(hostTaskRes.ok);
    const composedKeepRun = await app.exec.startRun({
      requestId: "run-composed-keep",
      taskDefinitionId: hostTaskRes.value.taskId,
      workerMode: "managed",
      retention: "keep",
      agent: { definitionId: agRes.value.agentId, revisionId: agRes.value.revisionId, repositoryPath: scratch },
    });
    assert.ok(composedKeepRun.ok);

    const prevPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${fakeBinDir}:${prevPath}`;
      const composedRes = await withDataRoot(customRoot, () =>
        app.v2Driver.run({ runId: composedKeepRun.value.runId, policy: "host" }),
      );
      if (!composedRes.ok) throw new Error(composedRes.error.message);
      assert.equal(composedRes.value.status, "delivered");
    } finally {
      process.env.PATH = prevPath;
    }

    const composedSb = await units.run("read", r => r.sandboxes.listByOwner({ type: "task_run", id: composedKeepRun.value.runId }));
    assert.equal(composedSb.length, 1);
    const composedWsRef = composedSb[0]!.workspace?.ref ?? "";
    assert.ok(composedWsRef.startsWith(`${v2Parent}/run-`), `expected composition v2Driver under ${v2Parent}, got ${composedWsRef}`);
    assert.equal(existsSync(composedWsRef), true, "keep retention must preserve composition-owned v2 workspace");
    assert.equal(lstatSync(v2Parent).mode & 0o777, 0o700);

    // 4. SandboxV2TaskRunner release cleanup (normal completion, prepareContainerPi failure, and caller-owned dir preservation)
    const envRes = await app.environments.publishOci({
      requestId: "env-v2-ret",
      name: "node22-ret",
      image: "node:22-alpine",
      network: { mode: "disabled" },
      expectedSeq: 0,
    });
    assert.ok(envRes.ok);
    const taskRes = await app.tasks.createTask({
      requestId: "task-v2-ret",
      kind: "working",
      summary: "Retention check",
      criteria: [{ statement: "ok" }],
      outputs: [{ key: "answer", required: true, capture: "final-message" }],
      environmentDefinitionId: envRes.value.environmentId,
    });
    assert.ok(taskRes.ok);

    const sharedMem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    const sharedOrigEnsure = sharedMem.ensureUp.bind(sharedMem);
    const sharedOrigStart = sharedMem.startJob.bind(sharedMem);
    let currentLabel = "";
    let currentMountedWs = "";
    sharedMem.ensureUp = async (owner, spec) => {
      currentMountedWs = spec.mounts.find(m => m.guestPath === "/workspace")?.hostPath ?? "";
      return sharedOrigEnsure(owner, spec);
    };
    sharedMem.startJob = async (owner, inst, spec) => {
      const job = await sharedOrigStart(owner, inst, spec);
      sharedMem.appendJobLog(
        owner,
        inst,
        job.jobId,
        JSON.stringify({ type: "message_end", message: { role: "assistant", model: "m", content: [{ type: "text", text: `ok-${currentLabel}` }] } }) + "\n",
        "stdout",
      );
      sharedMem.completeJob(owner, inst, job.jobId, 0);
      return job;
    };
    const memRouter = new RuntimeRouter([{ backend: "microsandbox", runtime: sharedMem, probe: async () => ({ available: true }) }]);
    const ledgerId = async () => (await store.inspect()).database_id;
    const sharedCtx = {
      units,
      hash: (text: string) => createHash("sha256").update(text).digest("hex"),
      now: () => new Date().toISOString(),
      newId: () => `id-${currentLabel}-${Math.random().toString(36).slice(2, 8)}`,
    };
    const sharedLifecycle = new SandboxLifecycle({ ...sharedCtx, runtime: new DevcontainerRuntime(), router: memRouter, ledgerId });
    const sharedWorkers = new ManagedWorkers({ ...sharedCtx, lifecycle: sharedLifecycle });
    const sharedRunner = new SandboxV2TaskRunner({
      units,
      workers: sharedWorkers,
      router: memRouter,
      providers: commandLineProviders,
      ledgerId,
      now: sharedCtx.now,
      newId: sharedCtx.newId,
      workspaceStagingRoot: () => ensureManagedSubdir(dataLayout().root, "workspaces", "v2"),
    });

    const runRetentionCase = async (label: string, retention: "keep" | "release", explicitDir?: string) => {
      currentLabel = label;
      currentMountedWs = "";
      const started = await app.exec.startRun({
        requestId: `run-${label}`,
        taskDefinitionId: taskRes.value.taskId,
        workerMode: "managed",
        retention,
        agent: { definitionId: agRes.value.agentId, revisionId: agRes.value.revisionId, repositoryPath: scratch },
      });
      assert.ok(started.ok);
      const res = await withDataRoot(customRoot, () =>
        sharedRunner.run({
          runId: started.value.runId,
          policy: "microsandbox",
          ...(explicitDir ? { workspaceHostDir: explicitDir } : {}),
        }),
      );
      assert.equal(res.ok, true, res.ok ? "" : res.error.message);
      return currentMountedWs;
    };

    const beforeRelease = readdirSync(v2Parent).sort();
    const releasedWs = await runRetentionCase("release", "release");
    assert.ok(releasedWs.startsWith(`${v2Parent}/run-`), `got ${releasedWs}`);
    assert.equal(existsSync(releasedWs), false, "release retention must remove owned v2 workspace");
    assert.deepEqual(readdirSync(v2Parent).sort(), beforeRelease);

    const callerDir = join(scratch, "caller-owned-ws");
    mkdirSync(callerDir, { recursive: true });
    const callerWs = await runRetentionCase("caller", "release", callerDir);
    assert.equal(callerWs, callerDir);
    assert.equal(existsSync(callerDir), true, "caller-owned workspaceHostDir must never be deleted on release");

    // 5. Release-mode workspace must NOT leak if prepareContainerPi throws (e.g., symlink at cache/pi-agent)
    const failingPrepRun = await app.exec.startRun({
      requestId: "run-prep-fail",
      taskDefinitionId: taskRes.value.taskId,
      workerMode: "managed",
      retention: "release",
      agent: { definitionId: agRes.value.agentId, revisionId: agRes.value.revisionId, repositoryPath: scratch },
    });
    assert.ok(failingPrepRun.ok);
    const throwingRunner = new SandboxV2TaskRunner({
      units,
      workers: sharedWorkers,
      router: memRouter,
      providers: commandLineProviders,
      ledgerId,
      now: sharedCtx.now,
      newId: sharedCtx.newId,
      workspaceStagingRoot: () => ensureManagedSubdir(dataLayout().root, "workspaces", "v2"),
      prepareContainerPi: () => {
        throw new Error("simulated pi prep symlink rejection");
      },
    });
    await assert.rejects(
      () => withDataRoot(customRoot, () => throwingRunner.run({ runId: failingPrepRun.value.runId, policy: "microsandbox" })),
      /simulated pi prep symlink rejection/,
    );
    assert.deepEqual(
      readdirSync(v2Parent).sort(),
      beforeRelease,
      "release-mode workspace must be cleaned up when prepareContainerPi throws",
    );
  } finally {
    await close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
