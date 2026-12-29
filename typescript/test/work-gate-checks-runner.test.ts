// Runtime, isolation, bounds, timeout, abort, and archive-ref regression tests
// for PiJudgeRunner.runVerificationChecks and GitTagArchive.inspect.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { OciEnvironmentContent } from "../src/work/domain/index.js";
import type { JobLaunchSpec, LogChunk, RuntimeOwner, SandboxLaunchSpec } from "../src/work/ports/index.js";
import { decodeReceipt, GitTagArchive } from "../src/work/adapters/git/tag-archive.js";
import { PiJudgeRunner } from "../src/work/adapters/providers/pi-judge-runner.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

let prevDataHome: string | undefined;
let isolatedDataHome: string | undefined;
before(() => {
  prevDataHome = process.env.GROUNDS_DATA_HOME;
  isolatedDataHome = mkdtempSync(join(tmpdir(), "grounds-gate-checks-home-"));
  process.env.GROUNDS_DATA_HOME = isolatedDataHome;
});
after(() => {
  if (prevDataHome === undefined) delete process.env.GROUNDS_DATA_HOME;
  else process.env.GROUNDS_DATA_HOME = prevDataHome;
  if (isolatedDataHome) rmSync(isolatedDataHome, { recursive: true, force: true });
});

const BASE_ENV_WITH_SECRETS: OciEnvironmentContent = {
  format: "grounds.oci/v1",
  image: "node:22-alpine",
  cpus: 2,
  memoryMib: 1024,
  network: { mode: "allowlist", allowHosts: ["api.openai.com"] },
  secretSlots: [
    { name: "openai", envVar: "OPENAI_API_KEY", allowedHosts: ["api.openai.com"] },
  ],
};

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "Check Author",
    GIT_AUTHOR_EMAIL: "check-author@example.com",
    GIT_COMMITTER_NAME: "Check Committer",
    GIT_COMMITTER_EMAIL: "check-committer@example.com",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...extra,
  };
}

function walkFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = rel ? `${rel}/${entry.name}` : entry.name;
    out.push(p);
    if (entry.isDirectory()) {
      out.push(...walkFiles(join(dir, entry.name), p));
    }
  }
  return out;
}

