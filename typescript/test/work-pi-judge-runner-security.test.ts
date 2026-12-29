// Focused security, blind-export, locking, and cancellation regression tests for PiJudgeRunner.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { OciEnvironmentContent } from "../src/work/domain/index.js";
import type { LogChunk, RuntimeOwner, SandboxLaunchSpec } from "../src/work/ports/index.js";
import { GitTagArchive } from "../src/work/adapters/git/tag-archive.js";
import { PiJudgeRunner } from "../src/work/adapters/providers/pi-judge-runner.js";
import { MemorySandboxRuntimeV2 } from "./helpers/memory-sandbox-runtime-v2.js";

let prevDataHome: string | undefined;
let isolatedDataHome: string | undefined;
before(() => {
  prevDataHome = process.env.GROUNDS_DATA_HOME;
  isolatedDataHome = mkdtempSync(join(tmpdir(), "grounds-pi-judge-sec-home-"));
  process.env.GROUNDS_DATA_HOME = isolatedDataHome;
});
after(() => {
  if (prevDataHome === undefined) delete process.env.GROUNDS_DATA_HOME;
  else process.env.GROUNDS_DATA_HOME = prevDataHome;
  if (isolatedDataHome) rmSync(isolatedDataHome, { recursive: true, force: true });
});

const DEFAULT_ENV: OciEnvironmentContent = {
  format: "grounds.oci/v1",
  image: "node:22-alpine",
  network: { mode: "disabled" },
};

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "Secret Author Name",
    GIT_AUTHOR_EMAIL: "secret-author@example.com",
    GIT_COMMITTER_NAME: "Secret Committer Name",
    GIT_COMMITTER_EMAIL: "secret-committer@example.com",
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

  // Plant a hook in the working repo's .git/hooks to ensure it never executes or leaks
  writeFileSync(join(repoDir, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho HOOK_EXECUTED >&2\nexit 1\n", { mode: 0o755 });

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

function makeInspectingRuntime(onEnsureUp: (owner: RuntimeOwner, spec: SandboxLaunchSpec) => void) {
  const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
  const origEnsureUp = mem.ensureUp.bind(mem);
  mem.ensureUp = async (owner, spec) => {
    onEnsureUp(owner, spec);
    return origEnsureUp(owner, spec);
  };
  const origStartJob = mem.startJob.bind(mem);
  mem.startJob = async (owner, instanceId, spec) => {
    const started = await origStartJob(owner, instanceId, spec);
    const verdict = JSON.stringify({ grade: { form: "category", category: "Pass" }, rationale: "ok" });
    mem.appendJobLog(
      owner,
      instanceId,
      started.jobId,
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: verdict } }) + "\n",
    );
    mem.completeJob(owner, instanceId, started.jobId, 0);
    return started;
  };
  return mem;
}

