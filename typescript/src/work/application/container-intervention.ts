import {
  beginIntervention,
  endIntervention,
  executionAutonomy,
  isId,
  isText,
  type AutonomyLevel,
  type InterventionKind,
  type InterventionRecord,
  type IsolationLevel,
  type RuntimeBackend,
} from "../domain/index.js";
import type { LogChunk, RuntimeOwner, SandboxRuntimeV2, TerminalSession } from "../ports/index.js";
import { fail, fromRejection, succeed, type Outcome } from "./outcome.js";
import { once, type RequestContext } from "./requests.js";
import type { RuntimeRouter } from "./runtime-router.js";

export interface InterventionSummary {
  readonly runId: string;
  readonly executionId: string | null;
  readonly autonomy: AutonomyLevel;
  readonly inExperiment: boolean;
  readonly interventions: readonly InterventionRecord[];
  readonly runtime?: { readonly backend: RuntimeBackend; readonly isolation: IsolationLevel; readonly instanceId: string };
}

export interface StartedIntervention {
  readonly runId: string;
  readonly executionId: string;
  readonly interventionId: string;
  readonly kind: InterventionKind;
  readonly autonomy: AutonomyLevel;
  readonly startedAt: string;
}

export interface EndedIntervention {
  readonly runId: string;
  readonly executionId: string;
  readonly interventionId: string;
  readonly autonomy: AutonomyLevel;
  readonly endedAt: string;
}

export interface SteerResult extends StartedIntervention {
  readonly instruction: string;
  readonly stoppedJobId?: string;
}

export interface OpenedShell {
  readonly intervention: StartedIntervention;
  readonly session: TerminalSession;
}

export interface ContainerInterventionDeps {
  readonly ctx: RequestContext;
  readonly router?: RuntimeRouter;
  readonly ledgerId: () => Promise<string>;
}

/**
 * Application orchestrator for read-only container observation and two-tier
 * human intervention (ADR 0005 Section 4).
 *
 * Enforces core Grounds v2 invariants:
 * - Read-only log streaming never creates an intervention record or flips autonomy.
 * - Any write/interactive intervention (`container-shell`, `stop-and-steer`, `agent-takeover`)
 *   is auditable in the execution ledger and flips derived autonomy to `human-assisted`.
 * - Experiment (evaluation) runs and evaluator executions hard-reject all write interventions
 *   BEFORE touching any container runtime.
 */
export class ContainerIntervention {
  constructor(private readonly deps: ContainerInterventionDeps) {}

  async inspect(runId: string): Promise<Outcome<InterventionSummary>> {
    if (!isId(runId)) return fail("invalid", "provide a valid runId");
    return this.deps.ctx.units.run("read", async r => {
      const run = await r.taskRuns.get(runId);
      if (!run) return fail("not-found", "task run does not exist");
      const inExperiment = (await r.intents.listForSubject("start-experiment-member", "task_run", runId)).length > 0;
      const exec = await this.latestWorkerExecution(r, runId);
      const sandbox = run.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
      const runtime =
        sandbox?.runtime?.backend && sandbox.runtime.isolation
          ? { backend: sandbox.runtime.backend, isolation: sandbox.runtime.isolation, instanceId: sandbox.runtime.instanceId }
          : undefined;
      return succeed({
        runId,
        executionId: exec?.id ?? null,
        autonomy: exec ? executionAutonomy(exec) : "autonomous",
        inExperiment,
        interventions: exec?.interventions ?? [],
        ...(runtime ? { runtime } : {}),
      });
    });
  }

  /**
   * Read-only job log observation. Never records an intervention and never alters
   * `autonomy`, preserving pure `autonomous` runs during human monitoring.
   */
  async readLogs(input: {
    runId: string;
    jobId: string;
    runtime: SandboxRuntimeV2;
    fromCursor?: string;
  }): Promise<Outcome<{ readonly runId: string; readonly autonomy: AutonomyLevel; readonly chunks: readonly LogChunk[] }>> {
    if (!isId(input.runId) || !isId(input.jobId)) return fail("invalid", "provide valid runId and jobId");
    const state = await this.deps.ctx.units.run("read", async r => {
      const run = await r.taskRuns.get(input.runId);
      if (!run) return fail("not-found", "task run does not exist");
      const sandbox = run.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
      if (!sandbox?.runtime) return fail("conflict", "task run has no active container runtime");
      const exec = await this.latestWorkerExecution(r, input.runId);
      return succeed({
        sandboxId: sandbox.id,
        instanceId: sandbox.runtime.instanceId,
        autonomy: exec ? executionAutonomy(exec) : ("autonomous" as AutonomyLevel),
      });
    });
    if (!state.ok) return state;
    const owner: RuntimeOwner = { ledgerId: await this.deps.ledgerId(), sandboxId: state.value.sandboxId };
    const chunks: LogChunk[] = [];
    for await (const chunk of input.runtime.streamLogs(owner, state.value.instanceId, input.jobId, {
      ...(input.fromCursor ? { fromCursor: input.fromCursor } : {}),
      follow: false,
    })) {
      chunks.push(chunk);
    }
    return succeed({ runId: input.runId, autonomy: state.value.autonomy, chunks });
  }

