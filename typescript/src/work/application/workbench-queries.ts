// Read-only aggregation service for the local Web Workbench (`grounds ui`, ADR 0011).
// Lives in the application layer so `entry/ui/` never touches SQL or ports directly,
// while preventing N+1 queries and keeping business derivations (autonomy, acceptance,
// isolation disclosure, artifact integrity) centralized in one authoritative module.
import {
  acceptanceOf,
  executionAutonomy,
  gateSubjectOf,
  isTerminal,
  parseEnvironmentContent,
  parseTaskContent,
  workConclusion,
  type Acceptance,
  type AgentExecution,
  type AutonomyLevel,
  type Definition,
  type GradingRecord,
  type IsolationLevel,
  type JsonValue,
  type RuntimeBackend,
  type Sandbox,
  type TaskRun,
  type VerificationCommand,
  type Work,
  type WorkConclusion,
} from "../domain/index.js";
import type { ArtifactRecord, RuntimeOwner, SandboxRuntimeV2 } from "../ports/index.js";
import { readBlobBytes, verifiedArtifact } from "./artifacts.js";
import { readExperiment } from "./experiment-plans.js";
import { fail, succeed, type Outcome } from "./outcome.js";
import type { RequestContext } from "./requests.js";
import type { RuntimeRouter } from "./runtime-router.js";

export interface RunSummaryCard {
  readonly runId: string;
  readonly workId: string | null;
  readonly taskId: string;
  readonly taskSummary: string;
  readonly taskKind: "coding" | "working";
  readonly status: TaskRun["status"];
  readonly workerMode: TaskRun["workerMode"];
  readonly autonomy: AutonomyLevel;
  readonly inExperiment: boolean;
  readonly createdAt: string;
  readonly terminalAt?: string;
  readonly runtime?: {
    readonly backend?: RuntimeBackend;
    readonly isolation?: IsolationLevel;
    readonly instanceId: string;
    readonly phase: Sandbox["phase"];
  };
  readonly execution?: {
    readonly executionId: string;
    readonly stage: AgentExecution["stage"];
    readonly wallDurationMs?: number;
    readonly totalTokens?: number;
    readonly usageCoverage?: string;
    readonly interventionCount: number;
  };
  readonly acceptance?: Acceptance;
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

export interface WorkListItem {
  readonly work: Work;
  readonly taskSummary: string;
  readonly taskKind: "coding" | "working";
  readonly runCount: number;
  readonly headStatus: TaskRun["status"] | null;
  readonly conclusion: WorkConclusion;
}

export interface AssetDefinitionView {
  readonly id: string;
  readonly name: string;
  readonly kind: Definition["kind"];
  readonly head: Definition["head"];
  readonly createdAt: string;
  readonly latestContent?: JsonValue;
}

export interface RunDetailView {
  readonly run: TaskRun;
  readonly task: {
    readonly definitionId: string;
    readonly revisionId: string;
    readonly seq: number;
    readonly summary: string;
    readonly kind: "coding" | "working";
    readonly context?: string;
    readonly criteria: readonly { readonly id: string; readonly statement: string }[];
    readonly verificationCommands?: readonly VerificationCommand[];
    readonly content: JsonValue;
  };
  readonly inExperiment: boolean;
  readonly autonomy: AutonomyLevel;
  readonly acceptance: Acceptance;
  readonly sandbox?: Sandbox;
  readonly executions: readonly AgentExecution[];
  readonly artifacts: readonly ArtifactRecord[];
  readonly gradings: readonly GradingRecord[];
}

export interface RuntimeLogTarget {
  readonly sandboxId: string;
  readonly instanceId: string;
  readonly backend: RuntimeBackend;
  readonly runtime: SandboxRuntimeV2;
  readonly jobId?: string;
  readonly owner: RuntimeOwner;
}

export interface WorkbenchQueriesDeps {
  readonly ctx: RequestContext;
  readonly router: RuntimeRouter;
  readonly ledgerId: () => Promise<string>;
}

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

function deriveRunAcceptance(
  run: TaskRun | undefined,
  taskContent: JsonValue | undefined,
  gradings: readonly GradingRecord[],
  hash: (text: string) => string,
): Acceptance {
  if (!run?.manifest) return { conclusion: "pending", disputed: false };
  const parsed = parseTaskContent(taskContent);
  if (!parsed.ok) return { conclusion: "pending", disputed: false };
  const subject = gateSubjectOf(run.taskRevision.revisionId, parsed.value, run.manifest.digest, hash);
  if (!subject.ok) return { conclusion: "pending", disputed: false };
  return acceptanceOf(gradings, subject.value);
}

export class WorkbenchQueries {
  constructor(private readonly deps: WorkbenchQueriesDeps) {}

