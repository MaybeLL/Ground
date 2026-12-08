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
  const [report, setReport] = useState<ExperimentComparisonReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeRequirement, setActiveRequirement] = useState<string>("");
  const [telemetryMode, setTelemetryMode] = useState<"worker" | "judge">("worker");
  const [deltaFilter, setDeltaFilter] = useState<DeltaFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);

  // Lazy per-run detail + primary answer artifact preview cache for expanded drill-down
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
    const counts: Record<DeltaFilter, number> = {
      all: 0,
      improved: 0,
      regressed: 0,
      mixed: 0,
      error: 0,
      unchanged: 0,
    };
    if (!report) return counts;
    for (const row of report.caseDiffs) {
      counts.all++;
      const d = rowOverallDelta(row);
      counts[d]++;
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
          // Non-fatal: artifact may be binary or exceed preview size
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
        if (rep.runId) {
          void loadRunEvidence(rep.runId);
        }
      }
    }
  };

  const addBatch = (batchId: string) => {
    if (!batchId || selectedBatchIds.includes(batchId)) return;
    onChangeSelectedBatches([...selectedBatchIds, batchId]);
  };

  const removeBatch = (batchId: string) => {
    onChangeSelectedBatches(selectedBatchIds.filter(id => id !== batchId));
  };

  const makeBaseline = (batchId: string) => {
    onChangeSelectedBatches([batchId, ...selectedBatchIds.filter(id => id !== batchId)]);
  };

  const unselectedBatches = batches.filter(b => !selectedBatchIds.includes(b.batchId));

  return (
    <div className="space-y-5">
      {/* Batch Selection Bar */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <GitCompareArrows className="h-4 w-4 text-indigo-400" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              Compared Batches ({selectedBatchIds.length})
            </h2>
          </div>

          {unselectedBatches.length > 0 && (
            <div className="flex items-center gap-2">
              <select
                value=""
                onChange={e => addBatch(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
              >
                <option value="">+ Add batch to compare…</option>
                {unselectedBatches.map(b => (
                  <option key={b.batchId} value={b.batchId}>
                    {b.experimentName} · {b.suiteName} v{b.suiteSeq} ({shortId(b.batchId, 8)})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {selectedBatchIds.length === 0 ? (
          <div className="text-xs text-slate-400">
            Select at least two experiment batches below to inspect comparability, quality distributions, latency, token coverage, and per-case diffs.
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {selectedBatchIds.map((id, idx) => {
              const meta = batches.find(b => b.batchId === id);
              const isBase = idx === 0;
              return (
                <div
                  key={id}
                  className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${
                    isBase
                      ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-100"
                      : "border-slate-700 bg-slate-950/80 text-slate-200"
                  }`}
                >
                  {isBase ? (
                    <span className="rounded bg-indigo-500 px-1.5 py-0.5 text-[10px] font-mono font-bold text-white">
                      BASELINE
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => makeBaseline(id)}
                      title="Promote to Baseline"
                      className="rounded border border-slate-700 hover:border-indigo-400/50 px-1.5 py-0.5 text-[10px] font-mono text-slate-400 hover:text-indigo-300 inline-flex items-center gap-1"
                    >
                      <ArrowUpDown className="h-2.5 w-2.5" />
                      #{idx + 1}
                    </button>
                  )}
                  <span className="font-medium">{meta?.experimentName ?? shortId(id, 10)}</span>
                  <span className="font-mono text-[11px] text-slate-500">{shortId(id, 8)}</span>
                  <button
                    type="button"
                    onClick={() => removeBatch(id)}
                    className="text-slate-500 hover:text-rose-300"
                    title="Remove batch"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Quick Picker when < 2 selected */}
        {selectedBatchIds.length < 2 && batches.length > 0 && (
          <div className="pt-2 border-t border-slate-800/80 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {batches.map(b => {
              const picked = selectedBatchIds.includes(b.batchId);
              return (
                <button
                  key={b.batchId}
                  type="button"
                  onClick={() => (picked ? removeBatch(b.batchId) : addBatch(b.batchId))}
                  className={`text-left rounded-lg border p-3 transition-colors ${
                    picked
                      ? "border-indigo-500/50 bg-indigo-500/15"
                      : "border-slate-800 bg-slate-950/60 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-100 truncate">{b.experimentName}</span>
                    <span className="text-[10px] font-mono text-emerald-300">
                      {b.delivered}/{b.planned}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-400 mt-1 truncate">
                    {b.suiteName} v{b.suiteSeq} · {b.agentName} · repeat×{b.repeatCount}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Loading / Error States */}
      {loading && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-12 text-center text-xs text-slate-400">
          Computing comparability pre-check, aggregated metrics, and per-case diffs…
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-xs text-rose-200 flex items-center gap-2.5">
          <ShieldAlert className="h-4 w-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* ==================== COMPARISON REPORT ==================== */}
      {report && !loading && (
        <>
          {/* 1. Comparability Banner */}
          <div
            className={`rounded-xl border p-4 space-y-2.5 ${
              report.comparability.status === "comparable"
                ? "border-emerald-500/35 bg-emerald-500/10"
                : report.comparability.status === "warning"
                  ? "border-amber-500/45 bg-amber-500/10"
                  : "border-rose-500/45 bg-rose-500/10"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                {report.comparability.status === "comparable" ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                ) : report.comparability.status === "warning" ? (
                  <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-rose-400 shrink-0" />
                )}
                <ComparabilityBadge status={report.comparability.status} />
                <span className="text-xs text-slate-200">
                  {report.comparability.status === "comparable"
                    ? "All batches share the exact same suite revision, grader revisions, repeat count, and observed isolation."
                    : report.comparability.status === "warning"
                      ? "Suite & graders match, but execution conditions differ — interpret latency and isolation differences carefully."
                      : "Fatal comparability mismatch detected (suite or grader revisions differ). Treat side-by-side numbers as informational only."}
                </span>
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                Compared {formatTimestamp(report.comparedAt)}
              </span>
            </div>

            {report.comparability.issues.length > 0 && (
              <ul className="space-y-1.5 pt-1 border-t border-white/10">
                {report.comparability.issues.map((issue, idx) => (
                  <li key={idx} className="flex items-start gap-2 text-xs">
                    <span
                      className={`mt-0.5 rounded px-1.5 py-0.2 text-[10px] font-mono uppercase font-semibold shrink-0 ${
                        issue.severity === "error"
                          ? "bg-rose-500/25 text-rose-200 border border-rose-500/40"
                          : "bg-amber-500/25 text-amber-200 border border-amber-500/40"
                      }`}
                    >
                      {issue.field}
                    </span>
                    <span className="text-slate-200 font-mono text-[11px] leading-relaxed">{issue.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 2. Batch Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5">
            {report.batches.map((batch, idx) => {
              const isBase = batch.batchId === report.baselineBatchId;
              return (
                <div
                  key={batch.batchId}
                  className={`rounded-xl border p-4 space-y-3 ${
                    isBase ? "border-indigo-500/45 bg-indigo-950/20" : "border-slate-800 bg-slate-900/50"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-slate-100 truncate">{batch.experimentName}</span>
                        {isBase && (
                          <span className="rounded bg-indigo-500/25 border border-indigo-400/40 px-1.5 py-0.2 text-[9px] font-mono font-bold text-indigo-200">
                            BASE
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                        #{idx + 1} · {shortId(batch.batchId, 10)} · repeat×{batch.repeatCount}
                      </div>
                    </div>
                  </div>

                  {/* Isolation disclosure tags */}
                  <div className="flex flex-wrap gap-1.5">
                    {batch.isolationTags.length > 0 ? (
                      batch.isolationTags.map(tag => <IsolationBadge key={tag} tag={tag} />)
                    ) : (
                      <IsolationBadge tag="isolation:unspecified" />
                    )}
                  </div>

                  <div className="grid grid-cols-3 gap-1.5 pt-2 border-t border-slate-800/80 text-center">
                    <div className="rounded bg-slate-950/70 p-1.5">
                      <div className="text-xs font-mono font-bold text-emerald-300">
                        {batch.counts.delivered}/{batch.counts.planned}
                      </div>
                      <div className="text-[10px] text-slate-500">Delivered</div>
                    </div>
                    <div className="rounded bg-slate-950/70 p-1.5">
                      <div className="text-xs font-mono font-bold text-indigo-300">{batch.counts.fullyGraded}</div>
                      <div className="text-[10px] text-slate-500">Graded</div>
                    </div>
                    <div className="rounded bg-slate-950/70 p-1.5">
                      <div className="text-xs font-mono font-bold text-rose-300">
                        {batch.counts.failed + batch.counts.executionErrors}
                      </div>
                      <div className="text-[10px] text-slate-500">Errors</div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 3. Quality Stacked Bar Chart */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">Quality Distribution</h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Percentage breakdown across planned runs; rates over valid grades shown on the right.
                </p>
              </div>
              {dimensionOptions.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-slate-400">Dimension:</span>
                  {dimensionOptions.map(opt => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setActiveRequirement(opt.key)}
                      className={`rounded-md px-2.5 py-1 text-xs font-mono border ${
                        activeRequirement === opt.key
                          ? "border-indigo-500/45 bg-indigo-500/20 text-indigo-200"
                          : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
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
              <div className="text-xs text-slate-500 py-4 text-center">No grading dimensions available yet.</div>
            )}
          </div>

          {/* 4. Wall-Clock Latency & Token Usage (Worker vs Judge strictly separated) */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Latency & Token Telemetry
              </div>
              <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setTelemetryMode("worker")}
                  className={`rounded-md px-3 py-1 font-medium transition-colors ${
                    telemetryMode === "worker" ? "bg-indigo-500/25 text-indigo-200" : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Worker Execution
                </button>
                <button
                  type="button"
                  onClick={() => setTelemetryMode("judge")}
                  className={`rounded-md px-3 py-1 font-medium transition-colors ${
                    telemetryMode === "judge" ? "bg-violet-500/25 text-violet-200" : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Pi Judge Overhead
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                  <Clock className="h-4 w-4 text-cyan-400" />
                  <span>{telemetryMode === "worker" ? "Worker Wall-Clock Duration" : "Judge Wall-Clock Duration"}</span>
                </div>
                <DurationComparisonChart
                  batches={report.batches}
                  baselineBatchId={report.baselineBatchId}
                  mode={telemetryMode}
                />
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                  <Cpu className="h-4 w-4 text-emerald-400" />
                  <span>{telemetryMode === "worker" ? "Worker Token Usage" : "Judge Token Usage"}</span>
                </div>
                <TokenComparisonChart
                  batches={report.batches}
                  baselineBatchId={report.baselineBatchId}
                  mode={telemetryMode}
                />
              </div>
            </div>
          </div>

          {/* 5. Per-Case Diff Drill-Down Table */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden">
            <div className="p-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">Per-Case Diff Drill-Down</h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Click any case row to compare frozen candidate answers alongside Pi Judge rationale, evidence, and isolation metadata.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder="Filter case key…"
                    className="rounded-lg border border-slate-700 bg-slate-950 pl-8 pr-3 py-1.5 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none w-48"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { id: "all", label: "All" },
                      { id: "improved", label: "Improved" },
                      { id: "regressed", label: "Regressed" },
                      { id: "mixed", label: "Mixed" },
                      { id: "error", label: "Error" },
                      { id: "unchanged", label: "Unchanged" },
                    ] as const
                  ).map(pill => (
                    <button
                      key={pill.id}
                      type="button"
                      onClick={() => setDeltaFilter(pill.id)}
                      className={`rounded-md px-2.5 py-1 text-[11px] font-medium border transition-colors ${
                        deltaFilter === pill.id
                          ? "border-indigo-500/50 bg-indigo-500/20 text-indigo-200"
                          : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {pill.label}{" "}
                      <span className="font-mono text-[10px] opacity-80">({filterCounts[pill.id]})</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/90 text-[11px] uppercase tracking-wider text-slate-400">
                    <th className="py-2.5 pl-4 pr-2 w-8" />
                    <th className="py-2.5 px-3">Case / Requirement</th>
                    {report.batches.map((b, idx) => (
                      <th key={b.batchId} className="py-2.5 px-3 min-w-[200px]">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate max-w-[160px] text-slate-200">{b.experimentName}</span>
                          {idx === 0 && (
                            <span className="rounded bg-indigo-500/25 px-1 py-0.2 text-[9px] font-mono text-indigo-200">
                              BASE
                            </span>
                          )}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 text-xs">
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={report.batches.length + 2} className="py-10 text-center text-slate-500">
                        No cases match the current filter.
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
                            className={`cursor-pointer transition-colors ${
                              expanded ? "bg-indigo-500/10" : "hover:bg-slate-900/80"
                            }`}
                          >
                            <td className="py-3 pl-4 pr-2 text-slate-400">
                              {expanded ? <ChevronDown className="h-4 w-4 text-indigo-400" /> : <ChevronRight className="h-4 w-4" />}
                            </td>
                            <td className="py-3 px-3">
                              <div className="font-mono font-semibold text-slate-100">{row.caseKey}</div>
                              <div className="text-[11px] font-mono text-slate-500 mt-0.5">{row.requirementKey}</div>
                            </td>
                            {row.batches.map((entry, idx) => {
                              const firstRep = entry.repeats[0];
                              return (
                                <td key={entry.batchId} className="py-3 px-3 align-top">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {entry.repeats.length <= 1 ? (
                                      <GradeBadge
                                        grade={firstRep?.grade}
                                        categoryIndex={
                                          firstRep?.grade?.form === "category"
                                            ? categoryIndexFor(row, firstRep.grade.category)
                                            : 0
                                        }
                                      />
                                    ) : (
                                      entry.repeats.map(rep => (
                                        <GradeBadge
                                          key={rep.repeatIndex}
                                          grade={rep.grade}
                                          categoryIndex={
                                            rep.grade?.form === "category" ? categoryIndexFor(row, rep.grade.category) : 0
                                          }
                                        />
                                      ))
                                    )}
                                    {idx > 0 && <DeltaBadge delta={entry.deltaVsBaseline} />}
                                  </div>
                                  <div className="mt-1 flex items-center gap-2.5 text-[11px] font-mono text-slate-400">
                                    <span>{formatDurationMs(entry.meanDurationMs)}</span>
                                    <span>·</span>
                                    <span>
                                      {entry.meanTotalTokens !== null ? `${formatTokens(entry.meanTotalTokens)} tok` : "no tok"}
                                    </span>
                                  </div>
                                </td>
                              );
                            })}
                          </tr>

                          {/* Expanded Side-by-Side Answer + Pi Judge Evidence Panel */}
                          {expanded && (
                            <tr className="bg-slate-950/90">
                              <td colSpan={report.batches.length + 2} className="p-4 border-t border-indigo-500/25">
                                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                                  {row.batches.map((entry, idx) => {
                                    const batchMeta = report.batches.find(b => b.batchId === entry.batchId);
                                    return (
                                      <div
                                        key={entry.batchId}
                                        className={`rounded-xl border p-4 space-y-3 ${
                                          idx === 0
                                            ? "border-indigo-500/35 bg-slate-900/70"
                                            : "border-slate-800 bg-slate-900/50"
                                        }`}
                                      >
                                        <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
                                          <div className="flex items-center gap-2 min-w-0">
                                            <span className="text-xs font-semibold text-slate-100 truncate">
                                              {batchMeta?.experimentName ?? shortId(entry.batchId, 10)}
                                            </span>
                                            {idx === 0 ? (
                                              <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-mono text-indigo-200">
                                                BASELINE
                                              </span>
                                            ) : (
                                              <DeltaBadge delta={entry.deltaVsBaseline} />
                                            )}
                                          </div>
                                          <span className="font-mono text-[11px] text-slate-500">
                                            {entry.repeats.length} repeat{entry.repeats.length === 1 ? "" : "s"}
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
  const matchingGrading: GradingRecordView | undefined = cached?.detail?.gradings.find(g => g.id === rep.gradingId);
  const jm = matchingGrading?.judgeMetadata;

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-slate-400">Repeat #{rep.repeatIndex}</span>
          <StatusBadge status={rep.runStatus} />
          <GradeBadge
            grade={rep.grade}
            categoryIndex={rep.grade?.form === "category" ? categoryIndexFor(row, rep.grade.category) : 0}
          />
        </div>
        <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400">
          <span>{formatDurationMs(rep.wallDurationMs)}</span>
          <span>·</span>
          <span>
            {rep.totalTokens !== null ? `${formatTokens(rep.totalTokens)} tok` : `tokens:${rep.usageCoverage}`}
          </span>
        </div>
      </div>

      {/* Pi Judge Rationale & Evidence */}
      {(rep.rationale || (rep.evidence && rep.evidence.length > 0) || jm) && (
        <div className="rounded-lg border border-violet-500/25 bg-violet-950/20 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-violet-200">
              <Sparkles className="h-3.5 w-3.5 text-violet-400" />
              Pi Judge Assessment
            </span>
            {jm && (
              <div className="flex flex-wrap items-center gap-1.5">
                <IsolationBadge tag={jm.containerIsolation ? `${jm.judgeIsolation}:${jm.containerIsolation}` : jm.judgeIsolation} />
                {jm.traceIncluded && jm.traceIncluded !== "none" && (
                  <span className="rounded bg-slate-800 border border-slate-700 px-1.5 py-0.2 text-[10px] font-mono text-slate-300">
                    trace:{jm.traceIncluded}
                  </span>
                )}
                {jm.piSource && (
                  <span className="rounded bg-slate-800 border border-slate-700 px-1.5 py-0.2 text-[10px] font-mono text-slate-400">
                    pi:{jm.piSource}{jm.piVersion ? `@${jm.piVersion}` : ""}
                  </span>
                )}
              </div>
            )}
          </div>

          {rep.rationale && <p className="text-xs text-slate-200 leading-relaxed whitespace-pre-wrap">{rep.rationale}</p>}

          {rep.evidence && rep.evidence.length > 0 && (
            <ul className="space-y-1 pl-4 list-disc text-[11px] text-slate-300 font-mono">
              {rep.evidence.map((ev, i) => (
                <li key={i} className="break-words">{ev}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Frozen Candidate Answer Preview */}
      {rep.runId && (
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
              <FileText className="h-3.5 w-3.5 text-slate-400" />
              Frozen Delivery Preview
              {cached?.previewFile && (
                <span className="font-mono text-slate-500">({cached.previewFile.path})</span>
              )}
            </span>
            <span className="font-mono text-[10px] text-slate-500">run {shortId(rep.runId, 10)}</span>
          </div>

          {cached?.loading ? (
            <div className="text-[11px] text-slate-500 py-2">Loading frozen artifact…</div>
          ) : cached?.previewFile ? (
            <pre className="max-h-48 overflow-auto rounded bg-slate-950 p-2.5 text-[11px] font-mono text-slate-200 whitespace-pre-wrap break-words border border-slate-800/80">
              {cached.previewFile.text}
            </pre>
          ) : cached?.error ? (
            <div className="text-[11px] text-rose-400">{cached.error}</div>
          ) : (
            <div className="text-[11px] text-slate-500">
              {cached?.detail?.run.failure
                ? `Failure (${cached.detail.run.failure.class}): ${cached.detail.run.failure.message}`
                : "No text artifact preview attached to this run."}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
