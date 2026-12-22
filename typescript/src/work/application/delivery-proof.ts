// Pure application service for generating redacted, verifiable PR delivery proofs
// (`grounds.delivery-proof/v1`) directly from the ledger and live archive checks.
// Strictly free of `node:*`, `adapters/`, and `driver/` imports.
import {
  acceptanceOf,
  executionAutonomy,
  gateSubjectOf,
  isId,
  parseTaskContent,
  type AcceptanceConclusion,
  type AutonomyLevel,
  type Criterion,
  type CriterionVerdict,
  type DeterministicCheckResult,
  type Id,
  type IsolationLevel,
  type JudgeMetadata,
  type MaterialRepository,
  type RevisionRef,
  type RuntimeBackend,
  type TaskKind,
  type TaskRunStatus,
  type Timestamp,
  type VerificationCommand,
  type WorkerMode,
} from "../domain/index.js";
import type { ArchiveObservation, RecordedProtection } from "../ports/index.js";
import type { ArchiveRepairs } from "./archive-repairs.js";
import { readArtifact, verifiedArtifact } from "./artifacts.js";
import { fail, succeed, type Outcome } from "./outcome.js";
import type { RequestContext } from "./requests.js";

export interface DeliveryProofServiceDeps {
  readonly ctx: RequestContext;
  readonly repairs: ArchiveRepairs;
}

export interface DeliveryProofIntervention {
  readonly kind: string;
  readonly actor: string;
  readonly startedAt: Timestamp;
  readonly endedAt?: Timestamp;
  readonly reason?: string;
}

export interface DeliveryProofCandidate {
  readonly id: string;
  readonly ref?: string;
  readonly status: "intact" | "ref-changed" | "unavailable" | "unknown";
  readonly tag: ArchiveObservation["tag"];
  readonly recordedCommit?: string;
  readonly remoteCommit?: string;
  readonly protection: { readonly level: RecordedProtection["level"] };
  readonly reason?: string;
}

export interface DeliveryProofArtifactFile {
  readonly path: string;
  readonly digest: string;
  readonly byteLength: number;
}

export interface DeliveryProofArtifact {
  readonly id: string;
  readonly slot: string;
  readonly verified: boolean;
  readonly files: readonly DeliveryProofArtifactFile[];
}

export interface DeliveryProofCheck {
  readonly id: Id;
  readonly argv: readonly string[];
  readonly workdir?: string;
  readonly status: DeterministicCheckResult["status"];
  readonly exitCode: number;
  readonly durationMs: number;
  readonly stdoutDigest?: string;
  readonly stdoutBytes?: number;
  readonly stdoutComplete?: boolean;
  readonly stderrDigest?: string;
  readonly stderrBytes?: number;
  readonly stderrComplete?: boolean;
}

export interface DeliveryProofCriterion {
  readonly criterionId: Id;
  readonly statement: string;
  readonly independent: CriterionVerdict["independent"];
  readonly reconciliation: CriterionVerdict["reconciliation"];
  readonly final: CriterionVerdict["final"];
  readonly rationale: string;
  readonly evidence: readonly string[];
}

export interface DeliveryProofJudgeMetadata {
  readonly judgeProvider: string;
  readonly judgeModel?: string;
  readonly rubricDigest: string;
  readonly judgeIsolation: JudgeMetadata["judgeIsolation"];
  readonly containerIsolation?: IsolationLevel;
  readonly runtimeBackend?: RuntimeBackend;
  readonly piSource?: JudgeMetadata["piSource"];
  readonly piVersion?: string;
  readonly traceIncluded?: JudgeMetadata["traceIncluded"];
  readonly traceDigest?: string;
  readonly metrics?: {
    readonly wallDurationMs?: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
    readonly costUsd?: number;
    readonly usageCoverage: NonNullable<JudgeMetadata["metrics"]>["usageCoverage"];
  };
}