async function createArchivedRepo(
  baseDir: string,
  name: string,
  commits: readonly { files: Record<string, string>; message: string; archiveAs?: string }[],
): Promise<{
  remoteDir: string;
  repoDir: string;
  commits: Array<{ sha: string; receipt?: string; deliveryId?: string }>;
}> {
  const remoteDir = join(baseDir, `${name}-remote.git`);
  const repoDir = join(baseDir, `${name}-work`);
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  const env = gitEnv();
  execFileSync("git", ["init", "--bare", "-q", remoteDir], { env });
  execFileSync("git", ["init", "-q", repoDir], { env });
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", remoteDir], { env });

  const archive = new GitTagArchive();
  const results: Array<{ sha: string; receipt?: string; deliveryId?: string }> = [];
  for (const c of commits) {
    for (const [relPath, content] of Object.entries(c.files)) {
      const full = join(repoDir, relPath);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    execFileSync("git", ["-C", repoDir, "add", "-A"], { env });
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", c.message], { env });
    const sha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", env }).trim();
    if (c.archiveAs) {
      const archived = await archive.archive({
        repositoryPath: repoDir,
        remote: "origin",
        deliveryId: c.archiveAs,
        commit: sha,
      });
      assert.equal(archived.status, "confirmed", archived.status === "confirmed" ? "" : archived.reason);
      results.push({ sha, receipt: archived.receipt, deliveryId: c.archiveAs });
    } else {
      results.push({ sha });
    }
  }
  return { remoteDir, repoDir, commits: results };
}

test("single coding candidate exports directly into /workspace, strips secrets/egress/Pi config, runs commands in order, and cleans up", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grounds-checks-single-")));
  try {
    const secretCommitMsg = "CONFIDENTIAL_COMMIT_MESSAGE_999";
    const { commits } = await createArchivedRepo(root, "app", [
      {
        files: {
          "package.json": '{"name":"demo"}\n',
          "sub/test.js": "console.log('ok');\n",
        },
        message: secretCommitMsg,
        archiveAs: "d-check-single-1",
      },
    ]);
    const refRepo = await createArchivedRepo(root, "spec", [
      { files: { "contract.md": "spec-v1\n" }, message: "spec commit" },
    ]);
    const c1 = commits[0]!;

    const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    let capturedSelectedEnv: OciEnvironmentContent | undefined;
    let capturedLaunchSpec: SandboxLaunchSpec | undefined;
    let capturedOwner: RuntimeOwner | undefined;
    let workspaceWalk: string[] = [];
    let workspacePkg = "";
    let artifactsWalk: string[] = [];
    let artifactBody = "";
    let materialsWalk: string[] = [];
    let materialBody = "";
    let stagedWorkspacePath = "";
    const startedJobs: JobLaunchSpec[] = [];
    let destroyedInstances = 0;

    const origEnsureUp = mem.ensureUp.bind(mem);
    mem.ensureUp = async (owner, spec) => {
      capturedOwner = owner;
      capturedLaunchSpec = spec;
      const wsMount = spec.mounts.find(m => m.guestPath === "/workspace");
      assert.ok(wsMount && wsMount.mode === "rw", "expected rw /workspace mount");
      stagedWorkspacePath = wsMount.hostPath;
      workspaceWalk = walkFiles(wsMount.hostPath);
      workspacePkg = readFileSync(join(wsMount.hostPath, "package.json"), "utf8");

      const artMount = spec.mounts.find(m => m.guestPath === "/grounds-artifacts");
      assert.ok(artMount && artMount.mode === "ro", "expected ro /grounds-artifacts mount for extra deliveryFiles");
      artifactsWalk = walkFiles(artMount.hostPath);
      artifactBody = readFileSync(join(artMount.hostPath, "package.json"), "utf8");

      const matMount = spec.mounts.find(m => m.guestPath === "/grounds-materials");
      assert.ok(matMount && matMount.mode === "ro", "expected ro /grounds-materials mount");
      materialsWalk = walkFiles(matMount.hostPath);
      materialBody = readFileSync(join(matMount.hostPath, "ref-spec", "contract.md"), "utf8");

      return origEnsureUp(owner, spec);
    };

    const origStartJob = mem.startJob.bind(mem);
    mem.startJob = async (owner, instanceId, spec) => {
      startedJobs.push(spec);
      const started = await origStartJob(owner, instanceId, spec);
      if (startedJobs.length === 1) {
        mem.appendJobLog(owner, instanceId, started.jobId, "lint failed\n", "stderr");
        mem.completeJob(owner, instanceId, started.jobId, 1);
      } else {
        mem.appendJobLog(owner, instanceId, started.jobId, "tests passed\n", "stdout");
        mem.completeJob(owner, instanceId, started.jobId, 0);
      }
      return started;
    };

    const origDestroy = mem.destroy.bind(mem);
    mem.destroy = async (owner, instanceId) => {
      destroyedInstances++;
      return origDestroy(owner, instanceId);
    };

    const runner = new PiJudgeRunner({
      archive: new GitTagArchive(),
      env: { OPENAI_API_KEY: "sk-must-never-leak" },
      selectRuntime: async env => {
        capturedSelectedEnv = env;
        return { backend: "microsandbox", isolation: "microvm", runtime: mem };
      },
    });

    const result = await runner.runVerificationChecks({
      gradingId: "gr-checks-1",
      ledgerId: "ledger-checks",
      sandboxId: "sb-checks-1",
      environment: BASE_ENV_WITH_SECRETS,
      commands: [
        { id: "lint", argv: ["npm", "run", "lint"] },
        { id: "unit", argv: ["node", "test.js"], workdir: "sub", timeoutMs: 30_000 },
      ],
      deliveryCandidates: [
        { id: c1.deliveryId!, subdir: "candidate-1", commit: c1.sha, receipt: c1.receipt! },
      ],
      // Deliberately collide filename with workspace package.json to prove /workspace is never overwritten
      deliveryFiles: [
        { path: "package.json", bytes: Buffer.from('{"artifact":true}\n', "utf8") },
      ],
      materialRepositories: [
        { name: "ref-spec", repository: refRepo.repoDir, commit: refRepo.commits[0]!.sha },
      ],
    });

    assert.equal(result.runtimeBackend, "microsandbox");
    assert.equal(result.containerIsolation, "microvm");
    assert.equal(result.aborted, undefined);
    assert.deepEqual(capturedOwner, { ledgerId: "ledger-checks", sandboxId: "sb-checks-1" });

    // Environment & container security assertions
    assert.ok(capturedSelectedEnv);
    assert.deepEqual(capturedSelectedEnv.network, { mode: "disabled" });
    assert.equal("secretSlots" in capturedSelectedEnv, false, "secretSlots must be stripped");
    assert.ok(capturedLaunchSpec);
    assert.equal(capturedLaunchSpec.secrets, undefined, "no secrets may be passed to check container");
    assert.equal(capturedLaunchSpec.allowHostLoopback, undefined, "allowHostLoopback must never be enabled");
    assert.equal(capturedLaunchSpec.env, undefined, "Pi Judge host env/credentials must not enter check container");
    assert.ok(
      !capturedLaunchSpec.mounts.some(m => m.guestPath.includes("pi")),
      "Pi config or bundle must never be mounted into check container",
    );

    // Single coding candidate layout assertions (no .git, no candidate-1/ nesting, no overwrite from deliveryFiles)
    assert.ok(workspaceWalk.includes("package.json"));
    assert.ok(workspaceWalk.includes("sub/test.js"));
    assert.ok(!workspaceWalk.some(p => p.startsWith("candidate-1")), "single candidate must export directly into /workspace");
    assert.ok(!workspaceWalk.some(p => p === ".git" || p.startsWith(".git/") || p.includes("/.git")));
    assert.equal(workspacePkg, '{"name":"demo"}\n', "extra deliveryFiles must not overwrite /workspace");
    assert.ok(artifactsWalk.includes("package.json"));
    assert.equal(artifactBody, '{"artifact":true}\n');
    assert.ok(!materialsWalk.some(p => p === ".git" || p.includes("/.git")));
    assert.equal(materialBody, "spec-v1\n");

    // Sequential command execution (non-zero trustworthy exit continues to remaining commands)
    assert.equal(startedJobs.length, 2);
    assert.equal(startedJobs[0]!.cwd, "/workspace");
    assert.deepEqual(startedJobs[0]!.argv, ["npm", "run", "lint"]);
    assert.equal(startedJobs[0]!.mode, "headless");
    assert.equal(startedJobs[1]!.cwd, "/workspace/sub");
    assert.deepEqual(startedJobs[1]!.argv, ["node", "test.js"]);
    assert.equal(startedJobs[1]!.timeoutMs, 30_000);

    assert.equal(result.results.length, 2);
    assert.equal(result.results[0]!.id, "lint");
    assert.equal(result.results[0]!.exitCode, 1);
    assert.equal(result.results[0]!.timedOut, false);
    assert.equal(result.results[0]!.infraError, undefined);
    assert.ok(Buffer.from(result.results[0]!.stderr).toString("utf8").includes("lint failed"));
    assert.equal(result.results[1]!.id, "unit");
    assert.equal(result.results[1]!.workdir, "sub");
    assert.equal(result.results[1]!.exitCode, 0);
    assert.equal(result.results[1]!.timedOut, false);
    assert.ok(Buffer.from(result.results[1]!.stdout).toString("utf8").includes("tests passed"));

    // Guaranteed cleanup in finally
    assert.equal(destroyedInstances, 1);
    assert.equal(await mem.observe(capturedOwner!), null);
    assert.equal(existsSync(stagedWorkspacePath), false, "staging directory must be removed in finally");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Docker-style timeout (timedOut: true with exitCode: 137) omits exitCode and stops subsequent commands immediately", async () => {
  const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "docker" } });
  const executedArgvs: Array<readonly string[]> = [];

  const origStartJob = mem.startJob.bind(mem);
  mem.startJob = async (owner, instanceId, spec) => {
    executedArgvs.push(spec.argv);
    const started = await origStartJob(owner, instanceId, spec);
    mem.appendJobLog(owner, instanceId, started.jobId, "partial output before kill\n", "stdout");
    // Simulate Docker returning exitCode 137 alongside timedOut: true
    mem.completeJob(owner, instanceId, started.jobId, 137);
    const stored = mem.inspectStoredJob(owner, instanceId, started.jobId);
    (stored as { observation: unknown }).observation = {
      ...stored.observation,
      state: "failed",
      exitCode: 137,
      timedOut: true,
    };
    return started;
  };

  const runner = new PiJudgeRunner({
    selectRuntime: async () => ({ backend: "docker", isolation: "shared-kernel", runtime: mem }),
  });

  const result = await runner.runVerificationChecks({
    gradingId: "gr-docker-timeout",
    ledgerId: "ledger-t",
    sandboxId: "sb-docker-timeout",
    environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
    commands: [
      { id: "slow-check", argv: ["sh", "-c", "sleep 999"], timeoutMs: 5_000 },
      { id: "must-not-run", argv: ["echo", "after-timeout"] },
    ],
    deliveryFiles: [{ path: "index.js", bytes: Buffer.from("export {};\n", "utf8") }],
  });

  assert.equal(result.runtimeBackend, "docker");
  assert.equal(result.containerIsolation, "shared-kernel");
  assert.equal(executedArgvs.length, 1, "subsequent commands must not run after timeout");
  assert.equal(result.results.length, 1);

  const outcome = result.results[0]!;
  assert.equal(outcome.id, "slow-check");
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.exitCode, undefined, "timed-out command must never report exitCode 137");
  assert.equal("exitCode" in outcome, false, "exitCode property must be omitted on timeout");
  assert.equal(outcome.infraError, undefined);
  assert.ok(Buffer.from(outcome.stdout).toString("utf8").includes("partial output before kill"));
});

