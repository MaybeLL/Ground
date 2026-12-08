// Outbound port for running the built-in two-tier Pi Agent Judge:
// 1. text-no-tools: clean standalone pi --no-tools process (zero fs/shell/MCP tools)
// 2. container-readonly: isolated SandboxRuntimeV2 container with RO mounts and --tools read,grep,find,ls
import type {
  ExecutionMetrics,
  IsolationLevel,
  JudgeIsolation,
  OciEnvironmentContent,
  RuntimeBackend,
  RuntimePolicy,
} from "../domain/index.js";

export interface PiJudgeFileEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable?: true;
}

export interface PiJudgeTextRequest {
  readonly gradingId: string;
  readonly prompt: string;
  readonly provider?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
}

export interface PiJudgeCandidateDelivery {
  readonly repositoryPath: string;
  readonly commit: string;
  readonly receipt: string;
}

export interface PiJudgeContainerRequest {
  readonly gradingId: string;
  readonly ledgerId: string;
  readonly prompt: string;
  readonly provider?: string;
  readonly model?: string;
  readonly piSource?: "auto" | "bundled" | "image" | "override";
  readonly environment: OciEnvironmentContent;
  readonly runtimePolicy?: RuntimePolicy;
  readonly deliveryFiles: readonly PiJudgeFileEntry[];
  readonly deliveryCandidate?: PiJudgeCandidateDelivery;
  readonly graderMaterials: readonly PiJudgeFileEntry[];
  readonly timeoutMs?: number;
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

export interface PiJudgePort {
  runTextNoTools(request: PiJudgeTextRequest): Promise<PiJudgeExecutionResult>;
  runContainerReadonly(request: PiJudgeContainerRequest): Promise<PiJudgeExecutionResult>;
}