test("blind candidate checkout exports .git-free verified tree without commit messages even when repositoryPath is omitted", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grounds-pj-sec-blind-")));
  try {
    const secretMsg = "SECRET_COMMIT_MESSAGE_DO_NOT_LEAK_42";
    const { commits } = await createArchivedRepo(root, "cand", [
      {
        files: { "src/app.ts": "export const version = 1;\n", "README.md": "frozen-v1\n" },
        message: secretMsg,
        archiveAs: "d-blind-1",
      },
      {
        files: { "src/app.ts": "export const version = 2;\n", "UNRELEASED.txt": "must-not-appear\n" },
        message: "unreleased commit",
      },
    ]);
    const c1 = commits[0]!;

    let observedOwner: RuntimeOwner | undefined;
    let deliveryEntries: string[] = [];
    let appContent = "";
    let allContents = "";
    const mem = makeInspectingRuntime((owner, spec) => {
      observedOwner = owner;
      const deliveryMount = spec.mounts.find(m => m.guestPath === "/grounds-delivery");
      assert.ok(deliveryMount && deliveryMount.mode === "ro");
      deliveryEntries = walkFiles(deliveryMount.hostPath);
      appContent = readFileSync(join(deliveryMount.hostPath, "src", "app.ts"), "utf8");
      for (const rel of deliveryEntries) {
        const full = join(deliveryMount.hostPath, rel);
        try {
          allContents += readFileSync(full, "utf8");
        } catch {
          /* skip directories */
        }
      }
    });

    const runner = new PiJudgeRunner({
      archive: new GitTagArchive(),
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
      containerPiCommand: ({ prompt }) => ["fake-pi", prompt],
    });

    const result = await runner.runContainerReadonly({
      gradingId: "gr-blind-1",
      ledgerId: "ledger-sec",
      sandboxId: "canonical-sb-blind-1",
      prompt: "{}",
      environment: DEFAULT_ENV,
      deliveryFiles: [],
      // repositoryPath deliberately omitted: must fetch & verify solely from receipt.remote
      deliveryCandidate: {
        id: c1.deliveryId!,
        commit: c1.sha,
        receipt: c1.receipt!,
      },
      graderMaterials: [],
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(observedOwner, { ledgerId: "ledger-sec", sandboxId: "canonical-sb-blind-1" });
    assert.equal(appContent, "export const version = 1;\n");
    assert.ok(!deliveryEntries.includes("UNRELEASED.txt"), "newer commit file must not leak");
    assert.ok(
      !deliveryEntries.some(e => e === ".git" || e.startsWith(".git/") || e.includes("/.git")),
      `expected zero .git entries, found: ${deliveryEntries.join(", ")}`,
    );
    assert.ok(!allContents.includes(secretMsg), "commit message must never leak into exported tree");
    assert.ok(!allContents.includes("Secret Author Name"), "author metadata must never leak into exported tree");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tampered commit, mismatched delivery id, forged receipt, or moved remote tag is rejected before execution", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grounds-pj-sec-tamper-")));
  try {
    const { remoteDir, repoDir, commits } = await createArchivedRepo(root, "tamper", [
      { files: { "a.txt": "v1\n" }, message: "v1", archiveAs: "d-tamper-1" },
      { files: { "a.txt": "v2\n" }, message: "v2" },
    ]);
    const c1 = commits[0]!;
    const c2 = commits[1]!;

    let ensureUpCalls = 0;
    const mem = makeInspectingRuntime(() => {
      ensureUpCalls++;
    });
    const runner = new PiJudgeRunner({
      archive: new GitTagArchive(),
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
      containerPiCommand: ({ prompt }) => ["fake-pi", prompt],
    });

    // 1. Commit does not match receipt
    await assert.rejects(
      () =>
        runner.runContainerReadonly({
          gradingId: "gr-t1",
          ledgerId: "l-t",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [],
          deliveryCandidate: { id: c1.deliveryId!, repositoryPath: repoDir, commit: c2.sha, receipt: c1.receipt! },
          graderMaterials: [],
        }),
      /commit mismatch/i,
    );

    // 2. Delivery ID does not match receipt
    await assert.rejects(
      () =>
        runner.runContainerReadonly({
          gradingId: "gr-t2",
          ledgerId: "l-t",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [],
          deliveryCandidate: { id: "wrong-delivery-id", repositoryPath: repoDir, commit: c1.sha, receipt: c1.receipt! },
          graderMaterials: [],
        }),
      /delivery id mismatch/i,
    );

    // 3. Forged / non-v1 receipt
    await assert.rejects(
      () =>
        runner.runContainerReadonly({
          gradingId: "gr-t3",
          ledgerId: "l-t",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [],
          deliveryCandidate: { repositoryPath: repoDir, commit: c1.sha, receipt: `git:${c1.sha}` },
          graderMaterials: [],
        }),
      /invalid frozen delivery receipt/i,
    );

    // 4. Remote tag deleted & object pruned from bare remote when repositoryPath is omitted
    const env = gitEnv();
    execFileSync("git", ["-C", remoteDir, "update-ref", "-d", `refs/tags/grounds/deliveries/${c1.deliveryId!}`], { env });
    execFileSync("git", ["-C", remoteDir, "gc", "--prune=now", "--quiet"], { env });
    await assert.rejects(
      () =>
        runner.runContainerReadonly({
          gradingId: "gr-t4",
          ledgerId: "l-t",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [],
          deliveryCandidate: { id: c1.deliveryId!, commit: c1.sha, receipt: c1.receipt! },
          graderMaterials: [],
        }),
      /failed to verify and export frozen candidate/i,
    );

    assert.equal(ensureUpCalls, 0, "container must never be launched when candidate verification fails");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("path traversal in deliveryFiles, graderMaterials, and candidate subdir is rejected", async () => {
  let ensureUpCalls = 0;
  const mem = makeInspectingRuntime(() => {
    ensureUpCalls++;
  });
  const runner = new PiJudgeRunner({
    selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
    containerPiCommand: ({ prompt }) => ["fake-pi", prompt],
  });

  const maliciousPaths = ["../evil.txt", "/etc/passwd", "a/../../escape", "sub\\..\\escape", "bad\0name", ""];
  for (const badPath of maliciousPaths) {
    await assert.rejects(
      () =>
        runner.runContainerReadonly({
          gradingId: "gr-trav-d",
          ledgerId: "l-trav",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [{ path: badPath, bytes: Buffer.from("pwn", "utf8") }],
          graderMaterials: [],
        }),
      /invalid delivery file path/i,
      `expected deliveryFiles traversal "${badPath}" to be rejected`,
    );

    await assert.rejects(
      () =>
        runner.runContainerReadonly({
          gradingId: "gr-trav-g",
          ledgerId: "l-trav",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [],
          graderMaterials: [{ path: badPath, bytes: Buffer.from("pwn", "utf8") }],
        }),
      /invalid grader material path/i,
      `expected graderMaterials traversal "${badPath}" to be rejected`,
    );
  }

  // Also reject traversal in deliveryCandidates[].subdir
  for (const badSubdir of ["../escape", "/abs/dir", "a/../../b"]) {
    await assert.rejects(
      () =>
        runner.runContainerReadonly({
          gradingId: "gr-trav-sub",
          ledgerId: "l-trav",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [],
          deliveryCandidates: [{ subdir: badSubdir, commit: "0".repeat(40), receipt: "invalid" }],
          graderMaterials: [],
        }),
      /invalid candidate subdir path/i,
    );
  }

  assert.equal(ensureUpCalls, 0, "container must never launch on path traversal attempt");
});

test("multi-candidate deliveryCandidates and materialRepositories isolate directories without .git", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grounds-pj-sec-multi-")));
  try {
    const repoA = await createArchivedRepo(root, "cand-a", [
      { files: { "solution.txt": "candidate-one-body\n" }, message: "cand1 secret", archiveAs: "d-multi-1" },
    ]);
    const repoB = await createArchivedRepo(root, "cand-b", [
      { files: { "solution.txt": "candidate-two-body\n" }, message: "cand2 secret", archiveAs: "d-multi-2" },
    ]);
    const refRepo = await createArchivedRepo(root, "ref-mat", [
      { files: { "spec/rubric.md": "reference-spec-v1\n" }, message: "ref secret" },
    ]);

    let c1Body = "";
    let c2Body = "";
    let matBody = "";
    let deliveryWalk: string[] = [];
    let graderWalk: string[] = [];

    const mem = makeInspectingRuntime((_owner, spec) => {
      const deliveryMount = spec.mounts.find(m => m.guestPath === "/grounds-delivery")!;
      const graderMount = spec.mounts.find(m => m.guestPath === "/grounds-grader")!;
      deliveryWalk = walkFiles(deliveryMount.hostPath);
      graderWalk = walkFiles(graderMount.hostPath);
      c1Body = readFileSync(join(deliveryMount.hostPath, "candidate-1", "solution.txt"), "utf8");
      c2Body = readFileSync(join(deliveryMount.hostPath, "candidate-2", "solution.txt"), "utf8");
      matBody = readFileSync(join(graderMount.hostPath, "materials", "ref-docs", "spec", "rubric.md"), "utf8");
    });

    const runner = new PiJudgeRunner({
      archive: new GitTagArchive(),
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
      containerPiCommand: ({ prompt }) => ["fake-pi", prompt],
    });

    const res = await runner.runContainerReadonly({
      gradingId: "gr-multi-1",
      ledgerId: "l-multi",
      prompt: "{}",
      environment: DEFAULT_ENV,
      deliveryFiles: [],
      deliveryCandidates: [
        { id: repoA.commits[0]!.deliveryId!, subdir: "candidate-1", commit: repoA.commits[0]!.sha, receipt: repoA.commits[0]!.receipt! },
        { id: repoB.commits[0]!.deliveryId!, subdir: "candidate-2", commit: repoB.commits[0]!.sha, receipt: repoB.commits[0]!.receipt! },
      ],
      materialRepositories: [
        { name: "ref-docs", repository: refRepo.repoDir, commit: refRepo.commits[0]!.sha },
      ],
      graderMaterials: [{ path: "rubric.txt", bytes: Buffer.from("check both candidates", "utf8") }],
    });

    assert.equal(res.exitCode, 0);
    assert.equal(c1Body, "candidate-one-body\n");
    assert.equal(c2Body, "candidate-two-body\n");
    assert.equal(matBody, "reference-spec-v1\n");
    assert.ok(!deliveryWalk.some(p => p === ".git" || p.endsWith("/.git") || p.includes("/.git/")));
    assert.ok(!graderWalk.some(p => p === ".git" || p.endsWith("/.git") || p.includes("/.git/")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tryAcquireLock enforces cross-process mutual exclusion, idempotent release, and auto-unlocks after SIGKILL", async () => {
  const lockDir = realpathSync(mkdtempSync(join(tmpdir(), "grounds-pj-sec-lock-")));
  try {
    const runner = new PiJudgeRunner({ lockDir });
    const gradingId = "gr-lock/../weird:id";

    // 1. Same-process exclusion and idempotent release
    const h1 = runner.tryAcquireLock(gradingId);
    assert.ok(h1, "first lock acquisition must succeed");
    assert.equal(runner.tryAcquireLock(gradingId), null, "second acquisition while held must return null");
    h1.release();
    h1.release(); // idempotent double-release must not throw

    const h2 = runner.tryAcquireLock(gradingId);
    assert.ok(h2, "re-acquisition after release must succeed");
    h2.release();

    // 2. Cross-process exclusion + SIGKILL automatic kernel unlock
    const runnerModuleUrl = new URL("../src/work/adapters/providers/pi-judge-runner.js", import.meta.url).href;
    const isTsRuntime = import.meta.url.endsWith(".ts");
    const childCode = [
      `import { PiJudgeRunner } from ${JSON.stringify(runnerModuleUrl)};`,
      `const r = new PiJudgeRunner({ lockDir: ${JSON.stringify(lockDir)} });`,
      `const handle = r.tryAcquireLock(${JSON.stringify(gradingId)});`,
      `if (!handle) { process.stderr.write("LOCK_FAILED\\n"); process.exit(2); }`,
      `process.stdout.write("LOCKED\\n");`,
      `setInterval(() => {}, 10_000);`,
    ].join("\n");

    const childArgs = isTsRuntime
      ? ["--import", "tsx", "--input-type=module", "-e", childCode]
      : ["--input-type=module", "-e", childCode];
    const child = spawn(process.execPath, childArgs, { stdio: ["ignore", "pipe", "pipe"] });
    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        let err = "";
        child.stdout.on("data", chunk => {
          out += String(chunk);
          if (out.includes("LOCKED\n")) resolve();
        });
        child.stderr.on("data", chunk => {
          err += String(chunk);
        });
        child.once("error", reject);
        child.once("exit", code => reject(new Error(`child exited prematurely (${code}): ${err}`)));
      });

      // While child holds flock, parent MUST be excluded
      assert.equal(runner.tryAcquireLock(gradingId), null, "parent must not acquire lock held by live child process");

      // Kill child abruptly with SIGKILL (no JS cleanup runs)
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;

      // OS kernel releases flock immediately upon process termination
      const afterCrash = runner.tryAcquireLock(gradingId);
      assert.ok(afterCrash, "lock must automatically release when holder process dies via SIGKILL");
      afterCrash.release();
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
    }

    // 3. cleanupOrphan delegates to cleanupSandbox and defaults to false
    assert.equal(await runner.cleanupOrphan({ ledgerId: "l1", sandboxId: "sb1" }), false);
    const seenCleanup: Array<{ ledgerId: string; sandboxId: string; backend?: string }> = [];
    const runnerWithCleanup = new PiJudgeRunner({
      cleanupSandbox: async (owner, backend) => {
        seenCleanup.push({ ...owner, ...(backend ? { backend } : {}) });
        return true;
      },
    });
    assert.equal(
      await runnerWithCleanup.cleanupOrphan({ ledgerId: "l1", sandboxId: "sb1", runtimeBackend: "microsandbox" }),
      true,
    );
    assert.deepEqual(seenCleanup, [{ ledgerId: "l1", sandboxId: "sb1", backend: "microsandbox" }]);
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test("AbortSignal cancels a sleeping text-no-tools fake pi process and a stalled container-readonly run promptly", async () => {
  const binDir = mkdtempSync(join(tmpdir(), "grounds-pj-sec-abort-"));
  try {
    const sleepingPi = join(binDir, "sleep-pi.mjs");
    writeFileSync(
      sleepingPi,
      "setTimeout(() => { console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: 'late' } })); }, 30000);\n",
      "utf8",
    );
    chmodSync(sleepingPi, 0o755);

    const runner = new PiJudgeRunner({ piBinary: process.execPath, piPrefixArgs: [sleepingPi] });

    // 1. Pre-aborted signal rejects immediately
    const preAborted = new AbortController();
    preAborted.abort(new Error("already cancelled"));
    await assert.rejects(
      () => runner.runTextNoTools({ gradingId: "gr-pre-abort", prompt: "{}", signal: preAborted.signal }),
      /already cancelled/,
    );

    // 2. Mid-flight abort kills sleeping fake pi promptly
    const ac = new AbortController();
    const startMs = Date.now();
    setTimeout(() => ac.abort("user-cancelled"), 80);
    await assert.rejects(
      () => runner.runTextNoTools({ gradingId: "gr-abort-text", prompt: "{}", signal: ac.signal }),
      /user-cancelled/,
    );
    const elapsed = Date.now() - startMs;
    assert.ok(elapsed < 3000, `expected prompt abort in <3000ms, took ${elapsed}ms`);

    // 3. Mid-flight abort in container-readonly kills job, destroys container, and removes staging dir
    const mem = new MemorySandboxRuntimeV2({ descriptor: { backend: "microsandbox" } });
    let killedJob = false;
    let destroyedInstance = false;
    let stagedHostPath = "";
    const origEnsureUp = mem.ensureUp.bind(mem);
    mem.ensureUp = async (owner, spec) => {
      stagedHostPath = spec.mounts.find(m => m.guestPath === "/grounds-delivery")!.hostPath;
      return origEnsureUp(owner, spec);
    };
    const origKillJob = mem.killJob.bind(mem);
    mem.killJob = async (owner, instanceId, jobId) => {
      killedJob = true;
      return origKillJob(owner, instanceId, jobId);
    };
    const origDestroy = mem.destroy.bind(mem);
    mem.destroy = async (owner, instanceId) => {
      destroyedInstance = true;
      return origDestroy(owner, instanceId);
    };
    mem.streamLogs = async function* (): AsyncIterable<LogChunk> {
      await new Promise(() => {}); // stall forever until aborted
    };

    const containerRunner = new PiJudgeRunner({
      selectRuntime: async () => ({ backend: "microsandbox", isolation: "microvm", runtime: mem }),
      containerPiCommand: ({ prompt }) => ["fake-pi", prompt],
    });
    const ac2 = new AbortController();
    const cStart = Date.now();
    setTimeout(() => ac2.abort("container-cancelled"), 80);
    await assert.rejects(
      () =>
        containerRunner.runContainerReadonly({
          gradingId: "gr-abort-c",
          ledgerId: "l-abort",
          prompt: "{}",
          environment: DEFAULT_ENV,
          deliveryFiles: [{ path: "a.txt", bytes: Buffer.from("hello", "utf8") }],
          graderMaterials: [],
          signal: ac2.signal,
        }),
      /container-cancelled/,
    );
    const cElapsed = Date.now() - cStart;
    assert.ok(cElapsed < 3000, `expected container abort in <3000ms, took ${cElapsed}ms`);
    assert.equal(killedJob, true, "abort must kill active container job");
    assert.equal(destroyedInstance, true, "abort must destroy container instance");
    assert.equal(existsSync(stagedHostPath), false, "staging directory must be removed in finally");
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});