test("stdout exceeding 4 MiB is capped at 4 MiB with stdoutComplete === false and accurate stdoutObservedBytes", async () => {
  const FOUR_MIB = 4 * 1024 * 1024;
  const CHUNK_SIZE = 512 * 1024; // 512 KiB
  const NUM_CHUNKS = 10; // 5 MiB total
  const expectedObserved = CHUNK_SIZE * NUM_CHUNKS;

  const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
  const origStartJob = mem.startJob.bind(mem);
  mem.startJob = async (owner, instanceId, spec) => {
    const started = await origStartJob(owner, instanceId, spec);
    mem.completeJob(owner, instanceId, started.jobId, 0);
    return started;
  };
  mem.streamLogs = async function* (_owner, _instanceId, jobId): AsyncIterable<LogChunk> {
    const payload = new Uint8Array(CHUNK_SIZE).fill(0x61); // 'a'
    for (let i = 0; i < NUM_CHUNKS; i++) {
      yield { cursor: `${jobId}:out:${i}`, timestamp: Date.now(), source: "stdout", data: payload };
    }
    yield {
      cursor: `${jobId}:err:0`,
      timestamp: Date.now(),
      source: "stderr",
      data: new TextEncoder().encode("small stderr\n"),
    };
  };

  const runner = new PiJudgeRunner({
    selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
  });

  const result = await runner.runVerificationChecks({
    gradingId: "gr-huge-out",
    ledgerId: "ledger-out",
    sandboxId: "sb-huge-out",
    environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
    commands: [{ id: "noisy", argv: ["yes"] }],
    deliveryFiles: [],
  });

  assert.equal(result.results.length, 1);
  const outcome = result.results[0]!;
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.stdout.byteLength, FOUR_MIB, "stored stdout must be capped at 4 MiB");
  assert.equal(outcome.stdoutObservedBytes, expectedObserved, "observed bytes must count all streamed bytes");
  assert.equal(outcome.stdoutComplete, false, "stdoutComplete must be false once cap is exceeded");
  assert.equal(Buffer.from(outcome.stderr).toString("utf8"), "small stderr\n");
  assert.equal(outcome.stderrObservedBytes, Buffer.byteLength("small stderr\n"));
  assert.equal(outcome.stderrComplete, true);
});