  /** Record the start of an audited write/interactive intervention on a dev run. */
  async begin(input: {
    requestId: string;
    runId: string;
    kind: InterventionKind;
    actor: string;
    reason?: string;
  }): Promise<Outcome<StartedIntervention>> {
    if (!isId(input.requestId) || !isId(input.runId) || !isText(input.actor, 128)) {
      return fail("invalid", "provide valid requestId, runId and actor");
    }
    return once(
      this.deps.ctx,
      {
        requestId: input.requestId,
        kind: "begin-intervention",
        subject: { type: "task_run", id: input.runId },
        input,
      },
      async r => {
        const run = await r.taskRuns.get(input.runId, { lock: true });
        if (!run) return fail("not-found", "task run does not exist");
        const inExperiment = (await r.intents.listForSubject("start-experiment-member", "task_run", input.runId)).length > 0;
        if (inExperiment) return fail("forbidden", "evaluation batches forbid human intervention");
        const exec = await this.latestWorkerExecution(r, input.runId, true);
        if (!exec) return fail("conflict", "task run has no managed agent execution to intervene on");
        const at = this.deps.ctx.now();
        const interventionId = this.deps.ctx.newId();
        const decision = beginIntervention(exec, {
          id: interventionId,
          kind: input.kind,
          actor: input.actor,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          at,
          inExperiment,
        });
        if (!decision.ok) return fromRejection(decision.error);
        await r.executions.save(decision.value.state, exec.version);
        return succeed({
          runId: input.runId,
          executionId: exec.id,
          interventionId,
          kind: input.kind,
          autonomy: executionAutonomy(decision.value.state),
          startedAt: at,
        });
      },
    );
  }

  /** Close an open audited intervention record (idempotent). */
  async end(input: { requestId: string; runId: string; interventionId: string }): Promise<Outcome<EndedIntervention>> {
    if (!isId(input.requestId) || !isId(input.runId) || !isId(input.interventionId)) {
      return fail("invalid", "provide valid requestId, runId and interventionId");
    }
    return once(
      this.deps.ctx,
      {
        requestId: input.requestId,
        kind: "end-intervention",
        subject: { type: "task_run", id: input.runId },
        input,
      },
      async r => {
        const run = await r.taskRuns.get(input.runId, { lock: true });
        if (!run) return fail("not-found", "task run does not exist");
        const exec = await this.latestWorkerExecution(r, input.runId, true);
        if (!exec) return fail("conflict", "task run has no managed agent execution");
        const at = this.deps.ctx.now();
        const decision = endIntervention(exec, { id: input.interventionId, at });
        if (!decision.ok) return fromRejection(decision.error);
        if (decision.value.state.version !== exec.version) {
          await r.executions.save(decision.value.state, exec.version);
        }
        const record = decision.value.state.interventions?.find(i => i.id === input.interventionId);
        return succeed({
          runId: input.runId,
          executionId: exec.id,
          interventionId: input.interventionId,
          autonomy: executionAutonomy(decision.value.state),
          endedAt: record?.endedAt ?? at,
        });
      },
    );
  }

