import { Fragment, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  FileText,
  GitCompareArrows,
  Search,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type {
  ArtifactFileResponse,
  BatchOverviewItem,
  CaseDiffDelta,
  CaseDiffRow,
  CaseRepeatSnapshot,
  ExperimentComparisonReport,
  GradingRecordView,
  RunDetailView,
} from "../api/types";
import { ComparabilityBadge, DeltaBadge, GradeBadge, IsolationBadge, StatusBadge } from "../components/Badges";
import {
  dimensionKey,
  DurationComparisonChart,
  QualityStackedBarChart,
  TokenComparisonChart,
} from "../components/Charts";
import { useI18n } from "../i18n";
import { formatDurationMs, formatTimestamp, formatTokens, shortId } from "../utils/format";

interface ComparePageProps {
  batches: readonly BatchOverviewItem[];
  selectedBatchIds: readonly string[];
  onChangeSelectedBatches: (ids: readonly string[]) => void;
}

type DeltaFilter = "all" | Exclude<CaseDiffDelta, "baseline">;

interface CachedRunEvidence {
  loading: boolean;
  error?: string;
  detail?: RunDetailView;
  previewFile?: ArtifactFileResponse;
}

function rowOverallDelta(row: CaseDiffRow): Exclude<CaseDiffDelta, "baseline"> {
  const candidateDeltas = row.batches.slice(1).map(b => b.deltaVsBaseline);
  if (candidateDeltas.includes("regressed")) return "regressed";
  if (candidateDeltas.includes("error")) return "error";
  if (candidateDeltas.includes("mixed")) return "mixed";
  if (candidateDeltas.includes("improved")) return "improved";
  return "unchanged";
}

function categoryIndexFor(row: CaseDiffRow, category: string): number {
  if (row.scale.form !== "category") return 0;
  const idx = row.scale.categories.indexOf(category);
  return idx >= 0 ? idx : 0;
}

export function ComparePage({ batches, selectedBatchIds, onChangeSelectedBatches }: ComparePageProps) {
  const { t } = useI18n();
  const [report, setReport] = useState<ExperimentComparisonReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeRequirement, setActiveRequirement] = useState<string>("");
  const [telemetryMode, setTelemetryMode] = useState<"worker" | "judge">("worker");
  const [deltaFilter, setDeltaFilter] = useState<DeltaFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [runCache, setRunCache] = useState<Record<string, CachedRunEvidence>>({});

  const batchKey = selectedBatchIds.join(",");

  useEffect(() => {
    if (selectedBatchIds.length < 2) {
      setReport(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .compareBatches(selectedBatchIds)
      .then(res => {
        if (cancelled) return;
        setReport(res);
        const allDimKeys = Array.from(new Set(res.batches.flatMap(b => b.dimensions.map(d => dimensionKey(d)))));
        setActiveRequirement(prev => (prev && allDimKeys.includes(prev) ? prev : (allDimKeys[0] ?? "")));
      })
      .catch(err => {
        if (cancelled) return;
        setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [batchKey]);

  const dimensionOptions = useMemo(() => {
    if (!report) return [];
    const seen = new Map<string, { key: string; requirement: string; graderShort: string }>();
    for (const b of report.batches) {
      for (const d of b.dimensions) {
        const k = dimensionKey(d);
        if (!seen.has(k)) {
          seen.set(k, {
            key: k,
            requirement: d.requirement,
            graderShort: `${shortId(d.grader.definitionId, 6)} v${d.grader.seq}`,
          });
        }
      }
    }
    const items = Array.from(seen.values());
    const dupReqs = new Set(
      items.filter((it, idx) => items.findIndex(o => o.requirement === it.requirement) !== idx).map(it => it.requirement),
    );
    return items.map(it => ({
      key: it.key,
      label: dupReqs.has(it.requirement) ? `${it.requirement} (${it.graderShort})` : it.requirement,
    }));
  }, [report]);

  const filterCounts = useMemo(() => {
    const counts: Record<DeltaFilter, number> = { all: 0, improved: 0, regressed: 0, mixed: 0, error: 0, unchanged: 0 };
    if (!report) return counts;
    for (const row of report.caseDiffs) {
      counts.all++;
      counts[rowOverallDelta(row)]++;
    }
    return counts;
  }, [report]);

  const filteredRows = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.caseDiffs.filter(row => {
      if (deltaFilter !== "all" && rowOverallDelta(row) !== deltaFilter) return false;
      if (q && !row.caseKey.toLowerCase().includes(q) && !row.requirementKey.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [report, deltaFilter, searchQuery]);

  const loadRunEvidence = async (runId: string) => {
    if (runCache[runId]?.detail || runCache[runId]?.loading) return;
    setRunCache(prev => ({ ...prev, [runId]: { loading: true } }));
    try {
      const detail = await api.inspectRun(runId);
      let previewFile: ArtifactFileResponse | undefined;
      const firstArt = detail.artifacts[0];
      const preferredFile =
        firstArt?.files.find(f => f.path.endsWith(".md") || f.path.endsWith(".txt") || f.path.includes("answer")) ??
        firstArt?.files[0];
      if (firstArt && preferredFile) {
        try {
          previewFile = await api.readArtifactFile(runId, firstArt.id, preferredFile.path);
        } catch {
          // non-fatal
        }
      }
      setRunCache(prev => ({
        ...prev,
        [runId]: { loading: false, detail, ...(previewFile ? { previewFile } : {}) },
      }));
    } catch (err) {
      setRunCache(prev => ({
        ...prev,
        [runId]: { loading: false, error: err instanceof Error ? err.message : String(err) },
      }));
    }
  };

  const toggleExpandRow = (row: CaseDiffRow) => {
    const key = `${row.caseKey}\0${row.requirementKey}`;
    if (expandedRowKey === key) {
      setExpandedRowKey(null);
      return;
    }
    setExpandedRowKey(key);
    for (const batchEntry of row.batches) {
      for (const rep of batchEntry.repeats) {
        if (rep.runId) void loadRunEvidence(rep.runId);
      }
    }
  };

  const addBatch = (batchId: string) => {
    if (!batchId || selectedBatchIds.includes(batchId)) return;
    onChangeSelectedBatches([...selectedBatchIds, batchId]);
  };
  const removeBatch = (batchId: string) => onChangeSelectedBatches(selectedBatchIds.filter(id => id !== batchId));
  const makeBaseline = (batchId: string) =>
    onChangeSelectedBatches([batchId, ...selectedBatchIds.filter(id => id !== batchId)]);

  const unselectedBatches = batches.filter(b => !selectedBatchIds.includes(b.batchId));

  return (
    <div className="space-y-6">
      {/* Batch Selection Bar */}
      <div className="rounded-2xl g-card p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <GitCompareArrows className="h-4 w-4 text-[var(--accent)]" />
            <h2 className="text-sm font-semibold g-text">{t("compare.title", { count: selectedBatchIds.length })}</h2>
          </div>

          {unselectedBatches.length > 0 && (
            <select
              value=""
              onChange={e => addBatch(e.target.value)}
              className="rounded-xl g-input px-3 py-1.5 text-xs min-w-[220px]"
            >
              <option value="">{t("compare.addBatch")}</option>
              {unselectedBatches.map(b => (
                <option key={b.batchId} value={b.batchId}>
                  {b.experimentName} · {b.suiteName} v{b.suiteSeq} ({shortId(b.batchId, 8)})
                </option>
              ))}
            </select>
          )}
        </div>

        {selectedBatchIds.length === 0 ? (
          <p className="text-xs g-text-secondary">{t("compare.emptyHint")}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {selectedBatchIds.map((id, idx) => {
              const meta = batches.find(b => b.batchId === id);
              const isBase = idx === 0;
              return (
                <div
                  key={id}
                  className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs ${
                    isBase
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "g-subtle g-divider g-text"
                  }`}
                >
                  {isBase ? (
                    <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.2 text-[10px] font-mono font-bold text-white">
                      BASE
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => makeBaseline(id)}
                      title="Promote to Baseline"
                      className="rounded-full border g-divider bg-[var(--bg-surface)] px-1.5 py-0.2 text-[10px] font-mono g-text-muted hover:text-[var(--accent)] inline-flex items-center gap-1"
                    >
                      <ArrowUpDown className="h-2.5 w-2.5" />
                      #{idx + 1}
                    </button>
                  )}
                  <span className="font-medium">{meta?.experimentName ?? shortId(id, 10)}</span>
                  <span className="font-mono text-[11px] g-text-muted">{shortId(id, 8)}</span>
                  <button type="button" onClick={() => removeBatch(id)} className="g-text-muted hover:text-rose-500">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {selectedBatchIds.length < 2 && batches.length > 0 && (
          <div className="pt-3 border-t g-divider grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {batches.map(b => {
              const picked = selectedBatchIds.includes(b.batchId);
              return (
                <button
                  key={b.batchId}
                  type="button"
                  onClick={() => (picked ? removeBatch(b.batchId) : addBatch(b.batchId))}
                  className={`text-left rounded-xl border p-3.5 transition-all ${
                    picked ? "border-[var(--accent-border)] bg-[var(--accent-soft)]" : "g-subtle g-divider g-hover"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold g-text truncate">{b.experimentName}</span>
                    <span className="text-[11px] font-mono font-medium text-emerald-600 dark:text-emerald-400">
                      {b.delivered}/{b.planned}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono g-text-muted mt-1 truncate">
                    {b.suiteName} v{b.suiteSeq} · {b.agentName} · repeat×{b.repeatCount}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {loading && (
        <div className="rounded-2xl g-card p-12 text-center text-xs g-text-muted">{t("compare.loading")}</div>
      )}

      {error && (
        <div className="rounded-2xl border border-rose-500/35 bg-rose-500/10 p-4 text-xs text-rose-700 dark:text-rose-200 flex items-center gap-2.5">
          <ShieldAlert className="h-4 w-4 text-rose-500 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {report && !loading && (
        <>
          {/* Comparability Banner */}
          <div
            className={`rounded-2xl border p-4 space-y-2.5 ${
              report.comparability.status === "comparable"
                ? "border-emerald-500/35 bg-emerald-500/10"
                : report.comparability.status === "warning"
                  ? "border-amber-500/40 bg-amber-500/10"
                  : "border-rose-500/40 bg-rose-500/10"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                {report.comparability.status === "comparable" ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                ) : report.comparability.status === "warning" ? (
                  <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-rose-500 shrink-0" />
                )}
                <ComparabilityBadge status={report.comparability.status} />
                <span className="text-xs g-text">
                  {report.comparability.status === "comparable"
                    ? t("compare.comparableMsg")
                    : report.comparability.status === "warning"
                      ? t("compare.warningMsg")
                      : t("compare.incomparableMsg")}
                </span>
              </div>
              <span className="text-[11px] font-mono g-text-muted">
                {t("compare.comparedAt", { time: formatTimestamp(report.comparedAt) })}
              </span>
            </div>

            {report.comparability.issues.length > 0 && (
              <ul className="space-y-1.5 pt-2 border-t g-divider">
                {report.comparability.issues.map((issue, idx) => (
                  <li key={idx} className="flex items-start gap-2 text-xs">
                    <span
                      className={`mt-0.5 rounded-full px-2 py-0.2 text-[10px] font-mono uppercase font-semibold shrink-0 border ${
                        issue.severity === "error"
                          ? "bg-rose-500/15 text-rose-700 dark:text-rose-200 border-rose-500/35"
                          : "bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/35"
                      }`}
                    >
                      {issue.field}
                    </span>
                    <span className="g-text-secondary font-mono text-[11px] leading-relaxed">{issue.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Batch Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
            {report.batches.map((batch, idx) => {
              const isBase = batch.batchId === report.baselineBatchId;
              return (
                <div
                  key={batch.batchId}
                  className={`rounded-2xl g-card p-4 space-y-3 ${isBase ? "ring-1 ring-[var(--accent-border)]" : ""}`}
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold g-text truncate">{batch.experimentName}</span>
                      {isBase && (
                        <span className="rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2 py-0.2 text-[9px] font-mono font-bold text-[var(--accent-text)]">
                          BASE
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono g-text-muted mt-0.5">
                      #{idx + 1} · {shortId(batch.batchId, 10)} · repeat×{batch.repeatCount}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {batch.isolationTags.length > 0 ? (
                      batch.isolationTags.map(tag => <IsolationBadge key={tag} tag={tag} />)
                    ) : (
                      <IsolationBadge tag="isolation:unspecified" />
                    )}
                  </div>

                  <div className="grid grid-cols-3 gap-2 pt-2 border-t g-divider text-center">
                    <div className="rounded-xl g-subtle p-2">
                      <div className="text-xs font-mono font-bold text-emerald-600 dark:text-emerald-400">
                        {batch.counts.delivered}/{batch.counts.planned}
                      </div>
                      <div className="text-[10px] g-text-muted">{t("eval.stat.delivered")}</div>
                    </div>
                    <div className="rounded-xl g-subtle p-2">
                      <div className="text-xs font-mono font-bold text-[var(--accent)]">{batch.counts.fullyGraded}</div>
                      <div className="text-[10px] g-text-muted">{t("eval.stat.graded")}</div>
                    </div>
                    <div className="rounded-xl g-subtle p-2">
                      <div className="text-xs font-mono font-bold text-rose-600 dark:text-rose-400">
                        {batch.counts.failed + batch.counts.executionErrors}
                      </div>
                      <div className="text-[10px] g-text-muted">{t("eval.stat.errors")}</div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Quality Stacked Bar Chart */}
          <div className="rounded-2xl g-card p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b g-divider pb-3.5">
              <div>
                <h3 className="text-sm font-semibold g-text">{t("compare.qualityTitle")}</h3>
                <p className="text-xs g-text-muted mt-0.5">{t("compare.qualitySubtitle")}</p>
              </div>
              {dimensionOptions.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs g-text-muted">{t("compare.dimension")}</span>
                  {dimensionOptions.map(opt => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setActiveRequirement(opt.key)}
                      className={`rounded-lg px-2.5 py-1 text-xs font-mono border ${
                        activeRequirement === opt.key
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold"
                          : "g-subtle g-divider g-text-muted"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {activeRequirement ? (
              <QualityStackedBarChart
                batches={report.batches}
                selectedDimKey={activeRequirement}
                baselineBatchId={report.baselineBatchId}
              />
            ) : (
              <div className="text-xs g-text-muted py-4 text-center">{t("compare.noDimensions")}</div>
            )}
          </div>

          {/* Latency & Token Telemetry */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold uppercase tracking-wider g-text-muted">{t("compare.telemetryTitle")}</div>
              <div className="inline-flex rounded-xl border g-divider g-subtle p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setTelemetryMode("worker")}
                  className={`rounded-lg px-3 py-1 font-medium transition-all ${
                    telemetryMode === "worker" ? "bg-[var(--bg-surface)] g-text shadow-xs font-semibold" : "g-text-muted"
                  }`}
                >
                  {t("compare.workerExec")}
                </button>
                <button
                  type="button"
                  onClick={() => setTelemetryMode("judge")}
                  className={`rounded-lg px-3 py-1 font-medium transition-all ${
                    telemetryMode === "judge" ? "bg-[var(--bg-surface)] g-text shadow-xs font-semibold" : "g-text-muted"
                  }`}
                >
                  {t("compare.judgeOverhead")}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="rounded-2xl g-card p-5 space-y-3.5">
                <div className="flex items-center gap-2 text-xs font-semibold g-text">
                  <Clock className="h-4 w-4 text-cyan-500" />
                  <span>{telemetryMode === "worker" ? t("compare.workerDuration") : t("compare.judgeDuration")}</span>
                </div>
                <DurationComparisonChart batches={report.batches} baselineBatchId={report.baselineBatchId} mode={telemetryMode} />
              </div>

              <div className="rounded-2xl g-card p-5 space-y-3.5">
                <div className="flex items-center gap-2 text-xs font-semibold g-text">
                  <Cpu className="h-4 w-4 text-emerald-500" />
                  <span>{telemetryMode === "worker" ? t("compare.workerTokens") : t("compare.judgeTokens")}</span>
                </div>
                <TokenComparisonChart batches={report.batches} baselineBatchId={report.baselineBatchId} mode={telemetryMode} />
              </div>
            </div>
          </div>

          {/* Per-Case Diff Drill-Down */}
          <div className="rounded-2xl g-card overflow-hidden">
            <div className="p-5 border-b g-divider flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold g-text">{t("compare.caseDiffTitle")}</h3>
                <p className="text-xs g-text-muted mt-0.5">{t("compare.caseDiffSubtitle")}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="h-3.5 w-3.5 g-text-faint absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder={t("compare.filterPlaceholder")}
                    className="rounded-xl g-input pl-8 pr-3 py-1.5 text-xs w-48"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { id: "all", label: t("compare.filter.all") },
                      { id: "improved", label: t("compare.filter.improved") },
                      { id: "regressed", label: t("compare.filter.regressed") },
                      { id: "mixed", label: t("compare.filter.mixed") },
                      { id: "error", label: t("compare.filter.error") },
                      { id: "unchanged", label: t("compare.filter.unchanged") },
                    ] as const
                  ).map(pill => (
                    <button
                      key={pill.id}
                      type="button"
                      onClick={() => setDeltaFilter(pill.id)}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-medium border transition-colors ${
                        deltaFilter === pill.id
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold"
                          : "g-subtle g-divider g-text-muted"
                      }`}
                    >
                      {pill.label} <span className="font-mono text-[10px] opacity-80">({filterCounts[pill.id]})</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b g-divider g-subtle text-[11px] font-semibold uppercase tracking-wider g-text-muted">
                    <th className="py-3 pl-4 pr-2 w-8" />
                    <th className="py-3 px-3">{t("compare.col.caseReq")}</th>
                    {report.batches.map((b, idx) => (
                      <th key={b.batchId} className="py-3 px-3 min-w-[200px]">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate max-w-[160px] g-text">{b.experimentName}</span>
                          {idx === 0 && (
                            <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 text-[9px] font-mono text-[var(--accent-text)]">
                              BASE
                            </span>
                          )}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y g-divider text-xs">
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={report.batches.length + 2} className="py-10 text-center g-text-muted">
                        {t("compare.noMatchingCases")}
                      </td>
                    </tr>
                  ) : (
                    filteredRows.map(row => {
                      const rowKey = `${row.caseKey}\0${row.requirementKey}`;
                      const expanded = expandedRowKey === rowKey;
                      return (
                        <Fragment key={rowKey}>
                          <tr
                            onClick={() => toggleExpandRow(row)}
                            className={`cursor-pointer transition-colors ${expanded ? "bg-[var(--accent-soft)]" : "g-hover"}`}
                          >
                            <td className="py-3.5 pl-4 pr-2 g-text-muted">
                              {expanded ? <ChevronDown className="h-4 w-4 text-[var(--accent)]" /> : <ChevronRight className="h-4 w-4" />}
                            </td>
                            <td className="py-3.5 px-3">
                              <div className="font-mono font-semibold g-text">{row.caseKey}</div>
                              <div className="text-[11px] font-mono g-text-muted mt-0.5">{row.requirementKey}</div>
                            </td>
                            {row.batches.map((entry, idx) => {
                              const firstRep = entry.repeats[0];
                              return (
                                <td key={entry.batchId} className="py-3.5 px-3 align-top">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {entry.repeats.length <= 1 ? (
                                      <GradeBadge
                                        grade={firstRep?.grade}
                                        categoryIndex={
                                          firstRep?.grade?.form === "category" ? categoryIndexFor(row, firstRep.grade.category) : 0
                                        }
                                      />
                                    ) : (
                                      entry.repeats.map(rep => (
                                        <GradeBadge
                                          key={rep.repeatIndex}
                                          grade={rep.grade}
                                          categoryIndex={rep.grade?.form === "category" ? categoryIndexFor(row, rep.grade.category) : 0}
                                        />
                                      ))
                                    )}
                                    {idx > 0 && <DeltaBadge delta={entry.deltaVsBaseline} />}
                                  </div>
                                  <div className="mt-1 flex items-center gap-2 text-[11px] font-mono g-text-muted">
                                    <span>{formatDurationMs(entry.meanDurationMs)}</span>
                                    <span>·</span>
                                    <span>{entry.meanTotalTokens !== null ? `${formatTokens(entry.meanTotalTokens)} tok` : "no tok"}</span>
                                  </div>
                                </td>
                              );
                            })}
                          </tr>

                          {expanded && (
                            <tr className="g-subtle">
                              <td colSpan={report.batches.length + 2} className="p-5 border-t g-divider">
                                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                                  {row.batches.map((entry, idx) => {
                                    const batchMeta = report.batches.find(b => b.batchId === entry.batchId);
                                    return (
                                      <div
                                        key={entry.batchId}
                                        className={`rounded-2xl g-card p-4 space-y-3 ${idx === 0 ? "ring-1 ring-[var(--accent-border)]" : ""}`}
                                      >
                                        <div className="flex items-center justify-between gap-2 border-b g-divider pb-2.5">
                                          <div className="flex items-center gap-2 min-w-0">
                                            <span className="text-xs font-semibold g-text truncate">
                                              {batchMeta?.experimentName ?? shortId(entry.batchId, 10)}
                                            </span>
                                            {idx === 0 ? (
                                              <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-mono font-semibold text-[var(--accent-text)]">
                                                BASELINE
                                              </span>
                                            ) : (
                                              <DeltaBadge delta={entry.deltaVsBaseline} />
                                            )}
                                          </div>
                                          <span className="font-mono text-[11px] g-text-muted">
                                            {t("compare.repeats", { count: entry.repeats.length })}
                                          </span>
                                        </div>

                                        {entry.repeats.map(rep => (
                                          <RepeatEvidenceCard
                                            key={rep.repeatIndex}
                                            row={row}
                                            rep={rep}
                                            cached={rep.runId ? runCache[rep.runId] : undefined}
                                          />
                                        ))}
                                      </div>
                                    );
                                  })}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function RepeatEvidenceCard({
  row,
  rep,
  cached,
}: {
  row: CaseDiffRow;
  rep: CaseRepeatSnapshot;
  cached?: CachedRunEvidence;
}) {
  const { t } = useI18n();
  const matchingGrading: GradingRecordView | undefined = cached?.detail?.gradings.find(g => g.id === rep.gradingId);
  const jm = matchingGrading?.judgeMetadata;

  return (
    <div className="rounded-xl g-subtle border p-3.5 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] g-text-muted">Repeat #{rep.repeatIndex}</span>
          <StatusBadge status={rep.runStatus} />
          <GradeBadge
            grade={rep.grade}
            categoryIndex={rep.grade?.form === "category" ? categoryIndexFor(row, rep.grade.category) : 0}
          />
        </div>
        <div className="flex items-center gap-2 text-[11px] font-mono g-text-muted">
          <span>{formatDurationMs(rep.wallDurationMs)}</span>
          <span>·</span>
          <span>{rep.totalTokens !== null ? `${formatTokens(rep.totalTokens)} tok` : `tokens:${rep.usageCoverage}`}</span>
        </div>
      </div>

      {(rep.rationale || (rep.evidence && rep.evidence.length > 0) || jm) && (
        <div className="rounded-xl border border-violet-500/25 bg-violet-500/[0.06] p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
              <Sparkles className="h-3.5 w-3.5" />
              {t("compare.piJudge")}
            </span>
            {jm && (
              <div className="flex flex-wrap items-center gap-1.5">
                <IsolationBadge tag={jm.containerIsolation ? `${jm.judgeIsolation}:${jm.containerIsolation}` : jm.judgeIsolation} />
                {jm.traceIncluded && jm.traceIncluded !== "none" && (
                  <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2 py-0.2 text-[10px] font-mono g-text-secondary">
                    trace:{jm.traceIncluded}
                  </span>
                )}
                {jm.piSource && (
                  <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2 py-0.2 text-[10px] font-mono g-text-muted">
                    pi:{jm.piSource}
                    {jm.piVersion ? `@${jm.piVersion}` : ""}
                  </span>
                )}
              </div>
            )}
          </div>

          {rep.rationale && <p className="text-xs g-text leading-relaxed whitespace-pre-wrap">{rep.rationale}</p>}

          {rep.evidence && rep.evidence.length > 0 && (
            <ul className="space-y-1 pl-4 list-disc text-[11px] g-text-secondary font-mono">
              {rep.evidence.map((ev, i) => (
                <li key={i} className="break-words">
                  {ev}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {rep.runId && (
        <div className="rounded-xl bg-[var(--bg-surface)] border g-divider p-3 space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium g-text-secondary">
              <FileText className="h-3.5 w-3.5 g-text-muted" />
              {t("compare.deliveryPreview")}
              {cached?.previewFile && <span className="font-mono g-text-faint">({cached.previewFile.path})</span>}
            </span>
            <span className="font-mono text-[10px] g-text-faint">run {shortId(rep.runId, 10)}</span>
          </div>

          {cached?.loading ? (
            <div className="text-[11px] g-text-muted py-2">{t("compare.loadingArtifact")}</div>
          ) : cached?.previewFile ? (
            <pre className="max-h-48 overflow-auto rounded-lg g-code border p-3 text-[11px] font-mono g-text whitespace-pre-wrap break-words">
              {cached.previewFile.text}
            </pre>
          ) : cached?.error ? (
            <div className="text-[11px] text-rose-600 dark:text-rose-400">{cached.error}</div>
          ) : (
            <div className="text-[11px] g-text-muted">
              {cached?.detail?.run.failure
                ? `Failure (${cached.detail.run.failure.class}): ${cached.detail.run.failure.detail ?? cached.detail.run.failure.message ?? ""}`
                : t("compare.noTextArtifact")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
