// Shared API contract types mirroring `typescript/src/work/entry/ui/api-routes.ts`,
// `workbench-queries.ts`, and `experiment-comparison.ts`.

export interface ApiSuccess<T> {
  readonly ok: true;
  readonly data: T;
}

export interface ApiFailure {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export type RuntimeBackend = "microsandbox" | "docker" | "host";
export type IsolationLevel = "microvm" | "shared-kernel" | "host";
export type AutonomyLevel = "autonomous" | "human-assisted";
export type UsageCoverage = "complete" | "partial" | "unavailable";

export interface RevisionRef {
  readonly definitionId: string;
  readonly revisionId: string;
  readonly seq: number;
  readonly digest: string;
}

export type Scale =
  | { readonly form: "numeric"; readonly min: number; readonly max: number }
  | { readonly form: "category"; readonly categories: readonly string[] }
  | { readonly form: "criteria" };

export type CriterionJudgment = "satisfied" | "unsatisfied" | "indeterminate";
export type CriterionReconciliation = "corroborated" | "contradicted" | "not_determined";

export interface CriterionVerdictView {
  readonly criterionId?: string;
  readonly id?: string;
  readonly independent?: CriterionJudgment;
  readonly reconciliation?: CriterionReconciliation;
  readonly final: CriterionJudgment | string;
  readonly rationale?: string;
  readonly evidence?: readonly string[] | string;
  readonly reusedFrom?: string;
}

export type Grade =
  | { readonly form: "numeric"; readonly value: number }
  | { readonly form: "category"; readonly category: string }
  | {
      readonly form: "criteria";
      readonly items: readonly CriterionVerdictView[];
    }
  | { readonly form: "indeterminate"; readonly reason: string };

export interface RuntimeStatusItem {
  readonly backend: RuntimeBackend;
  readonly available: boolean;
  readonly isolation?: IsolationLevel;
  readonly reason?: string;
}

export interface HealthResponse {
  readonly ledger: {
    readonly database_id: string;
    readonly schema_version: number;
    readonly protocol_version?: number;
    readonly minimum_cli_version?: string;
    readonly migration_state?: string;
  };
  readonly integrity: {
    readonly valid: boolean;
    readonly issues: readonly { readonly check?: string; readonly reason?: string }[];
  };
  readonly runtimes: readonly RuntimeStatusItem[];
  readonly cwd: string;
}

export interface AcceptanceView {
  readonly conclusion: "pending" | "accepted" | "rejected";
  readonly adopted?: string;
  readonly disputed: boolean;
}

export interface RunSummaryCard {
  readonly runId: string;
  readonly workId: string | null;
  readonly taskId: string;
  readonly taskSummary: string;
  readonly taskKind: "coding" | "working";
  readonly status: string;
  readonly workerMode: string;
  readonly autonomy: AutonomyLevel;
  readonly inExperiment: boolean;
  readonly createdAt: string;
  readonly terminalAt?: string;
  readonly runtime?: {
    readonly backend?: RuntimeBackend;
    readonly isolation?: IsolationLevel;
    readonly instanceId: string;
    readonly phase: string;
  };
  readonly execution?: {
    readonly executionId: string;
    readonly stage: string;
    readonly wallDurationMs?: number;
    readonly totalTokens?: number;
    readonly usageCoverage?: string;
    readonly interventionCount: number;
  };
  readonly acceptance?: AcceptanceView;
}

export interface BatchOverviewItem {
  readonly batchId: string;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly suiteName: string;
  readonly suiteRevisionId: string;
  readonly suiteSeq: number;
  readonly agentName: string;
  readonly agentRevisionId: string;
  readonly repeatCount: number;
  readonly planned: number;
  readonly delivered: number;
  readonly active: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly cancelledBatch: boolean;
  readonly createdAt: string;
}

export interface OverviewResponse {
  readonly activeRuns: readonly RunSummaryCard[];
  readonly awaitingReview: readonly RunSummaryCard[];
  readonly recentRuns: readonly RunSummaryCard[];
  readonly recentBatches: readonly BatchOverviewItem[];
}

export interface AssetDefinitionView {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly head: {
    readonly seq: number;
    readonly revisionId: string | null;
    readonly digest?: string | null;
  };
  readonly createdAt: string;
  readonly latestContent?: Record<string, unknown>;
}

export interface AssetsResponse {
  readonly environments: readonly AssetDefinitionView[];
  readonly agents: readonly AssetDefinitionView[];
  readonly graders: readonly AssetDefinitionView[];
  readonly suites: readonly AssetDefinitionView[];
  readonly tasks: readonly AssetDefinitionView[];
}

export interface SuiteListResponse {
  readonly suites: readonly {
    readonly id: string;
    readonly name: string;
    readonly head: { readonly seq: number; readonly revisionId: string | null };
  }[];
}

export interface SuiteMaterialMeta {
  readonly role: "reference-answer" | "hidden-test" | "rubric-context";
  readonly visibility: "grader";
  readonly path: string;
  readonly digest: string;
  readonly executable?: true;
}

export interface SuiteBindingView {
  readonly key: string;
  readonly answerPath?: string;
  readonly includeTrace?: string;
  readonly graderRevision: RevisionRef;
  readonly materials: readonly SuiteMaterialMeta[];
}

export interface SuiteCaseView {
  readonly key: string;
  readonly taskRevision: RevisionRef;
  readonly origin?: { readonly type: "direct" | "historical"; readonly materialOrigin?: string; readonly artifactSlot?: string };
  readonly bindings: readonly SuiteBindingView[];
}

export interface SuiteRevisionResponse {
  readonly suite: RevisionRef;
  readonly name: string;
  readonly cases: readonly SuiteCaseView[];
}

export interface ImportSuiteResult {
  readonly format: "grounds.evaluation-suite/v2";
  readonly suiteId: string;
  readonly revisionId: string;
  readonly seq: number;
  readonly digest: string;
  readonly caseCount: number;
  readonly cases: readonly {
    readonly key: string;
    readonly kind: "coding" | "working";
    readonly origin: "direct";
    readonly taskId: string;
    readonly taskRevisionId: string;
    readonly bindings: readonly { readonly key: string; readonly graderId: string; readonly graderRevisionId: string }[];
  }[];
}

export interface ExperimentPlanView {
  readonly id: string;
  readonly name: string;
  readonly suite: RevisionRef;
  readonly agent: RevisionRef;
  readonly cases: readonly {
    readonly key: string;
    readonly task: RevisionRef;
    readonly environment?: RevisionRef;
    readonly requirements: readonly {
      readonly key: string;
      readonly grader: RevisionRef;
      readonly scale: Scale;
      readonly includeTrace?: string;
    }[];
  }[];
  readonly createdAt: string;
}

export interface ExperimentListResponse {
  readonly experiments: readonly ExperimentPlanView[];
}

export interface BatchMemberRequirement {
  readonly key: string;
  readonly adopted?: string;
  readonly attempts: number;
  readonly notStarted?: string;
  readonly grade?: Grade;
  readonly latestFault?: { readonly id: string; readonly message?: string };
}

export interface BatchMemberSummary {
  readonly key: string;
  readonly caseKey: string;
  readonly repeatIndex: number;
  readonly runId: string | null;
  readonly status: string;
  readonly complete: boolean;
  readonly targetAvailability?: "unavailable";
  readonly gradingNotStarted?: string;
  readonly requirements: readonly BatchMemberRequirement[];
}

export interface BatchInspectResponse {
  readonly readAt: string;
  readonly batch: {
    readonly id: string;
    readonly experimentId: string;
    readonly suite: RevisionRef;
    readonly agent: RevisionRef;
    readonly repeatCount: number;
    readonly taskConcurrency: number;
    readonly createdAt: string;
    readonly cancelIntent?: { readonly at: string };
  };
  readonly counts: {
    readonly planned: number;
    readonly pending: number;
    readonly active: number;
    readonly delivered: number;
    readonly executionErrors: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly fullyGraded: number;
  };
  readonly dimensions: readonly {
    readonly requirement: string;
    readonly grader: RevisionRef;
    readonly scale: Scale;
    readonly planned: number;
    readonly adopted: number;
    readonly valid: number;
    readonly indeterminate: number;
    readonly missing: number;
    readonly errors: number;
    readonly executionErrors: number;
    readonly ungraded: number;
    readonly numericMean: number | null;
    readonly categories: Record<string, number>;
  }[];
  readonly members: readonly BatchMemberSummary[];
}

export type ComparabilityStatus = "comparable" | "warning" | "incomparable";

export interface ComparabilityIssue {
  readonly severity: "error" | "warning";
  readonly field: "suiteRevisionId" | "graderRevisionIds" | "repeatCount" | "isolation";
  readonly detail: string;
}

export interface ComparabilityReport {
  readonly status: ComparabilityStatus;
  readonly issues: readonly ComparabilityIssue[];
}

export interface DurationSummary {
  readonly reported: number;
  readonly totalRuns: number;
  readonly mean: number | null;
  readonly p50: number | null;
  readonly p95: number | null;
}

export interface TokenSummary {
  readonly reported: number;
  readonly complete: number;
  readonly partial: number;
  readonly unavailable: number;
  readonly totalRuns: number;
  readonly coverageLabel: string;
  readonly meanTotalTokens: number | null;
  readonly medianTotalTokens: number | null;
  readonly meanInputTokens: number | null;
  readonly meanOutputTokens: number | null;
  readonly meanCostUsd: number | null;
}

export interface BatchDimensionSummary {
  readonly requirement: string;
  readonly grader: RevisionRef;
  readonly scale: Scale;
  readonly planned: number;
  readonly adopted: number;
  readonly valid: number;
  readonly indeterminate: number;
  readonly missing: number;
  readonly errors: number;
  readonly executionErrors: number;
  readonly ungraded: number;
  readonly numericMean: number | null;
  readonly categories: Record<string, number>;
  readonly categoryRates: Record<string, number>;
}

export interface ComparedBatchSummary {
  readonly batchId: string;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly suite: RevisionRef;
  readonly agent: RevisionRef;
  readonly repeatCount: number;
  readonly isolationTags: readonly string[];
  readonly workerIsolationTags: readonly string[];
  readonly counts: {
    readonly planned: number;
    readonly pending: number;
    readonly active: number;
    readonly delivered: number;
    readonly executionErrors: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly fullyGraded: number;
  };
  readonly dimensions: readonly BatchDimensionSummary[];
  readonly durationMs: DurationSummary;
  readonly tokens: TokenSummary;
  readonly judgeDurationMs: DurationSummary;
  readonly judgeTokens: TokenSummary;
}

export type CaseDiffDelta = "baseline" | "improved" | "regressed" | "unchanged" | "mixed" | "error";

export interface CaseRepeatSnapshot {
  readonly repeatIndex: number;
  readonly runId: string | null;
  readonly deliveryId: string | null;
  readonly runStatus: string;
  readonly gradingId: string | null;
  readonly gradingStatus: string | null;
  readonly grade: Grade | null;
  readonly rationale?: string;
  readonly evidence?: readonly string[];
  readonly wallDurationMs: number | null;
  readonly totalTokens: number | null;
  readonly usageCoverage: UsageCoverage;
}

export interface CaseBatchEntry {
  readonly batchId: string;
  readonly deltaVsBaseline: CaseDiffDelta;
  readonly meanDurationMs: number | null;
  readonly meanTotalTokens: number | null;
  readonly repeats: readonly CaseRepeatSnapshot[];
}

export interface CaseDiffRow {
  readonly caseKey: string;
  readonly requirementKey: string;
  readonly scale: Scale;
  readonly batches: readonly CaseBatchEntry[];
}

export interface ExperimentComparisonReport {
  readonly comparedAt: string;
  readonly baselineBatchId: string;
  readonly comparability: ComparabilityReport;
  readonly batches: readonly ComparedBatchSummary[];
  readonly caseDiffs: readonly CaseDiffRow[];
}

export interface JudgeMetadataView {
  readonly judgeProvider?: string;
  readonly judgeModel?: string;
  readonly rubricDigest?: string;
  readonly judgeIsolation: string;
  readonly containerIsolation?: IsolationLevel;
  readonly runtimeBackend?: RuntimeBackend;
  readonly piSource?: string;
  readonly piVersion?: string;
  readonly traceIncluded?: string;
  readonly rationale?: string;
  readonly evidence?: readonly string[];
  readonly traceDigest?: string;
  readonly metrics?: {
    readonly wallDurationMs?: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
    readonly costUsd?: number;
    readonly usageCoverage: UsageCoverage;
  };
}

export interface VerificationCommandView {
  readonly id: string;
  readonly argv: readonly string[];
  readonly workdir?: string;
  readonly timeoutMs?: number;
}

export interface CommandOutputRefView {
  readonly digest: string;
  readonly byteLength: number;
  readonly chunkCount: number;
  readonly complete: boolean;
  readonly observedBytes?: number;
}

export interface DeterministicCheckResultView {
  readonly id: string;
  readonly argv: readonly string[];
  readonly workdir?: string;
  readonly status: "passed" | "failed";
  readonly exitCode: number;
  readonly durationMs: number;
  readonly stdout?: CommandOutputRefView;
  readonly stderr?: CommandOutputRefView;
  readonly runtimeBackend?: RuntimeBackend;
  readonly containerIsolation?: IsolationLevel;
}

export interface GradingRecordView {
  readonly id: string;
  readonly purpose?: "gate" | "measure";
  readonly requestSeq?: number;
  readonly status: string;
  readonly cancelIntent?: { readonly at: string };
  readonly evaluator?: {
    readonly kind: string;
    readonly executionId?: string;
    readonly sessionId?: string;
    readonly agentId?: string;
  };
  readonly grade?: Grade;
  readonly fault?: string | { readonly kind?: string; readonly message: string };
  readonly judgeMetadata?: JudgeMetadataView;
  readonly checks?: readonly DeterministicCheckResultView[];
  readonly createdAt: string;
  readonly terminalAt?: string;
  readonly completedAt?: string;
}

export type GateRuntimePolicy = "auto" | "microsandbox" | "docker";

export interface LaunchPiJudgeGateRequest {
  readonly requestId?: string;
  readonly graderId?: string;
  readonly graderRevisionId?: string;
  readonly runtimePolicy?: GateRuntimePolicy;
  readonly repositoryPath?: string;
  readonly timeoutMs?: number;
}

export interface LaunchPiJudgeGateResponse {
  readonly gradingId: string;
  readonly taskRunId: string;
  readonly requestSeq: number;
  readonly status: "running";
  readonly alreadyRunning: boolean;
}

export interface CancelGradingResponse {
  readonly gradingId: string;
  readonly status: string;
  readonly outcome: string;
}

export interface ReconcileGradingResponse {
  readonly gradingId: string;
  readonly status: "not-started" | "active" | "reconciled" | "already-terminal";
  readonly gradingStatus: string;
  readonly orphanCleaned?: boolean;
  readonly detail?: string;
}

export interface ArtifactRecordView {
  readonly id: string;
  readonly runId: string;
  readonly slot: string;
  readonly receipt: string;
  readonly files: readonly { readonly path: string; readonly content: { readonly digest: string; readonly byteLength: number } }[];
}

export interface InterventionRecordView {
  readonly id: string;
  readonly kind: "container-shell" | "stop-and-steer" | "agent-takeover" | string;
  readonly actor: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly reason?: string;
}

export interface RunDetailView {
  readonly run: {
    readonly id: string;
    readonly workId?: string | null;
    readonly refines?: string;
    readonly status: string;
    readonly workerMode?: string;
    readonly createdAt: string;
    readonly terminalAt?: string;
    readonly manifest?: {
      readonly origin: string;
      readonly digest: string;
      readonly frozenAt: string;
      readonly items: readonly { readonly type: "candidate" | "artifact"; readonly id: string; readonly receipt: string }[];
    };
    readonly failure?: { readonly class: string; readonly detail?: string; readonly message?: string };
  };
  readonly task: {
    readonly definitionId: string;
    readonly revisionId: string;
    readonly seq: number;
    readonly summary: string;
    readonly kind: "coding" | "working";
    readonly context?: string;
    readonly criteria: readonly { readonly id: string; readonly statement: string }[];
    readonly verificationCommands?: readonly VerificationCommandView[];
  };
  readonly inExperiment: boolean;
  readonly autonomy: AutonomyLevel;
  readonly acceptance: AcceptanceView;
  readonly sandbox?: {
    readonly id: string;
    readonly phase: string;
    readonly workspace?: { readonly ref: string; readonly origin: string };
    readonly runtime?: {
      readonly backend?: RuntimeBackend;
      readonly isolation?: IsolationLevel;
      readonly instanceId: string;
    };
  };
  readonly executions: readonly {
    readonly id: string;
    readonly stage: string;
    readonly sessionRef?: string;
    readonly interventions?: readonly InterventionRecordView[];
    readonly metrics?: {
      readonly wallDurationMs?: number;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly totalTokens?: number;
      readonly costUsd?: number;
      readonly usageCoverage?: UsageCoverage;
    };
  }[];
  readonly artifacts: readonly ArtifactRecordView[];
  readonly gradings: readonly GradingRecordView[];
}

export interface WorkListItem {
  readonly work: {
    readonly id: string;
    readonly taskDefinitionId: string;
    readonly head: string;
    readonly status: string;
    readonly createdAt: string;
    readonly closedFact?: { readonly conclusion: string; readonly at: string };
  };
  readonly taskSummary: string;
  readonly taskKind: "coding" | "working";
  readonly runCount: number;
  readonly headStatus: string | null;
  readonly conclusion: string;
}

export interface WorkViewResponse {
  readonly work: {
    readonly id: string;
    readonly taskDefinitionId: string;
    readonly head: string;
    readonly status: string;
    readonly createdAt: string;
    readonly closedFact?: { readonly conclusion: string; readonly at: string };
  };
  readonly runs: readonly {
    readonly id: string;
    readonly refines?: string;
    readonly status: string;
    readonly workerMode: string;
    readonly createdAt: string;
    readonly terminalAt?: string;
  }[];
  readonly conclusion: string;
}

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

export interface ArtifactFileResponse {
  readonly artifactId: string;
  readonly path: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly text: string;
}

export interface CheckOutputResponse {
  readonly gradingId: string;
  readonly checkId: string;
  readonly stream: "stdout" | "stderr";
  readonly digest: string;
  readonly byteLength: number;
  readonly observedBytes: number;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly text: string;
}

export interface DeliveryProofView {
  readonly format: "grounds.delivery-proof/v1";
  readonly generatedAt: string;
  readonly task: {
    readonly definitionId: string;
    readonly revisionId: string;
    readonly seq: number;
    readonly kind: "coding" | "working";
    readonly summary: string;
    readonly criteria: readonly { readonly id: string; readonly statement: string }[];
    readonly verificationCommands?: readonly VerificationCommandView[];
  };
  readonly run: {
    readonly id: string;
    readonly workId?: string;
    readonly status: string;
    readonly workerMode: string;
    readonly createdAt: string;
    readonly terminalAt?: string;
    readonly manifestDigest?: string;
    readonly frozenAt?: string;
  };
  readonly execution: {
    readonly autonomy: AutonomyLevel;
    readonly interventionCount: number;
    readonly interventions: readonly {
      readonly kind: string;
      readonly actor: string;
      readonly startedAt: string;
      readonly endedAt?: string;
      readonly reason?: string;
    }[];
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
    readonly candidates: readonly {
      readonly id: string;
      readonly ref?: string;
      readonly status: "intact" | "ref-changed" | "unavailable" | "unknown";
      readonly tag: "unchanged" | "moved" | "missing" | "unknown";
      readonly recordedCommit?: string;
      readonly remoteCommit?: string;
      readonly protection: { readonly level: "protected" | "unprotected" | "unknown" };
      readonly reason?: string;
    }[];
    readonly artifacts: readonly {
      readonly id: string;
      readonly slot: string;
      readonly verified: boolean;
      readonly files: readonly { readonly path: string; readonly digest: string; readonly byteLength: number }[];
    }[];
  };
  readonly acceptance: {
    readonly conclusion: "accepted" | "rejected" | "pending";
    readonly disputed: boolean;
    readonly adoptedGradingId?: string;
    readonly graderRevision?: RevisionRef;
    readonly judgeMetadata?: JudgeMetadataView;
    readonly checks?: readonly {
      readonly id: string;
      readonly argv: readonly string[];
      readonly workdir?: string;
      readonly status: "passed" | "failed";
      readonly exitCode: number;
      readonly durationMs: number;
      readonly stdoutDigest?: string;
      readonly stdoutBytes?: number;
      readonly stdoutComplete?: boolean;
      readonly stderrDigest?: string;
      readonly stderrBytes?: number;
      readonly stderrComplete?: boolean;
    }[];
    readonly criteria?: readonly {
      readonly criterionId: string;
      readonly statement: string;
      readonly independent: CriterionJudgment;
      readonly reconciliation: CriterionReconciliation;
      readonly final: CriterionJudgment;
      readonly rationale: string;
      readonly evidence: readonly string[];
    }[];
  };
  readonly warnings: readonly string[];
}

export interface DeliveryProofResponse {
  readonly format?: "md" | "json";
  readonly proof: DeliveryProofView;
  readonly markdown: string;
}