export interface DeliveryProof {
  readonly format: "grounds.delivery-proof/v1";
  readonly generatedAt: Timestamp;
  readonly task: {
    readonly definitionId: Id;
    readonly revisionId: Id;
    readonly seq: number;
    readonly kind: TaskKind;
    readonly summary: string;
    readonly criteria: readonly Criterion[];
    readonly materialRepositories?: readonly MaterialRepository[];
    readonly verificationCommands?: readonly VerificationCommand[];
  };
  readonly run: {
    readonly id: Id;
    readonly workId?: Id;
    readonly status: TaskRunStatus;
    readonly workerMode: WorkerMode;
    readonly createdAt: Timestamp;
    readonly terminalAt?: Timestamp;
    readonly manifestDigest?: string;
    readonly frozenAt?: Timestamp;
  };
  readonly execution: {
    readonly autonomy: AutonomyLevel;
    readonly interventionCount: number;
    readonly interventions: readonly DeliveryProofIntervention[];
    readonly backend?: RuntimeBackend;
    readonly isolation?: IsolationLevel;
    readonly wallDurationMs?: number;
    readonly totalTokens?: number;
    readonly usageCoverage?: string;
  };
  readonly delivery: {
    readonly archiveIntegrity?: {
      readonly status: "intact" | "ref-changed" | "unavailable" | "unknown";
      readonly reason?: string;
    };
    readonly candidates: readonly DeliveryProofCandidate[];
    readonly artifacts: readonly DeliveryProofArtifact[];
  };
  readonly acceptance: {
    readonly conclusion: AcceptanceConclusion;
    readonly disputed: boolean;
    readonly adoptedGradingId?: Id;
    readonly graderRevision?: RevisionRef;
    readonly judgeMetadata?: DeliveryProofJudgeMetadata;
    readonly checks?: readonly DeliveryProofCheck[];
    readonly criteria?: readonly DeliveryProofCriterion[];
  };
  readonly warnings: readonly string[];
}

const LOCAL_REPOSITORY_LABEL = "(local repository)";

/** Redact `file://` URLs and local filesystem repository paths; strip URL credentials if present. */
function redactRepositoryRemote(remote: string): string {
  const trimmed = remote.trim();
  if (/^file:\/\//i.test(trimmed) || trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return LOCAL_REPOSITORY_LABEL;
  }
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        parsed.username = "";
        parsed.password = "";
        return parsed.toString();
      }
    } catch {
      // Fall through to sanitized text below.
    }
  }
  return sanitizeFreeText(trimmed);
}

/**
 * Defense-in-depth redaction for free-text fields (rationale, evidence, intervention reasons)
 * so raw receipts, `file://` URLs, and host filesystem paths never leak into a PR proof.
 */
