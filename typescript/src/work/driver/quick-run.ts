// Reusable single-command quick-run orchestration (ADR 0007 S4).
// Lives in the driver layer so both CLI (`grounds work quick-run`) and future
// Web Workbench (`grounds ui`) invoke the exact same workflow without duplicating
// multi-step request coordination in entry adapters.
import type { RuntimePolicy, TaskKind } from "../domain/index.js";
import type { ProviderName } from "../ports/index.js";
import type { AgentDefinitions } from "../application/agent-definitions.js";
import type { Artifacts } from "../application/artifacts.js";
import type { EnvironmentDefinitions } from "../application/environment-definitions.js";
import { succeed, type Outcome } from "../application/outcome.js";
import type { TaskDefinitions } from "../application/task-definitions.js";
import type { TaskExecution } from "../application/task-execution.js";
import type { SandboxV2RunResult, SandboxV2TaskRunner } from "./sandbox-v2-task-runner.js";

export interface QuickRunDeps {
  readonly environments: EnvironmentDefinitions;
  readonly agents: AgentDefinitions;
  readonly tasks: TaskDefinitions;
  readonly exec: TaskExecution;
  readonly v2Driver: SandboxV2TaskRunner;
  readonly artifacts?: Artifacts;
}

export interface QuickRunInput {
  readonly requestId: string;
  readonly title: string;
  readonly kind: TaskKind;
  readonly criteria?: readonly { id?: string; statement: string }[];
  readonly context?: string;
  readonly repository?: { readonly remote: string; readonly baseline: string };
  readonly repositoryPath: string;
  readonly policy: RuntimePolicy;
  readonly useHost: boolean;
  readonly environmentId?: string;
  readonly envName?: string;
  readonly image?: string;
  readonly agentId?: string;
  readonly agentRevisionId?: string;
  readonly agentName?: string;
  readonly provider?: ProviderName;
  readonly model?: string;
  readonly capture?: "final-message" | "files";
  readonly outputSlot?: string;
  readonly timeoutMs?: number;
  readonly workspaceHostDir?: string;
  readonly defaultHostWorkdir: string;
}

export interface QuickRunResult extends SandboxV2RunResult {
  readonly workId: string;
  readonly taskId: string;
  readonly environmentId: string;
  readonly agentId: string;
  readonly artifactId?: string;
  readonly answerPath?: string;
  readonly answerPreview?: string;
}

export class QuickRunWorkflow {
  constructor(private readonly deps: QuickRunDeps) {}

  async run(input: QuickRunInput, overrides?: { readonly v2Driver?: SandboxV2TaskRunner }): Promise<Outcome<QuickRunResult>> {
    const op = input.requestId;
    const v2Driver = overrides?.v2Driver ?? this.deps.v2Driver;

    let envId = input.environmentId;
    if (!envId) {
      const envRes = input.useHost
        ? await this.deps.environments.publishHost({
            requestId: `${op}-env`,
            name: input.envName ?? "quick-host",
            workdir: input.workspaceHostDir ?? input.defaultHostWorkdir,
            expectedSeq: 0,
          })
        : await this.deps.environments.publishOci({
            requestId: `${op}-env`,
            name: input.envName ?? "quick-oci",
            image: input.image ?? "node:22-alpine",
            network: { mode: "default" },
            expectedSeq: 0,
          });
      if (!envRes.ok) return envRes;
      envId = envRes.value.environmentId;
    }

    let agentId = input.agentId;
    let agentRevisionId = input.agentRevisionId;
    if (!agentId) {
      const provider: ProviderName = input.provider ?? "pi";
      const agRes = await this.deps.agents.publish({
        requestId: `${op}-agent`,
        name: input.agentName ?? `quick-${provider}`,
        provider,
        ...(input.model ? { model: input.model } : {}),
        expectedSeq: 0,
      });
      if (!agRes.ok) return agRes;
      agentId = agRes.value.agentId;
      agentRevisionId = agRes.value.revisionId;
    }

    const capture = input.capture ?? (input.kind === "working" ? "final-message" : undefined);
    const outputs = input.kind === "working"
      ? [{ key: input.outputSlot ?? "answer", required: true, capture: (capture === "files" ? "files" : "final-message") as "final-message" | "files" }]
      : undefined;

    const crit = input.criteria && input.criteria.length > 0 ? input.criteria.map(c => ({ ...c })) : [{ statement: input.title }];
    const taskRes = await this.deps.tasks.createTask({
      requestId: `${op}-task`,
      kind: input.kind,
      summary: input.title,
      criteria: crit,
      ...(outputs ? { outputs } : {}),
      ...(input.context ? { context: input.context } : {}),
      ...(input.repository ? { repository: input.repository } : {}),
      environmentDefinitionId: envId,
    });
    if (!taskRes.ok) return taskRes;

    const started = await this.deps.exec.startWork({
      requestId: `${op}-work`,
      taskDefinitionId: taskRes.value.taskId,
      taskRevisionId: taskRes.value.revisionId,
      workerMode: "managed",
      agent: {
        definitionId: agentId,
        ...(agentRevisionId ? { revisionId: agentRevisionId } : {}),
        repositoryPath: input.repositoryPath,
      },
    });
    if (!started.ok) return started;

    const ran = await v2Driver.run({
      runId: started.value.runId,
      policy: input.policy,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.workspaceHostDir ? { workspaceHostDir: input.workspaceHostDir } : {}),
    });
    if (!ran.ok) return ran;

    let previewFields: { artifactId?: string; answerPath?: string; answerPreview?: string } = {};
    if (ran.value.status === "delivered" && this.deps.artifacts) {
      const read = await this.deps.artifacts.readText(ran.value.runId, { maxBytes: 4096 });
      if (read.ok) {
        const trimmed = read.value.text.trim();
        const preview = trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
        previewFields = {
          artifactId: read.value.artifactId,
          answerPath: read.value.path,
          answerPreview: preview,
        };
      }
    }

    return succeed({
      workId: started.value.workId,
      taskId: taskRes.value.taskId,
      environmentId: envId,
      agentId,
      ...ran.value,
      ...previewFields,
    });
  }
}