test("hanging streamLogs is terminated promptly by cmd.timeoutMs and by AbortSignal with killJob and destroy", async () => {
  // 1. Hard timeout terminates hanging streamLogs
  {
    const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    let killCalls = 0;
    let destroyCalls = 0;
    let stagedPath = "";
    let startedCount = 0;

    const origEnsureUp = mem.ensureUp.bind(mem);
    mem.ensureUp = async (owner, spec) => {
      stagedPath = spec.mounts.find(m => m.guestPath === "/workspace")!.hostPath;
      return origEnsureUp(owner, spec);
    };
    const origStartJob = mem.startJob.bind(mem);
    mem.startJob = async (owner, instanceId, spec) => {
      startedCount++;
      return origStartJob(owner, instanceId, spec);
    };
    const origKillJob = mem.killJob.bind(mem);
    mem.killJob = async (owner, instanceId, jobId) => {
      killCalls++;
      return origKillJob(owner, instanceId, jobId);
    };
    const origDestroy = mem.destroy.bind(mem);
    mem.destroy = async (owner, instanceId) => {
      destroyCalls++;
      return origDestroy(owner, instanceId);
    };
    mem.streamLogs = async function* (): AsyncIterable<LogChunk> {
      await new Promise(() => {}); // hang forever
    };

    const runner = new PiJudgeRunner({
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
    });

    const t0 = Date.now();
    const res = await runner.runVerificationChecks({
      gradingId: "gr-hang-timeout",
      ledgerId: "l-hang",
      sandboxId: "sb-hang-timeout",
      environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
      commands: [
        { id: "hang-1", argv: ["sleep", "9999"], timeoutMs: 80 },
        { id: "never-2", argv: ["echo", "never"] },
      ],
      deliveryFiles: [],
    });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 3000, `expected prompt timeout in <3000ms, took ${elapsed}ms`);
    assert.equal(startedCount, 1, "must not launch subsequent commands after timeout");
    assert.equal(killCalls, 1, "timeout must call killJob");
    assert.equal(destroyCalls, 1, "timeout must destroy container in finally");
    assert.equal(existsSync(stagedPath), false, "staging dir must be cleaned up");
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0]!.timedOut, true);
    assert.equal(res.results[0]!.exitCode, undefined);
    assert.equal("exitCode" in res.results[0]!, false);
  }

  // 2. AbortSignal terminates hanging streamLogs
  {
    const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    let killCalls = 0;
    let destroyCalls = 0;
    let stagedPath = "";
    let startedCount = 0;

    const origEnsureUp = mem.ensureUp.bind(mem);
    mem.ensureUp = async (owner, spec) => {
      stagedPath = spec.mounts.find(m => m.guestPath === "/workspace")!.hostPath;
      return origEnsureUp(owner, spec);
    };
    const origStartJob = mem.startJob.bind(mem);
    mem.startJob = async (owner, instanceId, spec) => {
      startedCount++;
      return origStartJob(owner, instanceId, spec);
    };
    const origKillJob = mem.killJob.bind(mem);
    mem.killJob = async (owner, instanceId, jobId) => {
      killCalls++;
      return origKillJob(owner, instanceId, jobId);
    };
    const origDestroy = mem.destroy.bind(mem);
    mem.destroy = async (owner, instanceId) => {
      destroyCalls++;
      return origDestroy(owner, instanceId);
    };
    mem.streamLogs = async function* (): AsyncIterable<LogChunk> {
      await new Promise(() => {}); // hang forever
    };

    const runner = new PiJudgeRunner({
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort("user-stop"), 80);

    const t0 = Date.now();
    const res = await runner.runVerificationChecks({
      gradingId: "gr-hang-abort",
      ledgerId: "l-hang",
      sandboxId: "sb-hang-abort",
      environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
      commands: [
        { id: "hang-abort-1", argv: ["sleep", "9999"], timeoutMs: 30_000 },
        { id: "never-abort-2", argv: ["echo", "never"] },
      ],
      deliveryFiles: [],
      signal: ac.signal,
    });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 3000, `expected prompt abort in <3000ms, took ${elapsed}ms`);
    assert.equal(res.aborted, true);
    assert.equal(startedCount, 1);
    assert.equal(killCalls, 1, "abort must call killJob");
    assert.equal(destroyCalls, 1, "abort must destroy container in finally");
    assert.equal(existsSync(stagedPath), false, "staging dir must be cleaned up");
  }
});