  async overview(limit = 40): Promise<Outcome<{
    readonly activeRuns: readonly RunSummaryCard[];
    readonly awaitingReview: readonly RunSummaryCard[];
    readonly recentRuns: readonly RunSummaryCard[];
    readonly recentBatches: readonly BatchOverviewItem[];
  }>> {
    const [runsRes, batchesRes] = await Promise.all([
      this.listRunSummaries(limit),
      this.listBatches(20),
    ]);
    if (!runsRes.ok) return runsRes;
    if (!batchesRes.ok) return batchesRes;

    const activeRuns = runsRes.value.filter(r => !["delivered", "failed", "cancelled"].includes(r.status));
    const awaitingReview = runsRes.value.filter(
      r => r.status === "delivered" && !r.inExperiment && r.acceptance?.conclusion !== "accepted",
    );
    return succeed({
      activeRuns,
      awaitingReview,
      recentRuns: runsRes.value,
      recentBatches: batchesRes.value,
    });
  }

  async listWorks(limit = 100): Promise<Outcome<readonly WorkListItem[]>> {
    return this.deps.ctx.units.run("read", async r => {
      const works = await r.works.list(limit);
      const out: WorkListItem[] = [];
      for (const work of works) {
        const runs = await r.taskRuns.listByWork(work.id);
        const head = work.head ? runs.find(item => item.id === work.head) : undefined;
        const revRef = head?.taskRevision;
        const taskRev = revRef
          ? await r.definitions.getRevision(revRef.definitionId, revRef.revisionId)
          : await r.definitions.latestRevision(work.taskDefinitionId);
        const parsed = parseTaskContent(taskRev?.content);
        const headGates = head ? await r.gradings.listForTaskRun(head.id) : [];
        const headAcc = deriveRunAcceptance(head, taskRev?.content, headGates, this.deps.ctx.hash);
        const conclusion = work.closedFact?.conclusion ?? (head ? workConclusion(head.status, headAcc.conclusion) : "in-progress");
        out.push({
          work,
          taskSummary: parsed.ok ? parsed.value.summary : work.taskDefinitionId,
          taskKind: parsed.ok ? parsed.value.kind : "coding",
          runCount: runs.length,
          headStatus: head?.status ?? null,
          conclusion,
        });
      }
      return succeed(out);
    });
  }

  async listBatches(limit = 100): Promise<Outcome<readonly BatchOverviewItem[]>> {
    return this.deps.ctx.units.run("read", async r => {
      const batches = await r.experiments.list(limit);
      const defCache = new Map<string, Definition | undefined>();
      const getDef = async (id: string) => {
        if (!defCache.has(id)) defCache.set(id, await r.definitions.get(id));
        return defCache.get(id);
      };

      const items: BatchOverviewItem[] = [];
      for (const batch of batches) {
        const plan = await readExperiment(r, batch.experimentId);
        const progress = await r.experiments.memberProgress(batch.id);
        const suiteDef = await getDef(batch.suite.definitionId);
        const agentDef = await getDef(batch.agent.definitionId);

        let delivered = 0;
        let active = 0;
        let failed = 0;
        let cancelled = 0;
        for (const m of progress) {
          if (m.status === "delivered") delivered++;
          else if (m.status === "failed") failed++;
          else if (m.status === "cancelled") cancelled++;
          else if (m.status !== null) active++;
        }

        items.push({
          batchId: batch.id,
          experimentId: batch.experimentId,
          experimentName: plan?.name ?? batch.experimentId,
          suiteName: suiteDef?.name ?? batch.suite.definitionId,
          suiteRevisionId: batch.suite.revisionId,
          suiteSeq: batch.suite.seq,
          agentName: agentDef?.name ?? batch.agent.definitionId,
          agentRevisionId: batch.agent.revisionId,
          repeatCount: batch.repeatCount,
          planned: batch.members.length,
          delivered,
          active,
          failed,
          cancelled,
          cancelledBatch: Boolean(batch.cancelIntent),
          createdAt: batch.createdAt,
        });
      }
      return succeed(items);
    });
  }

