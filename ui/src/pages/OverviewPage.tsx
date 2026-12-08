import {
  Activity,
  ArrowRight,
  ChevronRight,
  Clock,
  Cpu,
  FlaskConical,
  GitBranch,
  GitCompareArrows,
  Layers,
  Lock,
  Play,
  Radar,
  Sparkles,
  Terminal,
  Upload,
} from "lucide-react";
import type { OverviewResponse, RunSummaryCard, WorkListItem } from "../api/types";
import { IsolationBadge, StatusBadge } from "../components/Badges";
import { useI18n } from "../i18n";
import { formatDurationMs, formatTimestamp, formatTokens, shortId } from "../utils/format";

interface OverviewPageProps {
  overview: OverviewResponse | null;
  works: readonly WorkListItem[];
  onOpenQuickRun: () => void;
  onOpenEvaluations: () => void;
  onOpenAssets: () => void;
  onOpenCompare: (batchIds: readonly string[]) => void;
  onOpenRun: (workId: string | null, runId: string) => void;
}

export function OverviewPage({
  overview,
  works,
  onOpenQuickRun,
  onOpenEvaluations,
  onOpenAssets,
  onOpenCompare,
  onOpenRun,
}: OverviewPageProps) {
  const { t } = useI18n();

  if (!overview) {
    return (
      <div className="rounded-2xl g-card p-12 text-center text-sm g-text-muted">
        {t("overview.loading")}
      </div>
    );
  }

  const isFreshWorkspace =
    overview.activeRuns.length === 0 &&
    overview.recentRuns.length === 0 &&
    overview.recentBatches.length === 0 &&
    works.length === 0;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          {
            label: t("overview.kpi.activeRuns"),
            val: overview.activeRuns.length,
            dot: overview.activeRuns.length > 0 ? "bg-indigo-500" : "bg-slate-300 dark:bg-slate-600",
            icon: Activity,
          },
          {
            label: t("overview.kpi.awaitingReview"),
            val: overview.awaitingReview.length,
            dot: overview.awaitingReview.length > 0 ? "bg-amber-500" : "bg-slate-300 dark:bg-slate-600",
            icon: Clock,
          },
          {
            label: t("overview.kpi.trackedWorks"),
            val: works.length,
            dot: works.length > 0 ? "bg-sky-500" : "bg-slate-300 dark:bg-slate-600",
            icon: GitBranch,
          },
          {
            label: t("overview.kpi.batches"),
            val: overview.recentBatches.length,
            dot: overview.recentBatches.length > 0 ? "bg-emerald-500" : "bg-slate-300 dark:bg-slate-600",
            icon: Layers,
          },
        ].map(card => {
          const Icon = card.icon;
          return (
            <div key={card.label} className="rounded-2xl g-card px-5 py-4 flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-xs font-medium g-text-muted">
                  <span className={`h-2 w-2 rounded-full ${card.dot}`} />
                  {card.label}
                </div>
                <div className="text-2xl font-semibold tracking-tight tabular-nums g-text mt-1.5">{card.val}</div>
              </div>
              <div className="h-9 w-9 rounded-xl g-subtle border flex items-center justify-center shrink-0">
                <Icon className="h-4 w-4 g-text-muted" />
              </div>
            </div>
          );
        })}
      </div>

      {isFreshWorkspace ? (
        <div className="rounded-2xl g-card p-7 lg:p-8 space-y-6">
          <div className="space-y-1.5 max-w-2xl">
            <div className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] px-3 py-1 text-xs font-medium text-[var(--accent-text)]">
              <Sparkles className="h-3.5 w-3.5" />
              {t("overview.fresh.badge")}
            </div>
            <h2 className="text-xl font-semibold tracking-tight g-text pt-1">{t("overview.fresh.title")}</h2>
            <p className="text-sm g-text-secondary leading-relaxed">{t("overview.fresh.desc")}</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <button
              type="button"
              onClick={onOpenQuickRun}
              className="group text-left rounded-2xl border g-divider g-subtle p-5 hover:border-[var(--accent-border)] hover:bg-[var(--bg-surface)] transition-all flex flex-col justify-between gap-4"
            >
              <div className="space-y-2.5">
                <div className="h-10 w-10 rounded-xl bg-indigo-500/12 border border-indigo-500/25 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
                  <Play className="h-4 w-4 fill-current" />
                </div>
                <div className="text-sm font-semibold g-text">{t("overview.fresh.quickRunTitle")}</div>
                <p className="text-xs g-text-secondary leading-relaxed">{t("overview.fresh.quickRunDesc")}</p>
              </div>
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--accent)] group-hover:translate-x-0.5 transition-transform">
                {t("overview.fresh.quickRunCta")}
                <ArrowRight className="h-3.5 w-3.5" />
              </span>
            </button>

            <button
              type="button"
              onClick={onOpenEvaluations}
              className="group text-left rounded-2xl border g-divider g-subtle p-5 hover:border-[var(--accent-border)] hover:bg-[var(--bg-surface)] transition-all flex flex-col justify-between gap-4"
            >
              <div className="space-y-2.5">
                <div className="h-10 w-10 rounded-xl bg-emerald-500/12 border border-emerald-500/25 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
                  <Upload className="h-4 w-4" />
                </div>
                <div className="text-sm font-semibold g-text">{t("overview.fresh.suiteTitle")}</div>
                <p className="text-xs g-text-secondary leading-relaxed">{t("overview.fresh.suiteDesc")}</p>
              </div>
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400 group-hover:translate-x-0.5 transition-transform">
                {t("overview.fresh.suiteCta")}
                <ArrowRight className="h-3.5 w-3.5" />
              </span>
            </button>

            <button
              type="button"
              onClick={onOpenAssets}
              className="group text-left rounded-2xl border g-divider g-subtle p-5 hover:border-[var(--accent-border)] hover:bg-[var(--bg-surface)] transition-all flex flex-col justify-between gap-4"
            >
              <div className="space-y-2.5">
                <div className="h-10 w-10 rounded-xl bg-sky-500/12 border border-sky-500/25 flex items-center justify-center text-sky-600 dark:text-sky-400">
                  <Radar className="h-4 w-4" />
                </div>
                <div className="text-sm font-semibold g-text">{t("overview.fresh.assetsTitle")}</div>
                <p className="text-xs g-text-secondary leading-relaxed">{t("overview.fresh.assetsDesc")}</p>
              </div>
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-sky-600 dark:text-sky-400 group-hover:translate-x-0.5 transition-transform">
                {t("overview.fresh.assetsCta")}
                <ArrowRight className="h-3.5 w-3.5" />
              </span>
            </button>
          </div>
        </div>
      ) : (
        <>
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold g-text">
                {t("overview.activeTitle")}
                <span className="ml-2 font-mono text-xs font-normal g-text-muted">({overview.activeRuns.length})</span>
              </h2>
              <span className="text-xs g-text-muted">{t("overview.activeHint")}</span>
            </div>

            {overview.activeRuns.length === 0 ? (
              <div className="rounded-2xl g-card p-6 flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs g-text-muted">{t("overview.noActive")}</span>
                <button
                  type="button"
                  onClick={onOpenQuickRun}
                  className="inline-flex items-center gap-1.5 rounded-lg g-btn-secondary px-3 py-1.5 text-xs font-medium"
                >
                  <Play className="h-3 w-3" />
                  {t("overview.startQuickRun")}
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {overview.activeRuns.map(run => (
                  <ActiveRunCard key={run.runId} run={run} onOpen={() => onOpenRun(run.workId, run.runId)} />
                ))}
              </div>
            )}
          </section>

          {overview.awaitingReview.length > 0 && (
            <section className="rounded-2xl border border-amber-500/35 bg-amber-500/[0.06] overflow-hidden">
              <div className="px-5 py-3.5 border-b border-amber-500/20 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-amber-800 dark:text-amber-200">
                  {t("overview.awaitingTitle", { count: overview.awaitingReview.length })}
                </h2>
                <span className="text-xs text-amber-700/80 dark:text-amber-300/75">{t("overview.awaitingHint")}</span>
              </div>
              <div className="divide-y divide-amber-500/15">
                {overview.awaitingReview.map(run => (
                  <button
                    key={run.runId}
                    type="button"
                    onClick={() => onOpenRun(run.workId, run.runId)}
                    className="w-full px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-amber-500/[0.06] transition-colors"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold g-text truncate">{run.taskSummary}</span>
                        <span className="rounded-full g-subtle border px-2 py-0.5 text-[11px] font-mono g-text-secondary">
                          {run.taskKind}
                        </span>
                        {run.runtime?.isolation && <IsolationBadge tag={run.runtime.isolation} />}
                        {run.autonomy === "human-assisted" && (
                          <span className="rounded-full bg-amber-500/15 border border-amber-500/35 px-2 py-0.5 text-[11px] font-mono text-amber-800 dark:text-amber-200">
                            human-assisted
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-mono g-text-muted">
                        {shortId(run.runId, 12)} · {t("overview.deliveredAt", { time: formatTimestamp(run.terminalAt ?? run.createdAt) })}
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/12 px-3 py-1.5 text-xs font-semibold text-amber-800 dark:text-amber-200 shrink-0">
                      {t("overview.reviewDelivery")}
                      <ChevronRight className="h-3.5 w-3.5" />
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <section className="xl:col-span-7 rounded-2xl g-card overflow-hidden">
              <div className="px-5 py-3.5 border-b g-divider flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold g-text">
                  {t("overview.worksTitle")} <span className="font-mono text-xs font-normal g-text-muted ml-1">({works.length})</span>
                </h2>
                <span className="text-xs g-text-muted">{t("overview.worksHint")}</span>
              </div>
              {works.length === 0 ? (
                <div className="p-8 text-center text-xs g-text-muted">{t("overview.noWorks")}</div>
              ) : (
                <div className="divide-y g-divider">
                  {works.slice(0, 15).map(item => (
                    <button
                      key={item.work.id}
                      type="button"
                      onClick={() => onOpenRun(item.work.id, item.work.head)}
                      className="w-full px-5 py-3.5 text-left flex flex-wrap items-center justify-between gap-2 g-hover transition-colors"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium g-text truncate">{item.taskSummary}</span>
                          <span className="rounded-full g-subtle border px-2 py-0.5 text-[10px] font-mono g-text-secondary">
                            {item.taskKind}
                          </span>
                          <StatusBadge status={item.conclusion} />
                        </div>
                        <div className="text-xs font-mono g-text-muted">
                          work {shortId(item.work.id, 10)} · {t("overview.rounds", { count: item.runCount })} ·{" "}
                          {formatTimestamp(item.work.createdAt)}
                        </div>
                      </div>
                      <ChevronRight className="h-4 w-4 g-text-faint shrink-0" />
                    </button>
                  ))}
                </div>
              )}
            </section>

            <div className="xl:col-span-5 space-y-5">
              <section className="rounded-2xl g-card overflow-hidden">
                <div className="px-5 py-3.5 border-b g-divider flex items-center justify-between">
                  <h2 className="text-sm font-semibold g-text">
                    {t("overview.recentRunsTitle")}{" "}
                    <span className="font-mono text-xs font-normal g-text-muted ml-1">({overview.recentRuns.length})</span>
                  </h2>
                  <Cpu className="h-4 w-4 g-text-faint" />
                </div>
                {overview.recentRuns.length === 0 ? (
                  <div className="p-6 text-center text-xs g-text-muted">{t("overview.noRuns")}</div>
                ) : (
                  <div className="divide-y g-divider max-h-80 overflow-y-auto">
                    {overview.recentRuns.slice(0, 12).map(run => (
                      <button
                        key={run.runId}
                        type="button"
                        onClick={() => onOpenRun(run.workId, run.runId)}
                        className="w-full px-5 py-3 text-left flex items-center justify-between gap-2 g-hover transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium g-text truncate">{run.taskSummary}</span>
                            <StatusBadge status={run.status} />
                          </div>
                          <div className="text-[11px] font-mono g-text-muted mt-0.5 flex items-center gap-2">
                            <span>{shortId(run.runId, 10)}</span>
                            <span>·</span>
                            <span>{formatDurationMs(run.execution?.wallDurationMs)}</span>
                            <span>·</span>
                            <span>{formatTokens(run.execution?.totalTokens)} tok</span>
                          </div>
                        </div>
                        <ChevronRight className="h-3.5 w-3.5 g-text-faint shrink-0" />
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <section className="rounded-2xl g-card overflow-hidden">
                <div className="px-5 py-3.5 border-b g-divider flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold g-text flex items-center gap-2">
                    <FlaskConical className="h-4 w-4 g-text-faint" />
                    {t("overview.recentBatchesTitle")}
                  </h2>
                  <div className="flex items-center gap-1.5">
                    {overview.recentBatches.length >= 2 && (
                      <button
                        type="button"
                        onClick={() => onOpenCompare([overview.recentBatches[0]!.batchId, overview.recentBatches[1]!.batchId])}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent-text)]"
                      >
                        <GitCompareArrows className="h-3 w-3" />
                        {t("overview.compare")}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={onOpenEvaluations}
                      className="rounded-lg g-btn-secondary px-2.5 py-1 text-[11px] font-medium"
                    >
                      {t("overview.all")}
                    </button>
                  </div>
                </div>
                {overview.recentBatches.length === 0 ? (
                  <div className="p-6 text-center text-xs g-text-muted">{t("overview.noBatches")}</div>
                ) : (
                  <div className="divide-y g-divider">
                    {overview.recentBatches.slice(0, 6).map(b => (
                      <div key={b.batchId} className="px-5 py-3 flex items-center justify-between gap-2 text-xs">
                        <div className="min-w-0">
                          <div className="font-medium g-text truncate">{b.experimentName}</div>
                          <div className="text-[11px] font-mono g-text-muted truncate">
                            {b.suiteName} v{b.suiteSeq} · {b.agentName}
                          </div>
                        </div>
                        <span className="font-mono text-xs font-medium text-emerald-600 dark:text-emerald-400 shrink-0">
                          {b.delivered}/{b.planned}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function ActiveRunCard({ run, onOpen }: { run: RunSummaryCard; onOpen: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onOpen}
      className="text-left rounded-2xl g-card hover:border-[var(--accent-border)] p-5 space-y-3.5 transition-all"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-semibold g-text truncate">{run.taskSummary}</div>
          <div className="text-[11px] font-mono g-text-muted mt-0.5">
            {shortId(run.runId, 12)} · {run.taskKind}
          </div>
        </div>
        <StatusBadge status={run.status} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {run.runtime?.isolation && <IsolationBadge tag={run.runtime.isolation} />}
        <span
          className={`rounded-full border px-2.5 py-0.5 text-[11px] font-mono ${
            run.autonomy === "autonomous"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-200"
          }`}
        >
          {run.autonomy}
        </span>
        {run.inExperiment && (
          <span className="inline-flex items-center gap-1 rounded-full border border-violet-500/30 bg-violet-500/12 px-2 py-0.5 text-[11px] font-mono text-violet-700 dark:text-violet-300">
            <Lock className="h-2.5 w-2.5" />
            eval
          </span>
        )}
      </div>

      <div className="pt-2.5 border-t g-divider flex items-center justify-between text-xs font-mono g-text-muted">
        <span>{run.runtime?.backend ?? run.workerMode}</span>
        <span className="inline-flex items-center gap-1 font-sans font-semibold text-[var(--accent)]">
          {!run.inExperiment && run.runtime && <Terminal className="h-3.5 w-3.5" />}
          {t("overview.inspect")}
        </span>
      </div>
    </button>
  );
}
