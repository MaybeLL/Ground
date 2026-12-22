// Deep driver module orchestrating built-in Pi Judge independent gates for both
// CLI (`grounds grade pi-judge`) and Local Web Workbench (`grounds ui`).
// Owns request-gate + PiJudgeService.run coordination, in-process background task
// tracking, AbortController cancellation, active-process reconciliation, and clean
// shutdown so entry layers remain pure thin shells.
import type { Digest, GradingRecord, Id, RuntimePolicy } from "../domain/index.js";
import type { Grading, GradingState } from "../application/grading.js";
import { fail, succeed, type Outcome } from "../application/outcome.js";
import type { PiJudgeRunResult, PiJudgeService } from "../application/pi-judge.js";

export interface PiJudgeGateDriverDeps {
  readonly grading: Grading;
  readonly piJudge: PiJudgeService;
}

export type PiJudgeGateGraderSelection =
  | { readonly definitionId: Id; readonly revisionId: Id }
  | "builtin-pi-judge";

export interface PiJudgeGateRunInput {
  readonly requestId: string;
  readonly taskRunId: Id;
  readonly grader?: PiJudgeGateGraderSelection;
  readonly materials?: { id: Id; digest: Digest }[];
  readonly runtimePolicy?: RuntimePolicy;
  readonly repositoryPath?: string;
  readonly timeoutMs?: number;
}

export interface PiJudgeGateSyncResult {
  readonly gradingId: Id;
  readonly requestSeq: number;
  readonly taskRunId: Id;
  readonly result: PiJudgeRunResult;
}

export interface PiJudgeGateLaunchResult {
  readonly gradingId: Id;
  readonly taskRunId: Id;
  readonly requestSeq: number;
  readonly status: "running";
  readonly alreadyRunning: boolean;
}

export interface PiJudgeGateReconcileResult {
  readonly gradingId: string;
  readonly status: "not-started" | "active" | "reconciled" | "already-terminal";
  readonly gradingStatus: GradingRecord["status"];
  readonly orphanCleaned?: boolean;
  readonly detail?: string;
}

interface InFlightGate {
  readonly controller: AbortController;
  promise: Promise<void>;
}

export class PiJudgeGateDriver {
  private readonly inFlight = new Map<string, InFlightGate>();

  constructor(private readonly deps: PiJudgeGateDriverDeps) {}

  /** True if this process is currently executing the given grading ID. */
  isInFlight(gradingId: string): boolean {
    return this.inFlight.has(gradingId);
  }