  async inspectRunDetail(runId: string): Promise<Outcome<RunDetailView>> {
    return this.deps.ctx.units.run("read", async r => {
      const run = await r.taskRuns.get(runId);
      if (!run) return fail("not-found", `task run ${runId} does not exist`);

      const taskRev = await r.definitions.getRevision(run.taskRevision.definitionId, run.taskRevision.revisionId);
      const parsedTask = parseTaskContent(taskRev?.content);
      const inExperiment = (await r.intents.listForSubject("start-experiment-member", "task_run", run.id)).length > 0;
      const sandbox = run.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
      const executions = await r.executions.listByOwner({ type: "task_run", id: run.id });
      const latestExec = executions[executions.length - 1];
      const artifacts = await r.artifacts.listByTaskRun(run.id);
      const gradings = await r.gradings.listForTaskRun(run.id);
      const acceptance = deriveRunAcceptance(run, taskRev?.content, gradings, this.deps.ctx.hash);
      const taskContext = typeof (taskRev?.content as { context?: unknown } | undefined)?.context === "string"
        ? (taskRev!.content as { context: string }).context
        : undefined;

      return succeed({
        run,
        task: {
          definitionId: run.taskRevision.definitionId,
          revisionId: run.taskRevision.revisionId,
          seq: run.taskRevision.seq,
          summary: parsedTask.ok ? parsedTask.value.summary : run.taskRevision.definitionId,
          kind: parsedTask.ok ? parsedTask.value.kind : "coding",
          ...(taskContext !== undefined ? { context: taskContext } : {}),
          criteria: parsedTask.ok ? parsedTask.value.criteria : [],
          ...(parsedTask.ok && parsedTask.value.verificationCommands?.length
            ? { verificationCommands: parsedTask.value.verificationCommands }
            : {}),
          content: taskRev?.content ?? null,
        },
        inExperiment,
        autonomy: latestExec ? executionAutonomy(latestExec) : "autonomous",
        acceptance,
        ...(sandbox ? { sandbox } : {}),
        executions,
        artifacts,
        gradings,
      });
    });
  }

  async readArtifactFile(runId: string, artifactId: string, path: string): Promise<Outcome<{
    readonly artifactId: string;
    readonly path: string;
    readonly digest: string;
    readonly byteLength: number;
    readonly bytes: Uint8Array;
  }>> {
    return this.deps.ctx.units.run("read", async r => {
      const run = await r.taskRuns.get(runId);
      if (!run) return fail("not-found", `task run ${runId} does not exist`);
      const stored = await r.artifacts.get(artifactId);
      if (!stored || stored.runId !== runId) return fail("not-found", `artifact ${artifactId} not found on run ${runId}`);
      const verified = await verifiedArtifact(r, runId, stored.id, stored.receipt, this.deps.ctx.hash);
      if (!verified) return fail("unavailable", "artifact receipt or blob integrity could not be verified");
      const file = verified.files.find(f => f.path === path);
      if (!file) return fail("not-found", `file ${path} is not part of artifact ${artifactId}`);
      if (file.content.byteLength > MAX_PREVIEW_BYTES) {
        return fail("invalid", `file ${path} exceeds preview limit (${MAX_PREVIEW_BYTES} bytes)`);
      }
      const bytes = await readBlobBytes(r.blobs, file.content);
      if (!bytes) return fail("unavailable", `blob chunks missing for ${path}`);
      return succeed({
        artifactId: stored.id,
        path: file.path,
        digest: file.content.digest,
        byteLength: file.content.byteLength,
        bytes,
      });
    });
  }