test("runtimePolicy: 'host' and host runtime selections are rejected before launching anything", async () => {
  let selectCalls = 0;
  let ensureUpCalls = 0;
  const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
  const origEnsureUp = mem.ensureUp.bind(mem);
  mem.ensureUp = async (owner, spec) => {
    ensureUpCalls++;
    return origEnsureUp(owner, spec);
  };

  // 1. Explicit runtimePolicy: "host" fails before selectRuntime is even called
  const runnerPolicy = new PiJudgeRunner({
    selectRuntime: async () => {
      selectCalls++;
      return { backend: "microsandbox", isolation: "microvm", runtime: mem };
    },
  });
  await assert.rejects(
    () =>
      runnerPolicy.runVerificationChecks({
        gradingId: "gr-host-policy",
        ledgerId: "l-host",
        sandboxId: "sb-host",
        environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
        runtimePolicy: "host",
        commands: [{ id: "c1", argv: ["echo", "hi"] }],
        deliveryFiles: [],
      }),
    /deterministic verification checks cannot run on host runtime/,
  );
  assert.equal(selectCalls, 0, "selectRuntime must not be invoked when runtimePolicy is host");
  assert.equal(ensureUpCalls, 0);

  // 2. Runtime selector returning backend: "host" or isolation: "host" is rejected before ensureUp
  const runnerSelectedHost = new PiJudgeRunner({
    selectRuntime: async () => ({ backend: "host", isolation: "host", runtime: mem }),
  });
  await assert.rejects(
    () =>
      runnerSelectedHost.runVerificationChecks({
        gradingId: "gr-host-selected",
        ledgerId: "l-host",
        sandboxId: "sb-host-2",
        environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
        runtimePolicy: "auto",
        commands: [{ id: "c1", argv: ["echo", "hi"] }],
        deliveryFiles: [],
      }),
    /deterministic verification checks cannot run on host runtime/,
  );
  assert.equal(ensureUpCalls, 0, "ensureUp must never be called when host runtime is selected");
});

