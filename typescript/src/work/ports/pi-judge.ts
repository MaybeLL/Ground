// Outbound port for running the built-in two-tier Pi Agent Judge:
// 1. text-no-tools: clean standalone pi --no-tools process (zero fs/shell/MCP tools)
// 2. container-readonly: isolated SandboxRuntimeV2 container with RO mounts and --tools read,grep,find,ls
import type {
  ExecutionMetrics,
  IsolationLevel,
  JudgeIsolation,
  MaterialRepository,
  OciEnvironmentContent,
  RuntimeBackend,
  RuntimePolicy,
  VerificationCommand,
} from "../domain/index.js";

export interface PiJudgeFileEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable?: true;
}

export interface PiJudgeTextRequest {
  readonly gradingId: string;
  readonly sandboxId?: string;
  readonly prompt: string;
  readonly provider?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface PiJudgeCandidateDelivery {
  /** Delivery item identity (e.g. `d-<runId>-<shortSha>`), used to verify GitDeliveryReceipt. */
  readonly id?: string;
  /** Optional subdirectory inside `/grounds-delivery` (e.g. `candidate-1`) to isolate multi-item manifests. */
  readonly subdir?: string;
  /** Local Git clone path when available; omitted when fetching solely from receipt remote. */
  readonly repositoryPath?: string;
  readonly commit: string;
  readonly receipt: string;
}

export interface PiJudgeContainerRequest {
  readonly gradingId: string;
  readonly ledgerId: string;
  /** Canonical sandbox identity shared between AgentExecution and the container runtime. */
  readonly sandboxId?: string;
  readonly prompt: string;
  readonly provider?: string;
  readonly model?: string;
  readonly piSource?: "auto" | "bundled" | "image" | "override";
  readonly environment: OciEnvironmentContent;
  readonly runtimePolicy?: RuntimePolicy;
  readonly deliveryFiles: readonly PiJudgeFileEntry[];
  readonly deliveryCandidate?: PiJudgeCandidateDelivery;
  /** Optional multiple frozen Git candidate deliveries, each exported without `.git` metadata. */
  readonly deliveryCandidates?: readonly PiJudgeCandidateDelivery[];
  /** Optional pinned read-only reference material repositories (exported without `.git`). */
  readonly materialRepositories?: readonly MaterialRepository[];
  readonly graderMaterials: readonly PiJudgeFileEntry[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface PiJudgeExecutionResult {
  readonly isolation: JudgeIsolation;
  readonly containerIsolation?: IsolationLevel;
  readonly runtimeBackend?: RuntimeBackend;
  readonly resolvedPiSource?: "bundled" | "image" | "override";
  readonly piVersion?: string;
  readonly exitCode: number;
  readonly providerFailed: boolean;
  readonly finalMessage: string;
  readonly rawStdout: Uint8Array;
  readonly rawStderr: Uint8Array;
  readonly normalizedEventsJsonl: Uint8Array;
  readonly metrics: ExecutionMetrics;
  readonly observedModel?: string;
  readonly observedToolCalls: number;
}

export interface PiJudgeLockHandle {
  release(): void;
}

export interface PiJudgeOrphanCleanupRequest {
  readonly ledgerId: string;
  readonly sandboxId: string;
  readonly runtimeBackend?: RuntimeBackend;
}

export interface PiJudgeChecksRequest {
  readonly gradingId: string;
  readonly ledgerId: string;
  /** Canonical check sandbox identity (distinct from the read-only judge sandbox, e.g. `${sandboxId}-checks`). */
  readonly sandboxId: string;
  readonly environment: OciEnvironmentContent;
  readonly runtimePolicy?: RuntimePolicy;
  readonly commands: readonly VerificationCommand[];
  readonly deliveryFiles: readonly PiJudgeFileEntry[];
  readonly deliveryCandidates?: readonly PiJudgeCandidateDelivery[];
  readonly materialRepositories?: readonly MaterialRepository[];
  readonly signal?: AbortSignal;
}

export interface PiJudgeCheckCommandOutcome {
  readonly id: string;
  readonly argv: readonly string[];
  readonly workdir?: string;
  /** Trustworthy exit code when `timedOut === false` and `infraError === undefined`. */
  readonly exitCode?: number;
  readonly timedOut: boolean;
  readonly infraError?: string;
  readonly durationMs: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly stdoutObservedBytes: number;
  readonly stderrObservedBytes: number;
  readonly stdoutComplete: boolean;
  readonly stderrComplete: boolean;
}

export interface PiJudgeChecksResult {
  readonly runtimeBackend: RuntimeBackend;
  readonly containerIsolation: IsolationLevel;
  readonly results: readonly PiJudgeCheckCommandOutcome[];
  readonly aborted?: boolean;
}

export interface PiJudgePort {
  runTextNoTools(request: PiJudgeTextRequest): Promise<PiJudgeExecutionResult>;
  runContainerReadonly(request: PiJudgeContainerRequest): Promise<PiJudgeExecutionResult>;
  /** Execute deterministic verification commands in an isolated disposable container before blind review. */
  runVerificationChecks?(request: PiJudgeChecksRequest): Promise<PiJudgeChecksResult>;
  /** Acquire a non-blocking cross-process liveness lock for `gradingId`; returns `null` when held by a live runner. */
  tryAcquireLock?(gradingId: string): PiJudgeLockHandle | null;
  /** Observe and destroy any orphaned container left behind by a crashed Pi Judge execution. */
  cleanupOrphan?(request: PiJudgeOrphanCleanupRequest): Promise<boolean>;
}