  async readCheckOutput(input: {
    readonly gradingId: string;
    readonly checkId: string;
    readonly stream: "stdout" | "stderr";
    readonly maxBytes?: number;
  }): Promise<Outcome<{
    readonly gradingId: string;
    readonly checkId: string;
    readonly stream: "stdout" | "stderr";
    readonly digest: string;
    readonly byteLength: number;
    readonly observedBytes: number;
    readonly complete: boolean;
    readonly truncated: boolean;
    readonly text: string;
  }>> {
    if (input.stream !== "stdout" && input.stream !== "stderr") {
      return fail("invalid", "stream must be stdout or stderr");
    }
    const maxBytes = input.maxBytes ?? 256 * 1024;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      return fail("invalid", "maxBytes must be a non-negative integer");
    }
    return this.deps.ctx.units.run("read", async r => {
      const grading = await r.gradings.get(input.gradingId);
      if (!grading) return fail("not-found", `grading ${input.gradingId} does not exist`);
      const check = grading.checks?.find(c => c.id === input.checkId);
      if (!check) return fail("not-found", `check ${input.checkId} not found on grading ${input.gradingId}`);
      const ref = check[input.stream];
      if (!ref) return fail("not-found", `check ${input.checkId} has no ${input.stream} output`);

      const chunks: Uint8Array[] = [];
      let collected = 0;
      for (let i = 0; i < ref.chunkCount && collected < maxBytes; i++) {
        const chunk = await r.blobs.chunk(ref.digest, i);
        if (!chunk) return fail("unavailable", `blob chunk ${i} missing for check ${input.checkId} ${input.stream}`);
        const remaining = maxBytes - collected;
        chunks.push(chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk);
        collected += Math.min(chunk.byteLength, remaining);
      }
      const merged = new Uint8Array(collected);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
      return succeed({
        gradingId: grading.id,
        checkId: check.id,
        stream: input.stream,
        digest: ref.digest,
        byteLength: ref.byteLength,
        observedBytes: ref.observedBytes ?? ref.byteLength,
        complete: ref.complete,
        truncated: ref.byteLength > maxBytes || !ref.complete,
        text,
      });
    });
  }

  async listAssets(): Promise<Outcome<{
    readonly environments: readonly AssetDefinitionView[];
    readonly agents: readonly AssetDefinitionView[];
    readonly graders: readonly AssetDefinitionView[];
    readonly suites: readonly AssetDefinitionView[];
    readonly tasks: readonly AssetDefinitionView[];
  }>> {
    return this.deps.ctx.units.run("read", async r => {
      const loadKind = async (kind: Definition["kind"]): Promise<AssetDefinitionView[]> => {
        const defs = await r.definitions.list(kind);
        const out: AssetDefinitionView[] = [];
        for (const def of defs) {
          const rev = def.head.revisionId
            ? await r.definitions.getRevision(def.id, def.head.revisionId)
            : undefined;
          let latestContent = rev?.content;
          // Sanitize suite content in list view so huge base64 materials are not shipped eagerly
          if (kind === "suite" && latestContent && typeof latestContent === "object" && !Array.isArray(latestContent)) {
            const c = latestContent as { format?: string; name?: string; cases?: unknown[] };
            latestContent = {
              format: c.format ?? "grounds.evaluation-suite/v1",
              name: c.name ?? def.name,
              caseCount: Array.isArray(c.cases) ? c.cases.length : 0,
            };
          }
          // Verify environment content never leaks anything unexpected (already secret-free per ADR 0005)
          if (kind === "environment" && rev) {
            const parsed = parseEnvironmentContent(rev.content);
            if (parsed.ok) latestContent = parsed.value as unknown as JsonValue;
          }
          out.push({
            id: def.id,
            name: def.name,
            kind: def.kind,
            head: def.head,
            createdAt: def.createdAt,
            ...(latestContent !== undefined ? { latestContent } : {}),
          });
        }
        return out;
      };

      const [environments, agents, graders, suites, tasks] = await Promise.all([
        loadKind("environment"),
        loadKind("agent"),
        loadKind("grader"),
        loadKind("suite"),
        loadKind("task"),
      ]);
      return succeed({ environments, agents, graders, suites, tasks });
    });
  }