function sanitizeFreeText(value: string): string {
  return value
    .replace(/git-delivery:v1:[A-Za-z0-9_-]+/g, "[redacted-receipt]")
    .replace(/file:\/\/[^\s"'`<>)\]]+/gi, LOCAL_REPOSITORY_LABEL)
    .replace(/(?:^|(?<=[\s"'`(=\[]))\/(?:Users|home|tmp|var|private|Volumes|root)(?:\/[^\s"'`<>)\],;:]+)+/g, "[redacted-path]")
    .replace(/(?:^|(?<=[\s"'`(=\[]))[A-Za-z]:\\[^\s"'`<>)\],;:]+/g, "[redacted-path]");
}

function mapObservation(obs: ArchiveObservation): DeliveryProofCandidate {
  const status: DeliveryProofCandidate["status"] = obs.status === null ? "unknown" : obs.status;
  return {
    id: obs.id,
    ...(obs.ref ? { ref: obs.ref } : {}),
    status,
    tag: obs.tag,
    ...(obs.recordedCommit ? { recordedCommit: obs.recordedCommit } : {}),
    ...(obs.remoteCommit ? { remoteCommit: obs.remoteCommit } : {}),
    protection: { level: obs.protection.level },
  };
}

function summarizeArchiveIntegrity(
  candidates: readonly DeliveryProofCandidate[],
): DeliveryProof["delivery"]["archiveIntegrity"] {
  if (candidates.length === 0) return undefined;
  const unavailable = candidates.find(c => c.status === "unavailable");
  if (unavailable) {
    return { status: "unavailable", ...(unavailable.reason ? { reason: unavailable.reason } : {}) };
  }
  const changed = candidates.find(c => c.status === "ref-changed");
  if (changed) {
    return { status: "ref-changed", ...(changed.reason ? { reason: changed.reason } : {}) };
  }
  const unknown = candidates.find(c => c.status === "unknown");
  if (unknown) {
    return { status: "unknown", ...(unknown.reason ? { reason: unknown.reason } : {}) };
  }
  return { status: "intact" };
}

function allowlistJudgeMetadata(jm: JudgeMetadata): DeliveryProofJudgeMetadata {
  return {
    judgeProvider: jm.judgeProvider,
    ...(jm.judgeModel !== undefined ? { judgeModel: jm.judgeModel } : {}),
    rubricDigest: jm.rubricDigest,
    judgeIsolation: jm.judgeIsolation,
    ...(jm.containerIsolation !== undefined ? { containerIsolation: jm.containerIsolation } : {}),
    ...(jm.runtimeBackend !== undefined ? { runtimeBackend: jm.runtimeBackend } : {}),
    ...(jm.piSource !== undefined ? { piSource: jm.piSource } : {}),
    ...(jm.piVersion !== undefined ? { piVersion: jm.piVersion } : {}),
    ...(jm.traceIncluded !== undefined ? { traceIncluded: jm.traceIncluded } : {}),
    ...(jm.traceDigest !== undefined ? { traceDigest: jm.traceDigest } : {}),
    ...(jm.metrics
      ? {
          metrics: {
            ...(jm.metrics.wallDurationMs !== undefined ? { wallDurationMs: jm.metrics.wallDurationMs } : {}),
            ...(jm.metrics.inputTokens !== undefined ? { inputTokens: jm.metrics.inputTokens } : {}),
            ...(jm.metrics.outputTokens !== undefined ? { outputTokens: jm.metrics.outputTokens } : {}),
            ...(jm.metrics.totalTokens !== undefined ? { totalTokens: jm.metrics.totalTokens } : {}),
            ...(jm.metrics.costUsd !== undefined ? { costUsd: jm.metrics.costUsd } : {}),
            usageCoverage: jm.metrics.usageCoverage,
          },
        }
      : {}),
  };
}

export class DeliveryProofService {
  constructor(private readonly deps: DeliveryProofServiceDeps) {}

  async build(input: { readonly runId: Id; readonly repositoryPath?: string }): Promise<Outcome<DeliveryProof>> {
    if (!isId(input.runId)) {
      return fail("invalid", "runId is required");
    }

    const loaded = await this.deps.ctx.units.run("read", async r => {
      const run = await r.taskRuns.get(input.runId);
      if (!run) return fail("not-found", `task run ${input.runId} does not exist`);

      const taskRev = await r.definitions.getRevision(run.taskRevision.definitionId, run.taskRevision.revisionId);
      const parsedTask = parseTaskContent(taskRev?.content);
      const sandbox = run.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
      const executions = await r.executions.listByOwner({ type: "task_run", id: run.id });
      const gradings = await r.gradings.listForTaskRun(run.id);

      const artifacts: DeliveryProofArtifact[] = [];
      for (const item of run.manifest?.items ?? []) {
        if (item.type !== "artifact") continue;
        const verified = await verifiedArtifact(r, run.id, item.id, item.receipt, this.deps.ctx.hash);
        if (verified) {
          artifacts.push({
            id: item.id,
            slot: verified.slot,
            verified: true,
            files: verified.files.map(f => ({
              path: f.path,
              digest: f.content.digest,
              byteLength: f.content.byteLength,
            })),
          });
        } else {
          const fallback = await readArtifact(r, item.id);
          artifacts.push({
            id: item.id,
            slot: fallback?.slot ?? "unknown",
            verified: false,
            files: fallback
              ? fallback.files.map(f => ({
                  path: f.path,
                  digest: f.content.digest,
                  byteLength: f.content.byteLength,
                }))
              : [],
          });
        }
      }

      return succeed({
        run,
        parsedTask: parsedTask.ok ? parsedTask.value : undefined,
        sandbox,
        executions,
        gradings,
        artifacts,
      });
    });

    if (!loaded.ok) return loaded;
    const { run, parsedTask, sandbox, executions, gradings, artifacts } = loaded.value;

    // Live integrity check for frozen Git candidates (never leaks repositoryPath or raw receipts).
    const manifestCandidates = run.manifest?.items.filter(item => item.type === "candidate") ?? [];
    const candidates: DeliveryProofCandidate[] = [];
    if (manifestCandidates.length > 0) {
      const repoPath = input.repositoryPath?.trim();
      if (repoPath) {
        const observations = await this.deps.repairs.inspectRun(run, repoPath);
        for (const obs of observations) {
          candidates.push(mapObservation(obs));
        }
      } else {
        for (const item of manifestCandidates) {
          candidates.push({
            id: item.id,
            status: "unknown",
            tag: "unknown",
            protection: { level: "unknown" },
            reason: "no local repository path provided for live remote check",
          });
        }
      }
    }

    const archiveIntegrity = summarizeArchiveIntegrity(candidates);

    // Derive authoritative acceptance from the frozen task revision + manifest + checks digest.
    let acceptanceConclusion: AcceptanceConclusion = "pending";
    let disputed = false;
    let adoptedGradingId: Id | undefined;
    if (run.manifest && parsedTask) {
      const subject = gateSubjectOf(run.taskRevision.revisionId, parsedTask, run.manifest.digest, this.deps.ctx.hash);
      if (subject.ok) {
        const acc = acceptanceOf(gradings, subject.value);
        acceptanceConclusion = acc.conclusion;
        disputed = acc.disputed;
        adoptedGradingId = acc.adopted;
      }
    }

    const adoptedGrading = adoptedGradingId ? gradings.find(g => g.id === adoptedGradingId) : undefined;
    const criteriaStatementById = new Map<string, string>(
      (parsedTask?.criteria ?? []).map(c => [c.id, sanitizeFreeText(c.statement)]),
    );

    const proofChecks: DeliveryProofCheck[] | undefined = adoptedGrading?.checks?.length
      ? adoptedGrading.checks.map(c => ({
          id: c.id,
          argv: c.argv.map(sanitizeFreeText),
          ...(c.workdir !== undefined ? { workdir: c.workdir } : {}),
          status: c.status,
          exitCode: c.exitCode,
          durationMs: c.durationMs,
          ...(c.stdout
            ? {
                stdoutDigest: c.stdout.digest,
                stdoutBytes: c.stdout.byteLength,
                stdoutComplete: c.stdout.complete,
              }
            : {}),
          ...(c.stderr
            ? {
                stderrDigest: c.stderr.digest,
                stderrBytes: c.stderr.byteLength,
                stderrComplete: c.stderr.complete,
              }
            : {}),
        }))
      : undefined;

    const proofCriteria: DeliveryProofCriterion[] | undefined =
      adoptedGrading?.grade?.form === "criteria"
        ? adoptedGrading.grade.items.map(item => ({
            criterionId: item.criterionId,
            statement: criteriaStatementById.get(item.criterionId) ?? item.criterionId,
            independent: item.independent,
            reconciliation: item.reconciliation,
            final: item.final,
            rationale: sanitizeFreeText(item.rationale),
            evidence: item.evidence.map(sanitizeFreeText),
          }))
        : undefined;

    const allInterventions = executions.flatMap(e => e.interventions ?? []);
    const autonomy: AutonomyLevel = allInterventions.length > 0
      ? "human-assisted"
      : executions.some(e => executionAutonomy(e) === "human-assisted")
        ? "human-assisted"
        : "autonomous";
    const latestExec = executions[executions.length - 1];
    const backend = sandbox?.runtime?.backend;
    const isolation = sandbox?.runtime?.isolation;

    const warnings: string[] = [];
    if (run.status !== "delivered") {
      warnings.push(`Run status is "${run.status}" (not delivered).`);
    }
    if (acceptanceConclusion !== "accepted") {
      warnings.push(`Acceptance conclusion is "${acceptanceConclusion}" (not accepted).`);
    }
    if (disputed) {
      warnings.push("Acceptance is disputed: an earlier complete gate on the same frozen subject reached a different conclusion.");
    }
    if (isolation === "host") {
      warnings.push("Worker ran directly on host (isolation: host) without a container boundary.");
    }
    if (autonomy === "human-assisted") {
      warnings.push(`Execution is human-assisted (${allInterventions.length} human intervention(s) recorded).`);
    }
    for (const candidate of candidates) {
      if (candidate.status !== "intact") {
        const suffix = candidate.reason ? `: ${candidate.reason}` : "";
        warnings.push(`Candidate ${candidate.id} archive integrity is "${candidate.status}" (tag: ${candidate.tag})${suffix}.`);
      }
    }
    for (const artifact of artifacts) {
      if (!artifact.verified) {
        warnings.push(`Artifact ${artifact.id} (slot: ${artifact.slot}) failed integrity verification.`);
      }
    }
    for (const check of proofChecks ?? []) {
      if (check.status !== "passed" || check.exitCode !== 0) {
        warnings.push(`Deterministic verification check "${check.id}" failed (exitCode=${check.exitCode}).`);
      }
    }

    const materialRepositories = parsedTask?.materialRepositories?.length
      ? parsedTask.materialRepositories.map(m => ({
          name: m.name,
          repository: redactRepositoryRemote(m.repository),
          commit: m.commit,
        }))
      : undefined;

    const verificationCommands = parsedTask?.verificationCommands?.length
      ? parsedTask.verificationCommands.map(cmd => ({
          id: cmd.id,
          argv: cmd.argv.map(sanitizeFreeText),
          ...(cmd.workdir !== undefined ? { workdir: cmd.workdir } : {}),
          ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
        }))
      : undefined;

    const proof: DeliveryProof = {
      format: "grounds.delivery-proof/v1",
      generatedAt: this.deps.ctx.now(),
      task: {
        definitionId: run.taskRevision.definitionId,
        revisionId: run.taskRevision.revisionId,
        seq: run.taskRevision.seq,
        kind: parsedTask?.kind ?? "coding",
        summary: sanitizeFreeText(parsedTask?.summary ?? run.taskRevision.definitionId),
        criteria: (parsedTask?.criteria ?? []).map(c => ({
          id: c.id,
          statement: sanitizeFreeText(c.statement),
        })),
        ...(materialRepositories ? { materialRepositories } : {}),
        ...(verificationCommands ? { verificationCommands } : {}),
      },
      run: {
        id: run.id,
        ...(run.workId !== undefined ? { workId: run.workId } : {}),
        status: run.status,
        workerMode: run.workerMode,
        createdAt: run.createdAt,
        ...(run.terminalAt !== undefined ? { terminalAt: run.terminalAt } : {}),
        ...(run.manifest?.digest ? { manifestDigest: run.manifest.digest } : {}),
        ...(run.manifest?.frozenAt ? { frozenAt: run.manifest.frozenAt } : {}),
      },
      execution: {
        autonomy,
        interventionCount: allInterventions.length,
        interventions: allInterventions.map(iv => ({
          kind: iv.kind,
          actor: iv.actor,
          startedAt: iv.startedAt,
          ...(iv.endedAt !== undefined ? { endedAt: iv.endedAt } : {}),
          ...(iv.reason !== undefined ? { reason: sanitizeFreeText(iv.reason) } : {}),
        })),
        ...(backend !== undefined ? { backend } : {}),
        ...(isolation !== undefined ? { isolation } : {}),
        ...(latestExec?.metrics?.wallDurationMs !== undefined ? { wallDurationMs: latestExec.metrics.wallDurationMs } : {}),
        ...(latestExec?.metrics?.totalTokens !== undefined ? { totalTokens: latestExec.metrics.totalTokens } : {}),
        ...(latestExec?.metrics?.usageCoverage !== undefined ? { usageCoverage: latestExec.metrics.usageCoverage } : {}),
      },
      delivery: {
        ...(archiveIntegrity ? { archiveIntegrity } : {}),
        candidates,
        artifacts,
      },
      acceptance: {
        conclusion: acceptanceConclusion,
        disputed,
        ...(adoptedGradingId ? { adoptedGradingId } : {}),
        ...(adoptedGrading
          ? {
              graderRevision: {
                kind: adoptedGrading.graderRevision.kind,
                definitionId: adoptedGrading.graderRevision.definitionId,
                revisionId: adoptedGrading.graderRevision.revisionId,
                seq: adoptedGrading.graderRevision.seq,
                digest: adoptedGrading.graderRevision.digest,
              },
            }
          : {}),
        ...(adoptedGrading?.judgeMetadata ? { judgeMetadata: allowlistJudgeMetadata(adoptedGrading.judgeMetadata) } : {}),
        ...(proofChecks ? { checks: proofChecks } : {}),
        ...(proofCriteria ? { criteria: proofCriteria } : {}),
      },
      warnings,
    };

    return succeed(proof);
  }
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function shortDigest(digest: string): string {
  return digest.length > 23 ? `${digest.slice(0, 23)}…` : digest;
}

/** Render a redacted, GitHub-PR-ready Markdown delivery proof. Never emits raw logs or host paths. */
export function renderDeliveryProofMarkdown(proof: DeliveryProof): string {
  const lines: string[] = [];

  lines.push(`## Grounds Delivery Proof — ${proof.task.summary}`);
  lines.push("");

  const badges: string[] = [
    `**Conclusion:** \`${proof.acceptance.conclusion}\``,
    `**Run Status:** \`${proof.run.status}\``,
    `**Isolation:** \`${proof.execution.isolation ?? "unspecified"}\``,
    `**Autonomy:** \`${proof.execution.autonomy}\``,
  ];
  if (proof.acceptance.disputed) {
    badges.push("**Disputed:** `yes`");
  }
  lines.push(badges.join(" | "));
  lines.push("");

  if (proof.warnings.length > 0) {
    lines.push("> [!WARNING]");
    for (const warning of proof.warnings) {
      lines.push(`> - ${warning}`);
    }
    lines.push("");
  }

  lines.push("### Frozen Delivery");
  lines.push("");

  if (proof.delivery.candidates.length > 0) {
    lines.push("| Delivery ID | Commit | Tag Ref | Live Integrity | Protection |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const c of proof.delivery.candidates) {
      const commitCell = c.recordedCommit ? `\`${c.recordedCommit}\`` : "—";
      const refCell = c.ref ? `\`${escapeCell(c.ref)}\` (${c.tag})` : `_${c.tag}_`;
      const integrityCell = c.remoteCommit && c.remoteCommit !== c.recordedCommit
        ? `\`${c.status}\` (remote \`${c.remoteCommit.slice(0, 12)}\`)`
        : `\`${c.status}\``;
      lines.push(
        `| \`${escapeCell(c.id)}\` | ${commitCell} | ${refCell} | ${integrityCell} | \`${c.protection.level}\` |`,
      );
    }
    lines.push("");
  }

  if (proof.delivery.artifacts.length > 0) {
    lines.push("| Artifact ID | Slot | Verified | File | SHA-256 | Bytes |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const art of proof.delivery.artifacts) {
      const verifiedLabel = art.verified ? "verified" : "FAILED";
      if (art.files.length === 0) {
        lines.push(`| \`${escapeCell(art.id)}\` | \`${escapeCell(art.slot)}\` | ${verifiedLabel} | — | — | — |`);
      } else {
        for (const f of art.files) {
          lines.push(
            `| \`${escapeCell(art.id)}\` | \`${escapeCell(art.slot)}\` | ${verifiedLabel} | \`${escapeCell(f.path)}\` | \`${escapeCell(f.digest)}\` | ${f.byteLength} |`,
          );
        }
      }
    }
    lines.push("");
  }

  if (proof.delivery.candidates.length === 0 && proof.delivery.artifacts.length === 0) {
    lines.push("_No frozen delivery items recorded._");
    lines.push("");
  }

  if (proof.acceptance.checks && proof.acceptance.checks.length > 0) {
    lines.push("### Deterministic Verification Checks");
    lines.push("");
    lines.push("| Check ID | Command | Exit Code | Duration | Status | Output SHA-256 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const check of proof.acceptance.checks) {
      const cmdText = check.argv.join(" ");
      const cmdCell = check.workdir
        ? `\`${escapeCell(cmdText)}\` (in \`${escapeCell(check.workdir)}\`)`
        : `\`${escapeCell(cmdText)}\``;
      const digests: string[] = [];
      if (check.stdoutDigest) {
        digests.push(`stdout: \`${shortDigest(check.stdoutDigest)}\` (${check.stdoutBytes ?? 0}B${check.stdoutComplete === false ? ", truncated" : ""})`);
      }
      if (check.stderrDigest) {
        digests.push(`stderr: \`${shortDigest(check.stderrDigest)}\` (${check.stderrBytes ?? 0}B${check.stderrComplete === false ? ", truncated" : ""})`);
      }
      const outputCell = digests.length > 0 ? digests.join("; ") : "—";
      lines.push(
        `| \`${escapeCell(check.id)}\` | ${cmdCell} | \`${check.exitCode}\` | ${formatMs(check.durationMs)} | \`${check.status}\` | ${outputCell} |`,
      );
    }
    lines.push("");
  }

  lines.push("### Independent Acceptance Criteria");
  lines.push("");

  if (proof.acceptance.criteria && proof.acceptance.criteria.length > 0) {
    lines.push("| Criterion | Independent | Reconciliation | Final | Rationale & Evidence |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const item of proof.acceptance.criteria) {
      const criterionCell = `**${escapeCell(item.criterionId)}**: ${escapeCell(item.statement)}`;
      const evParts = item.evidence.length > 0
        ? ` Evidence: ${item.evidence.map(e => `\`${escapeCell(e)}\``).join("; ")}`
        : "";
      const rationaleCell = `${escapeCell(item.rationale)}${evParts}`;
      lines.push(
        `| ${criterionCell} | \`${item.independent}\` | \`${item.reconciliation}\` | \`${item.final}\` | ${rationaleCell} |`,
      );
    }
    lines.push("");
  } else {
    lines.push("_No completed acceptance gate recorded yet._");
    lines.push("");
  }

  lines.push("### Judge & Provenance");
  lines.push("");

  const jm = proof.acceptance.judgeMetadata;
  if (jm) {
    const providerModel = jm.judgeModel ? `${jm.judgeProvider} / ${jm.judgeModel}` : jm.judgeProvider;
    const judgeMetrics: string[] = [];
    if (jm.metrics?.wallDurationMs !== undefined) judgeMetrics.push(formatMs(jm.metrics.wallDurationMs));
    if (jm.metrics?.totalTokens !== undefined) {
      judgeMetrics.push(`${jm.metrics.totalTokens} tokens (${jm.metrics.usageCoverage})`);
    } else if (jm.metrics?.usageCoverage) {
      judgeMetrics.push(`tokens: ${jm.metrics.usageCoverage}`);
    }
    lines.push(
      `- **Judge:** \`${providerModel}\` | **Judge Isolation:** \`${jm.judgeIsolation}\`${jm.containerIsolation ? ` (\`${jm.containerIsolation}\`)` : ""}${jm.traceIncluded ? ` | **Trace:** \`${jm.traceIncluded}\`` : ""}${judgeMetrics.length ? ` | **Judge Usage:** ${judgeMetrics.join(", ")}` : ""}`,
    );
  }
  const execParts: string[] = [
    `**Run:** \`${proof.run.id}\``,
    ...(proof.run.workId ? [`**Work:** \`${proof.run.workId}\``] : []),
    `**Task:** \`${proof.task.definitionId}\` v${proof.task.seq} (\`${proof.task.kind}\`)`,
    `**Worker Mode:** \`${proof.run.workerMode}\``,
  ];
  if (proof.execution.backend) execParts.push(`**Backend:** \`${proof.execution.backend}\``);
  if (proof.execution.wallDurationMs !== undefined) execParts.push(`**Duration:** ${formatMs(proof.execution.wallDurationMs)}`);
  if (proof.execution.totalTokens !== undefined) {
    execParts.push(`**Tokens:** ${proof.execution.totalTokens}${proof.execution.usageCoverage ? ` (${proof.execution.usageCoverage})` : ""}`);
  }
  lines.push(`- ${execParts.join(" | ")}`);

  const digestParts: string[] = [
    ...(proof.run.manifestDigest ? [`**Manifest Digest:** \`${proof.run.manifestDigest}\``] : []),
    ...(proof.acceptance.adoptedGradingId ? [`**Grading ID:** \`${proof.acceptance.adoptedGradingId}\``] : []),
    ...(proof.acceptance.graderRevision ? [`**Grader:** \`${proof.acceptance.graderRevision.definitionId}\` v${proof.acceptance.graderRevision.seq}`] : []),
    `**Format:** \`${proof.format}\``,
    `**Generated:** \`${proof.generatedAt}\``,
  ];
  lines.push(`- ${digestParts.join(" | ")}`);

  return lines.join("\n") + "\n";
}
