import {
  Activity,
  ChevronRight,
  Clock,
  Cpu,
  GitBranch,
  GitCompareArrows,
  Layers,
  Lock,
  Terminal,
} from "lucide-react";
import type { OverviewResponse, RunSummaryCard, WorkListItem } from "../api/types";
import { IsolationBadge, StatusBadge } from "../components/Badges";
import { formatDurationMs, formatTimestamp, formatTokens, shortId } from "../utils/format";

interface OverviewPageProps {
  overview: OverviewResponse | null;
  works: readonly WorkListItem[];
  onOpenEvaluations: () => void;
  onOpenCompare: (batchIds: readonly string[]) => void;
  onOpenRun: (workId: string | null, runId: string) => void;
}

export function OverviewPage({ overview, works, onOpenEvaluations, onOpenCompare, onOpenRun }: OverviewPageProps) {
  if (!overview) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-10 text-center text-xs text-slate-400">
        Loading workspace overview…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        {[
          { label: "Active Concurrent Runs", val: overview.activeRuns.length, cls: "text-indigo-300", icon: Activity },
          { label: "Awaiting Review", val: overview.awaitingReview.length, cls: "text-amber-300", icon: Clock },
          { label: "Tracked Works", val: works.length, cls: "text-cyan-300", icon: GitBranch },
          { label: "Experiment Batches", val: overview.recentBatches.length, cls: "text-emerald-300", icon: Layers },
        ].map(card => {
          const Icon = card.icon;
          return (
            <div key={card.label} className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 flex items-center justify-between">
              <div>
                <div className="text-[11px] uppercase tracking-wider text-slate-400">{card.label}</div>
                <div className={`text-2xl font-mono font-bold mt-1 ${card.cls}`}>{card.val}</div>
              </div>
              <Icon className="h-5 w-5 text-slate-600" />
            </div>
          );
        })}
      </div>

      {/* Active Concurrent Runs Board */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Active Concurrent Containers &amp; Runs ({overview.activeRuns.length})
          </h2>
          <span className="text-[11px] text-slate-500">Click any card to inspect live SSE logs, diffs, or attach xterm</span>
        </div>

        {overview.activeRuns.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/30 p-7 text-center text-xs text-slate-500">
            No active runs right now. Launch a Quick Run or start a Work from the CLI to monitor live containers here.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {overview.activeRuns.map(run => (
              <ActiveRunCard key={run.runId} run={run} onOpen={() => onOpenRun(run.workId, run.runId)} />
            ))}
          </div>
        )}
      </div>

      {/* Awaiting Review Queue */}
      {overview.awaitingReview.length > 0 && (
        <div className="rounded-xl border border-amber-500/35 bg-amber-950/10 overflow-hidden">
          <div className="px-4 py-3 border-b border-amber-500/25 flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-200">
              Awaiting Human Review ({overview.awaitingReview.length})
            </h2>
            <span className="text-[11px] text-amber-300/70">Delivered dev runs not yet accepted</span>
          </div>
          <div className="divide-y divide-amber-500/15">
            {overview.awaitingReview.map(run => (
              <button
                key={run.runId}
                type="button"
                onClick={() => onOpenRun(run.workId, run.runId)}
                className="w-full px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-left text-xs hover:bg-amber-500/5 transition-colors"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-100 truncate">{run.taskSummary}</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono text-slate-300">{run.taskKind}</span>
                    {run.runtime?.isolation && <IsolationBadge tag={run.runtime.isolation} />}
                    {run.autonomy === "human-assisted" && (
                      <span className="rounded bg-amber-500/20 border border-amber-500/40 px-1.5 py-0.5 text-[10px] font-mono text-amber-200">
                        human-assisted
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-slate-400">
                    {shortId(run.runId, 12)} · delivered {formatTimestamp(run.terminalAt ?? run.createdAt)}
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 shrink-0">
                  Review Delivery
                  <ChevronRight className="h-3.5 w-3.5" />
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Works & Recent Runs 2-Column Layout */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Works Table */}
        <div className="xl:col-span-7 rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              Works ({works.length})
            </h2>
            <span className="text-[11px] text-slate-500">Click to inspect refinement chain &amp; diffs</span>
          </div>
          {works.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">No Works created yet.</div>
          ) : (
            <div className="divide-y divide-slate-800/70">
              {works.slice(0, 15).map(item => (
                <button
                  key={item.work.id}
                  type="button"
                  onClick={() => onOpenRun(item.work.id, item.work.head)}
                  className="w-full px-4 py-3 text-left flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-slate-900/80 transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-100 truncate">{item.taskSummary}</span>
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono text-slate-300">
                        {item.taskKind}
                      </span>
                      <StatusBadge status={item.conclusion} />
                    </div>
                    <div className="text-[11px] font-mono text-slate-500">
                      work {shortId(item.work.id, 10)} · {item.runCount} round{item.runCount === 1 ? "" : "s"} · {formatTimestamp(item.work.createdAt)}
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 text-slate-600 shrink-0" />
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Recent Runs + Batches */}
        <div className="xl:col-span-5 space-y-5">
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Recent Runs ({overview.recentRuns.length})
              </h2>
              <Cpu className="h-3.5 w-3.5 text-slate-500" />
            </div>
            {overview.recentRuns.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">No task runs recorded yet.</div>
            ) : (
              <div className="divide-y divide-slate-800/70 max-h-80 overflow-y-auto">
                {overview.recentRuns.slice(0, 12).map(run => (
                  <button
                    key={run.runId}
                    type="button"
                    onClick={() => onOpenRun(run.workId, run.runId)}
                    className="w-full px-4 py-2.5 text-left flex items-center justify-between gap-2 text-xs hover:bg-slate-900/80 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-slate-200 truncate">{run.taskSummary}</span>
                        <StatusBadge status={run.status} />
                      </div>
                      <div className="text-[10px] font-mono text-slate-500 mt-0.5 flex items-center gap-2">
                        <span>{shortId(run.runId, 10)}</span>
                        <span>{formatDurationMs(run.execution?.wallDurationMs)}</span>
                        <span>{formatTokens(run.execution?.totalTokens)} tok</span>
                      </div>
                    </div>
                    <ChevronRight className="h-3.5 w-3.5 text-slate-600 shrink-0" />
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Recent Batches ({overview.recentBatches.length})
              </h2>
              <div className="flex items-center gap-1.5">
                {overview.recentBatches.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => onOpenCompare([overview.recentBatches[0]!.batchId, overview.recentBatches[1]!.batchId])}
                    className="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 px-2 py-0.5 text-[10px] font-medium text-indigo-200"
                  >
                    <GitCompareArrows className="h-3 w-3" />
                    Compare
                  </button>
                )}
                <button
                  type="button"
                  onClick={onOpenEvaluations}
                  className="rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                >
                  All →
                </button>
              </div>
            </div>
            {overview.recentBatches.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">No experiment batches yet.</div>
            ) : (
              <div className="divide-y divide-slate-800/70">
                {overview.recentBatches.slice(0, 6).map(b => (
                  <div key={b.batchId} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-200 truncate">{b.experimentName}</div>
                      <div className="text-[10px] font-mono text-slate-500 truncate">
                        {b.suiteName} v{b.suiteSeq} · {b.agentName}
                      </div>
                    </div>
                    <span className="font-mono text-[11px] text-emerald-300 shrink-0">
                      {b.delivered}/{b.planned}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function ActiveRunCard({ run, onOpen }: { run: RunSummaryCard; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="text-left rounded-xl border border-slate-800 hover:border-indigo-500/50 bg-slate-900/60 hover:bg-slate-900 p-4 space-y-3 transition-colors"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-slate-100 truncate">{run.taskSummary}</div>
          <div className="text-[10px] font-mono text-slate-500 mt-0.5">
            {shortId(run.runId, 12)} · {run.taskKind}
          </div>
        </div>
        <StatusBadge status={run.status} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {run.runtime?.isolation && <IsolationBadge tag={run.runtime.isolation} />}
        <span
          className={`rounded border px-1.5 py-0.5 text-[10px] font-mono ${
            run.autonomy === "autonomous"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              : "border-amber-500/40 bg-amber-500/15 text-amber-200"
          }`}
        >
          {run.autonomy}
        </span>
        {run.inExperiment && (
          <span className="inline-flex items-center gap-1 rounded border border-violet-500/35 bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-mono text-violet-200">
            <Lock className="h-2.5 w-2.5" />
            eval
          </span>
        )}
      </div>

      <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[11px] font-mono text-slate-400">
        <span>{run.runtime?.backend ?? run.workerMode}</span>
        <span className="inline-flex items-center gap-1 text-indigo-300">
          {!run.inExperiment && run.runtime && <Terminal className="h-3 w-3" />}
          Inspect →
        </span>
      </div>
    </button>
  );
}