  /** Probe configured SandboxRuntimeV2 backends so the UI can show truthful local runtime status. */
  async runtimeStatus(): Promise<readonly {
    readonly backend: RuntimeBackend;
    readonly available: boolean;
    readonly isolation?: IsolationLevel;
    readonly reason?: string;
  }[]> {
    const backends: readonly RuntimeBackend[] = ["microsandbox", "docker", "host"];
    const out = [];
    for (const backend of backends) {
      const rt = await this.deps.router.getRuntime(backend);
      if (!rt.ok) {
        out.push({ backend, available: false, reason: rt.error.message });
        continue;
      }
      try {
        const desc = await rt.value.describe();
        out.push({ backend, available: true, isolation: desc.capabilities.isolation });
      } catch (err) {
        out.push({ backend, available: false, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  /** Resolve a run's live SandboxRuntimeV2 backend and active job ID for read-only SSE log streaming. */
  async resolveRuntimeTarget(runId: string): Promise<Outcome<RuntimeLogTarget>> {
    const state = await this.deps.ctx.units.run("read", async r => {
      const run = await r.taskRuns.get(runId);
      if (!run) return fail("not-found", `task run ${runId} does not exist`);
      const sandbox = run.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
      if (!sandbox?.runtime?.backend) {
        return fail("conflict", "task run has no SandboxRuntimeV2 container attached");
      }
      const execs = await r.executions.listByOwner({ type: "task_run", id: run.id });
      const latestExec = execs[execs.length - 1];
      return succeed({
        sandboxId: sandbox.id,
        instanceId: sandbox.runtime.instanceId,
        backend: sandbox.runtime.backend,
        ...(latestExec?.sessionRef ? { jobId: latestExec.sessionRef } : {}),
      });
    });
    if (!state.ok) return state;

    const rt = await this.deps.router.getRuntime(state.value.backend);
    if (!rt.ok) return rt;
    return succeed({
      sandboxId: state.value.sandboxId,
      instanceId: state.value.instanceId,
      backend: state.value.backend,
      runtime: rt.value,
      ...(state.value.jobId ? { jobId: state.value.jobId } : {}),
      owner: { ledgerId: await this.deps.ledgerId(), sandboxId: state.value.sandboxId },
    });
  }

  private async listRunSummaries(limit: number): Promise<Outcome<RunSummaryCard[]>> {
    return this.deps.ctx.units.run("read", async r => {
      const runs = await r.taskRuns.listRecent(limit);
      const cards: RunSummaryCard[] = [];
      for (const run of runs) {
        const taskRev = await r.definitions.getRevision(run.taskRevision.definitionId, run.taskRevision.revisionId);
        const parsed = parseTaskContent(taskRev?.content);
        const inExperiment = (await r.intents.listForSubject("start-experiment-member", "task_run", run.id)).length > 0;
        const sandbox = run.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
        const execs = await r.executions.listByOwner({ type: "task_run", id: run.id });
        const latest = execs[execs.length - 1];
        const gates = isTerminal(run) && !inExperiment ? await r.gradings.listForTaskRun(run.id) : [];

        cards.push({
          runId: run.id,
          workId: run.workId ?? null,
          taskId: run.taskRevision.definitionId,
          taskSummary: parsed.ok ? parsed.value.summary : run.taskRevision.definitionId,
          taskKind: parsed.ok ? parsed.value.kind : "coding",
          status: run.status,
          workerMode: run.workerMode,
          autonomy: latest ? executionAutonomy(latest) : "autonomous",
          inExperiment,
          createdAt: run.createdAt,
          ...(run.terminalAt ? { terminalAt: run.terminalAt } : {}),
          ...(sandbox?.runtime
            ? {
                runtime: {
                  ...(sandbox.runtime.backend ? { backend: sandbox.runtime.backend } : {}),
                  ...(sandbox.runtime.isolation ? { isolation: sandbox.runtime.isolation } : {}),
                  instanceId: sandbox.runtime.instanceId,
                  phase: sandbox.phase,
                },
              }
            : {}),
          ...(latest
            ? {
                execution: {
                  executionId: latest.id,
                  stage: latest.stage,
                  ...(latest.metrics?.wallDurationMs !== undefined ? { wallDurationMs: latest.metrics.wallDurationMs } : {}),
                  ...(latest.metrics?.totalTokens !== undefined ? { totalTokens: latest.metrics.totalTokens } : {}),
                  ...(latest.metrics?.usageCoverage ? { usageCoverage: latest.metrics.usageCoverage } : {}),
                  interventionCount: latest.interventions?.length ?? 0,
                },
              }
            : {}),
          ...(gates.length > 0 || run.status === "delivered"
            ? { acceptance: deriveRunAcceptance(run, taskRev?.content, gates, this.deps.ctx.hash) }
            : {}),
        });
      }
      return succeed(cards);
    });
  }
}