test("multi-candidate isolation, working task layout, and VM crash (state: lost) infraError handling", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grounds-checks-multi-")));
  try {
    const repoA = await createArchivedRepo(root, "cand-a", [
      { files: { "a.txt": "alpha\n" }, message: "a", archiveAs: "d-mc-1" },
    ]);
    const repoB = await createArchivedRepo(root, "cand-b", [
      { files: { "b.txt": "beta\n" }, message: "b", archiveAs: "d-mc-2" },
    ]);

    const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    let wsWalk: string[] = [];
    let artWalk: string[] = [];
    const startedCommands: Array<readonly string[]> = [];

    const origEnsureUp = mem.ensureUp.bind(mem);
    mem.ensureUp = async (owner, spec) => {
      wsWalk = walkFiles(spec.mounts.find(m => m.guestPath === "/workspace")!.hostPath);
      artWalk = walkFiles(spec.mounts.find(m => m.guestPath === "/grounds-artifacts")!.hostPath);
      return origEnsureUp(owner, spec);
    };
    const origStartJob = mem.startJob.bind(mem);
    mem.startJob = async (owner, instanceId, spec) => {
      startedCommands.push(spec.argv);
      const started = await origStartJob(owner, instanceId, spec);
      // Simulate VM crash -> job observation state: "lost", exitCode: undefined
      mem.simulateVmCrash(owner);
      return started;
    };

    const runner = new PiJudgeRunner({
      archive: new GitTagArchive(),
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
    });

    const multiRes = await runner.runVerificationChecks({
      gradingId: "gr-multi-lost",
      ledgerId: "l-multi",
      sandboxId: "sb-multi",
      environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
      commands: [
        { id: "c1", argv: ["check-1"] },
        { id: "c2", argv: ["check-2"] },
      ],
      deliveryCandidates: [
        { id: repoA.commits[0]!.deliveryId!, commit: repoA.commits[0]!.sha, receipt: repoA.commits[0]!.receipt! },
        { id: repoB.commits[0]!.deliveryId!, commit: repoB.commits[0]!.sha, receipt: repoB.commits[0]!.receipt! },
      ],
      deliveryFiles: [{ path: "notes.txt", bytes: Buffer.from("extra\n", "utf8") }],
    });

    assert.ok(wsWalk.includes("candidate-1/a.txt"));
    assert.ok(wsWalk.includes("candidate-2/b.txt"));
    assert.ok(artWalk.includes("notes.txt"));
    assert.equal(startedCommands.length, 1, "must stop after infraError");
    assert.equal(multiRes.results.length, 1);
    assert.equal(multiRes.results[0]!.timedOut, false);
    assert.equal(multiRes.results[0]!.exitCode, undefined);
    assert.match(multiRes.results[0]!.infraError ?? "", /terminated unexpectedly/i);

    // Working task (0 candidates) materializes deliveryFiles directly into /workspace
    const memWork = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    let workingWsWalk: string[] = [];
    let hasArtifacts = false;
    const origWorkEnsureUp = memWork.ensureUp.bind(memWork);
    memWork.ensureUp = async (owner, spec) => {
      workingWsWalk = walkFiles(spec.mounts.find(m => m.guestPath === "/workspace")!.hostPath);
      hasArtifacts = spec.mounts.some(m => m.guestPath === "/grounds-artifacts");
      return origWorkEnsureUp(owner, spec);
    };
    const origWorkStartJob = memWork.startJob.bind(memWork);
    memWork.startJob = async (owner, instanceId, spec) => {
      const started = await origWorkStartJob(owner, instanceId, spec);
      memWork.completeJob(owner, instanceId, started.jobId, 0);
      return started;
    };

    const workRunner = new PiJudgeRunner({
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: memWork }),
    });
    const workRes = await workRunner.runVerificationChecks({
      gradingId: "gr-working",
      ledgerId: "l-work",
      sandboxId: "sb-work",
      environment: { format: "grounds.oci/v1", image: "node:22-alpine", network: { mode: "disabled" } },
      commands: [{ id: "validate", argv: ["test", "-f", "report.md"] }],
      deliveryFiles: [{ path: "report.md", bytes: Buffer.from("# Report\n", "utf8") }],
    });

    assert.ok(workingWsWalk.includes("report.md"));
    assert.equal(hasArtifacts, false, "working task puts deliveryFiles directly in /workspace without /grounds-artifacts");
    assert.equal(workRes.results.length, 1);
    assert.equal(workRes.results[0]!.exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GitTagArchive.inspect populates ref on ArchiveObservation when receipt decodes cleanly", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grounds-inspect-ref-")));
  try {
    const { repoDir, remoteDir, commits } = await createArchivedRepo(root, "ref-check", [
      { files: { "a.txt": "v1\n" }, message: "v1", archiveAs: "d-ref-1" },
      { files: { "a.txt": "v2\n" }, message: "v2" },
    ]);
    const c1 = commits[0]!;
    const c2 = commits[1]!;
    const expectedRef = decodeReceipt(c1.receipt!)!.ref;
    assert.equal(expectedRef, "refs/tags/grounds/deliveries/d-ref-1");

    const archive = new GitTagArchive();

    // 1. Intact observation includes ref
    const intact = await archive.inspect(repoDir, { id: c1.deliveryId!, receipt: c1.receipt! });
    assert.equal(intact.status, "intact");
    assert.equal(intact.ref, expectedRef);

    // 2. Moved tag observation still includes ref
    execFileSync("git", ["-C", repoDir, "push", "--force", "-q", remoteDir, `${c2.sha}:${expectedRef}`], { env: gitEnv() });
    const moved = await archive.inspect(repoDir, { id: c1.deliveryId!, receipt: c1.receipt! });
    assert.equal(moved.status, "ref-changed");
    assert.equal(moved.tag, "moved");
    assert.equal(moved.ref, expectedRef);

    // 3. Invalid / mismatched receipt leaves ref undefined
    const invalid = await archive.inspect(repoDir, { id: "wrong-id", receipt: c1.receipt! });
    assert.equal(invalid.status, "unavailable");
    assert.equal(invalid.ref, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
