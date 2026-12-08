// Read-only Git diff extractor for frozen Coding deliveries (`GET /api/runs/:runId/diff`).
// Lives in `entry/ui/` and runs strictly read-only `git` commands with sanitized env,
// never mutating the repository or touching SQL directly.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { RunDetailView } from "../../application/workbench-queries.js";
import { fail, succeed, type Outcome } from "../../application/outcome.js";

const runGitFile = promisify(execFile);

const RECEIPT_PREFIX = "git-delivery:v1:";
const OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_TOTAL_PATCH_BYTES = 512 * 1024;
const MAX_FILE_PATCH_BYTES = 128 * 1024;

export interface GitChangedFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly patch: string;
  readonly truncated?: boolean;
}

export interface RunGitDiffResponse {
  readonly runId: string;
  readonly deliveryId: string;
  readonly commit: string;
  readonly baseline: string | null;
  readonly author?: string;
  readonly authoredAt?: string;
  readonly subject?: string;
  readonly files: readonly GitChangedFile[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly truncated: boolean;
}

interface DecodedCandidateReceipt {
  readonly commit: string;
  readonly parents: readonly string[];
  readonly remote?: string;
}

function decodeCandidateReceipt(receipt: string): DecodedCandidateReceipt | undefined {
  if (OID_RE.test(receipt.trim())) {
    return { commit: receipt.trim(), parents: [] };
  }
  if (!receipt.startsWith(RECEIPT_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(receipt.slice(RECEIPT_PREFIX.length), "base64url").toString("utf8")) as {
      format?: string;
      commit?: string;
      parents?: unknown;
      remote?: string;
    };
    if (parsed.format !== "grounds.git-delivery/v1" || typeof parsed.commit !== "string" || !OID_RE.test(parsed.commit)) {
      return undefined;
    }
    const parents = Array.isArray(parsed.parents)
      ? parsed.parents.filter((p): p is string => typeof p === "string" && OID_RE.test(p))
      : [];
    return {
      commit: parsed.commit,
      parents,
      ...(typeof parsed.remote === "string" ? { remote: parsed.remote } : {}),
    };
  } catch {
    return undefined;
  }
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await runGitFile("git", [...args], {
    cwd,
    maxBuffer: 12 * 1024 * 1024,
    timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

async function hasCommit(cwd: string, oid: string): Promise<boolean> {
  try {
    await git(cwd, ["cat-file", "-e", `${oid}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function candidateRepoPaths(detail: RunDetailView, defaultCwd: string, explicitRepo?: string): string[] {
  const list: string[] = [];
  const push = (p: string | undefined) => {
    if (!p || p.includes("://") || p.startsWith("git@")) return;
    const abs = resolve(defaultCwd, p);
    if (existsSync(abs) && !list.includes(abs)) list.push(abs);
  };
  push(explicitRepo);
  push(detail.sandbox?.workspace?.ref);
  const taskRepo = (detail.task.content as { repository?: { remote?: string } } | null)?.repository?.remote;
  push(taskRepo);
  push(defaultCwd);
  return list;
}

function splitDiffByFile(rawDiff: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = rawDiff.split("\n");
  let currentPath: string | null = null;
  let buf: string[] = [];

  const flush = () => {
    if (currentPath !== null) {
      map.set(currentPath, buf.join("\n").trimEnd());
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      // Format: `diff --git a/<old> b/<new>`
      const m = /^diff --git (?:"a\/(.+)"|a\/(.+?)) (?:"b\/(.+)"|b\/(.+))$/.exec(line);
      currentPath = m ? (m[3] ?? m[4] ?? m[1] ?? m[2] ?? "") : "";
      buf = [line];
    } else if (currentPath !== null) {
      buf.push(line);
    }
  }
  flush();
  return map;
}

export async function loadRunGitDiff(
  detail: RunDetailView,
  defaultCwd: string,
  explicitRepo?: string,
): Promise<Outcome<RunGitDiffResponse>> {
  const manifest = detail.run.manifest;
  if (!manifest) {
    return fail("conflict", "task run has no frozen delivery manifest yet");
  }
  const candidateItem = manifest.items.find(item => item.type === "candidate");
  if (!candidateItem) {
    return fail("not-found", "task run delivery does not include a coding Git candidate");
  }
  const decoded = decodeCandidateReceipt(candidateItem.receipt);
  if (!decoded) {
    return fail("unsupported", "candidate delivery receipt does not contain a readable Git commit");
  }

  // Locate a local Git repository containing the frozen commit
  const repos = candidateRepoPaths(detail, defaultCwd, explicitRepo);
  if (decoded.remote && !decoded.remote.includes("://") && existsSync(decoded.remote) && !repos.includes(decoded.remote)) {
    repos.unshift(decoded.remote);
  }
  let repoDir: string | null = null;
  for (const dir of repos) {
    if (await hasCommit(dir, decoded.commit)) {
      repoDir = dir;
      break;
    }
  }
  if (!repoDir) {
    return fail("unavailable", `frozen commit ${decoded.commit.slice(0, 12)} is not present in any local repository path`);
  }

  // Determine baseline commit (task baseline if present in repo -> commit parent -> empty tree)
  const taskBaseline = (detail.task.content as { repository?: { baseline?: string } } | null)?.repository?.baseline;
  let baseline: string | null = null;
  if (taskBaseline && OID_RE.test(taskBaseline) && (await hasCommit(repoDir, taskBaseline))) {
    baseline = taskBaseline;
  } else if (decoded.parents[0] && (await hasCommit(repoDir, decoded.parents[0]))) {
    baseline = decoded.parents[0];
  } else {
    try {
      const parent = (await git(repoDir, ["rev-parse", "--verify", `${decoded.commit}^`])).trim();
      if (OID_RE.test(parent)) baseline = parent;
    } catch {
      baseline = null;
    }
  }
  const diffBase = baseline ?? EMPTY_TREE_OID;

  // Read commit header metadata
  let author: string | undefined;
  let authoredAt: string | undefined;
  let subject: string | undefined;
  try {
    const meta = (await git(repoDir, ["show", "-s", "--format=%an%x00%aI%x00%s", decoded.commit])).trim();
    const [a, d, s] = meta.split("\0");
    if (a) author = a;
    if (d) authoredAt = d;
    if (s) subject = s;
  } catch {
    // Non-fatal metadata lookup
  }

  // Read changed files with status and line counts
  const [nameStatusRaw, numstatRaw, fullDiffRaw] = await Promise.all([
    git(repoDir, ["diff", "--name-status", "--no-renames", diffBase, decoded.commit]),
    git(repoDir, ["diff", "--numstat", "--no-renames", diffBase, decoded.commit]),
    git(repoDir, ["diff", "--no-color", "--no-renames", "--unified=3", diffBase, decoded.commit]),
  ]);

  const statusByPath = new Map<string, string>();
  for (const line of nameStatusRaw.split("\n")) {
    if (!line.trim()) continue;
    const [status, ...rest] = line.split("\t");
    const filePath = rest[rest.length - 1];
    if (status && filePath) statusByPath.set(filePath, status);
  }

  const patchByPath = splitDiffByFile(fullDiffRaw);
  const files: GitChangedFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let usedBytes = 0;
  let truncated = false;

  for (const line of numstatRaw.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addRaw = parts[0]!;
    const delRaw = parts[1]!;
    const filePath = parts.slice(2).join("\t");
    const binary = addRaw === "-" || delRaw === "-";
    const additions = binary ? 0 : Number(addRaw) || 0;
    const deletions = binary ? 0 : Number(delRaw) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;

    let patch = patchByPath.get(filePath) ?? "";
    let fileTruncated = false;
    const remaining = MAX_TOTAL_PATCH_BYTES - usedBytes;
    const cap = Math.min(MAX_FILE_PATCH_BYTES, Math.max(0, remaining));
    if (Buffer.byteLength(patch, "utf8") > cap) {
      patch = patch.slice(0, cap) + "\n... (diff truncated for browser preview)";
      fileTruncated = true;
      truncated = true;
    }
    usedBytes += Buffer.byteLength(patch, "utf8");

    files.push({
      path: filePath,
      status: statusByPath.get(filePath) ?? "M",
      additions,
      deletions,
      binary,
      patch,
      ...(fileTruncated ? { truncated: true } : {}),
    });
  }

  return succeed({
    runId: detail.run.id,
    deliveryId: candidateItem.id,
    commit: decoded.commit,
    baseline,
    ...(author ? { author } : {}),
    ...(authoredAt ? { authoredAt } : {}),
    ...(subject ? { subject } : {}),
    files,
    totalAdditions,
    totalDeletions,
    truncated,
  });
}