  /**
   * Synchronous gate execution for CLI usage: requests the gate, registers an
   * AbortController for signal/shutdown tracking, awaits PiJudgeService.run,
   * and returns the frozen grading result.
   */
  async runSync(input: PiJudgeGateRunInput): Promise<Outcome<PiJudgeGateSyncResult>> {
    const req = await this.deps.grading.requestGate({
      requestId: input.requestId,
      taskRunId: input.taskRunId,
      grader: input.grader ?? "builtin-pi-judge",
      ...(input.materials ? { materials: input.materials } : {}),
    });
    if (!req.ok) return req;

    const { gradingId, requestSeq, taskRunId } = req.value;
    if (this.inFlight.has(gradingId)) {
      return fail("conflict", `gate ${gradingId} is already running in this process`);
    }

    const existing = await this.deps.grading.getGrading(gradingId);
    if (!existing.ok) return existing;
    if (existing.value.status !== "running") {
      return fail("conflict", `gate ${gradingId} is already ${existing.value.status}`);
    }
    if (existing.value.evaluator) {
      return fail(
        "conflict",
        `gate ${gradingId} already has an evaluator registered; reconcile or cancel it before starting a new gate`,
      );
    }

    if (this.inFlight.has(gradingId)) {
      return fail("conflict", `gate ${gradingId} is already running in this process`);
    }

    const controller = new AbortController();
    const entry: InFlightGate = { controller, promise: Promise.resolve() };
    this.inFlight.set(gradingId, entry);

    let runOutcome: Outcome<PiJudgeRunResult> | undefined;
    let runError: unknown;
    const settled = (async () => {
      try {
        runOutcome = await this.deps.piJudge.run({
          gradingId,
          ...(input.runtimePolicy ? { runtimePolicy: input.runtimePolicy } : {}),
          ...(input.repositoryPath ? { repositoryPath: input.repositoryPath } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          signal: controller.signal,
        });
      } catch (err) {
        runError = err;
      } finally {
        if (this.inFlight.get(gradingId) === entry) {
          this.inFlight.delete(gradingId);
        }
      }
    })();
    entry.promise = settled;

    await settled;
    if (runError !== undefined) throw runError;
    if (!runOutcome) return fail("unavailable", `gate ${gradingId} exited without a result`);
    if (!runOutcome.ok) return runOutcome;

    return succeed({
      gradingId,
      requestSeq,
      taskRunId,
      result: runOutcome.value,
    });
  }

  /**
   * Asynchronous background gate execution for `grounds ui`: requests the gate,
   * ensures idempotency against in-flight runs and detects stale prior-host
   * evaluators, then launches PiJudgeService.run in the background without
   * blocking the HTTP response.
   */
  async launchAsync(input: PiJudgeGateRunInput): Promise<Outcome<PiJudgeGateLaunchResult>> {
    const req = await this.deps.grading.requestGate({
      requestId: input.requestId,
      taskRunId: input.taskRunId,
      grader: input.grader ?? "builtin-pi-judge",
      ...(input.materials ? { materials: input.materials } : {}),
    });
    if (!req.ok) return req;

    const { gradingId, taskRunId, requestSeq } = req.value;
    if (this.inFlight.has(gradingId)) {
      return succeed({
        gradingId,
        taskRunId,
        requestSeq,
        status: "running",
        alreadyRunning: true,
      });
    }

    const existing = await this.deps.grading.getGrading(gradingId);
    if (!existing.ok) return existing;
    if (existing.value.status !== "running") {
      return fail("conflict", `gate ${gradingId} is already ${existing.value.status}`);
    }
    if (existing.value.evaluator) {
      return fail(
        "conflict",
        `gate ${gradingId} already has an evaluator registered; reconcile or cancel it before starting a new gate`,
      );
    }

    // Re-check after async read to prevent duplicate launches under concurrent requests.
    if (this.inFlight.has(gradingId)) {
      return succeed({
        gradingId,
        taskRunId,
        requestSeq,
        status: "running",
        alreadyRunning: true,
      });
    }

    const controller = new AbortController();
    const entry: InFlightGate = { controller, promise: Promise.resolve() };
    this.inFlight.set(gradingId, entry);

    entry.promise = (async () => {
      try {
        const outcome = await this.deps.piJudge.run({
          gradingId,
          ...(input.runtimePolicy ? { runtimePolicy: input.runtimePolicy } : {}),
          ...(input.repositoryPath ? { repositoryPath: input.repositoryPath } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          signal: controller.signal,
        });
        if (!outcome.ok && !controller.signal.aborted) {
          process.stderr.write(
            `[grounds] pi-judge gate ${gradingId} ended with ${outcome.error.code}: ${outcome.error.message}\n`,
          );
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const message = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[grounds] pi-judge gate ${gradingId} failed unexpectedly: ${message}\n`);
        }
      } finally {
        if (this.inFlight.get(gradingId) === entry) {
          this.inFlight.delete(gradingId);
        }
      }
    })();

    return succeed({
      gradingId,
      taskRunId,
      requestSeq,
      status: "running",
      alreadyRunning: false,
    });
  }

  /**
   * Request grading cancellation in the ledger first, then abort any in-flight
   * AbortController owned by this driver so child processes / containers stop promptly.
   */
  async cancel(input: { readonly requestId: string; readonly gradingId: Id }): Promise<Outcome<GradingState>> {
    const res = await this.deps.grading.cancel({
      requestId: input.requestId,
      gradingId: input.gradingId,
    });
    if (res.ok) {
      this.inFlight.get(input.gradingId)?.controller.abort();
    }
    return res;
  }

  /**
   * Check whether a gate is actively running in this process; otherwise delegate
   * stale evaluator / orphan container reconciliation to PiJudgeService.
   */
  async reconcile(input: { readonly gradingId: string }): Promise<Outcome<PiJudgeGateReconcileResult>> {
    if (this.inFlight.has(input.gradingId)) {
      return succeed({
        gradingId: input.gradingId,
        status: "active",
        gradingStatus: "running",
        detail: "gate is actively running in this process",
      });
    }
    return this.deps.piJudge.reconcileStale({ gradingId: input.gradingId });
  }

  /**
   * Abort all in-flight Pi Judge gates and wait (bounded by timeoutMs) for cleanup
   * so host shutdown leaves zero orphan child processes or containers.
   */
  async shutdown(timeoutMs = 5_000): Promise<void> {
    const entries = [...this.inFlight.values()];
    if (entries.length === 0) return;

    for (const entry of entries) {
      entry.controller.abort();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(entries.map(e => e.promise)),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