  /**
   * Level 1 escape hatch: open an interactive container shell on a dev run.
   * Validates eligibility (rejecting experiment/evaluator runs BEFORE touching the
   * container runtime) and verifies the container is running before recording the
   * audited `container-shell` intervention, so missing/failed shells never pollute
   * `autonomy` or leave orphan open interventions. Automatically closes the audit
   * record on `detach()`.
   */
  async openShell(input: {
    requestId: string;
    runId: string;
    actor: string;
    reason?: string;
    runtime: SandboxRuntimeV2;
    cwd?: string;
    argv?: readonly string[];
  }): Promise<Outcome<OpenedShell>> {
    if (!isId(input.requestId) || !isId(input.runId) || !isText(input.actor, 128)) {
      return fail("invalid", "provide valid requestId, runId and actor");
    }

    // 1. Pre-flight check inside a read transaction: reject experiment/evaluator/missing-container
    //    runs BEFORE touching the container runtime or mutating autonomy.
    const preflight = await this.deps.ctx.units.run("read", async r => {
      const run = await r.taskRuns.get(input.runId);
      if (!run) return fail("not-found", "task run does not exist");
      const inExperiment = (await r.intents.listForSubject("start-experiment-member", "task_run", input.runId)).length > 0;
      if (inExperiment) return fail("forbidden", "evaluation batches forbid human intervention");
      const exec = await this.latestWorkerExecution(r, input.runId);
      if (!exec) return fail("conflict", "task run has no managed agent execution to intervene on");
      if (exec.role !== "worker") return fail("forbidden", "evaluator executions forbid human intervention");
      const sandbox = run.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
      if (!sandbox?.runtime) return fail("conflict", "task run has no active container runtime");
      return succeed({ sandboxId: sandbox.id, instanceId: sandbox.runtime.instanceId });
    });
    if (!preflight.ok) return preflight;

    // 2. Verify live container state and open the shell BEFORE recording the intervention
    //    so runtime errors or stopped containers never flip autonomy to human-assisted.
    const owner: RuntimeOwner = { ledgerId: await this.deps.ledgerId(), sandboxId: preflight.value.sandboxId };
    let rawSession: TerminalSession;
    try {
      const observed = await input.runtime.observe(owner);
      if (!observed || observed.instanceId !== preflight.value.instanceId) {
        return fail("conflict", "recorded container instance is not present on this runtime");
      }
      if (observed.state !== "running") {
        return fail("conflict", `container ${preflight.value.instanceId} is ${observed.state}, not running`);
      }
      rawSession = await input.runtime.openInteractiveShell(owner, preflight.value.instanceId, {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.argv ? { argv: input.argv } : {}),
      });
    } catch (err) {
      return fail("unavailable", `failed to open interactive container shell: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. Record audited intervention; detach shell cleanly if the write transaction rejects.
    const started = await this.begin({
      requestId: input.requestId,
      runId: input.runId,
      kind: "container-shell",
      actor: input.actor,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    if (!started.ok) {
      await rawSession.detach().catch(() => {});
      return started;
    }

    const wrappedSession: TerminalSession = {
      ...rawSession,
      detach: async () => {
        await rawSession.detach();
        await this.end({
          requestId: `end-${started.value.interventionId}`,
          runId: input.runId,
          interventionId: started.value.interventionId,
        });
      },
    };
    return succeed({ intervention: started.value, session: wrappedSession });
  }

  /**
   * Level 2 escape hatch: stop a running autonomous job and record a steering
   * directive for continuation inside the same container.
   */
  async steer(input: {
    requestId: string;
    runId: string;
    actor: string;
    instruction: string;
    activeJob?: { readonly runtime: SandboxRuntimeV2; readonly jobId: string };
  }): Promise<Outcome<SteerResult>> {
    if (!isText(input.instruction, 1024)) return fail("invalid", "steering instruction is required");
    const started = await this.begin({
      requestId: input.requestId,
      runId: input.runId,
      kind: "stop-and-steer",
      actor: input.actor,
      reason: input.instruction,
    });
    if (!started.ok) return started;

    let stoppedJobId: string | undefined;
    if (input.activeJob) {
      const target = await this.deps.ctx.units.run("read", async r => {
        const run = await r.taskRuns.get(input.runId);
        const sandbox = run?.sandboxId ? await r.sandboxes.get(run.sandboxId) : undefined;
        return sandbox?.runtime ? { sandboxId: sandbox.id, instanceId: sandbox.runtime.instanceId } : undefined;
      });
      if (target) {
        const owner: RuntimeOwner = { ledgerId: await this.deps.ledgerId(), sandboxId: target.sandboxId };
        await input.activeJob.runtime.killJob(owner, target.instanceId, input.activeJob.jobId, true);
        stoppedJobId = input.activeJob.jobId;
      }
    }

    return succeed({
      ...started.value,
      instruction: input.instruction,
      ...(stoppedJobId ? { stoppedJobId } : {}),
    });
  }

  private async latestWorkerExecution(r: import("../ports/index.js").WorkRepositories, runId: string, lock = false) {
    const list = await r.executions.listByOwner({ type: "task_run", id: runId });
    const latest = list[list.length - 1];
    if (!latest) return undefined;
    return lock ? await r.executions.get(latest.id, { lock: true }) : latest;
  }
}
