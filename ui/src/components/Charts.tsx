import { useState } from "react";
import type { BatchDimensionSummary, ComparedBatchSummary } from "../api/types";
import { useI18n } from "../i18n";
import { categoryColor, formatCostUsd, formatDurationMs, formatTokens, shortId } from "../utils/format";

export function dimensionKey(dim: Pick<BatchDimensionSummary, "requirement" | "grader">): string {
  return `${dim.requirement}::${dim.grader.revisionId}`;
}

// ---------------------------------------------------------------------------
// 1. Quality Category Percentage Stacked Bar Chart (SVG)
// ---------------------------------------------------------------------------
interface QualityChartProps {
  batches: readonly ComparedBatchSummary[];
  selectedDimKey: string;
  baselineBatchId: string;
}

export function QualityStackedBarChart({ batches, selectedDimKey, baselineBatchId }: QualityChartProps) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState<{ batchId: string; label: string; detail: string } | null>(null);

  const dims: { batch: ComparedBatchSummary; dim: BatchDimensionSummary | undefined }[] = batches.map(batch => ({
    batch,
    dim:
      batch.dimensions.find(d => dimensionKey(d) === selectedDimKey) ??
      batch.dimensions.find(d => d.requirement === selectedDimKey.split("::")[0]),
  }));

  const sampleDim = dims.find(d => d.dim)?.dim;
  const displayReq = sampleDim?.requirement ?? selectedDimKey.split("::")[0] ?? "";
  if (!sampleDim) {
    return (
      <div className="rounded-xl g-subtle border p-6 text-center text-xs g-text-muted">
        No grading summary recorded yet for requirement <span className="font-mono g-text">{displayReq}</span>.
      </div>
    );
  }

  if (sampleDim.scale.form === "numeric") {
    const { min, max } = sampleDim.scale;
    const span = Math.max(1e-9, max - min);
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between text-xs g-text-muted">
          <span>
            Numeric scale [{min} .. {max}]
          </span>
          <span>
            Requirement: <span className="font-mono g-text">{displayReq}</span>
          </span>
        </div>
        <div className="space-y-3.5">
          {dims.map(({ batch, dim }) => {
            const mean = dim?.numericMean ?? null;
            const pct = mean !== null ? Math.max(0, Math.min(100, ((mean - min) / span) * 100)) : 0;
            const isBase = batch.batchId === baselineBatchId;
            return (
              <div key={batch.batchId} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-semibold g-text truncate">{batch.experimentName}</span>
                    {isBase && (
                      <span className="rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2 py-0.2 text-[10px] font-mono font-semibold text-[var(--accent-text)]">
                        BASE
                      </span>
                    )}
                    <span className="font-mono text-[11px] g-text-faint">{shortId(batch.batchId, 8)}</span>
                  </div>
                  <div className="font-mono g-text shrink-0">
                    {mean !== null ? mean.toFixed(2) : "—"}
                    <span className="g-text-muted ml-2">
                      ({dim?.valid ?? 0}/{dim?.planned ?? 0} valid)
                    </span>
                  </div>
                </div>
                <svg viewBox="0 0 600 22" className="w-full h-5 overflow-visible">
                  <rect x={0} y={2} width={600} height={18} rx={6} fill="var(--chart-track)" />
                  {mean !== null && (
                    <rect
                      x={0}
                      y={2}
                      width={(pct / 100) * 600}
                      height={18}
                      rx={6}
                      fill={isBase ? "#4f46e5" : "#0891b2"}
                    />
                  )}
                </svg>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const categories = sampleDim.scale.form === "category" ? sampleDim.scale.categories : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3.5">
          {categories.map((cat, idx) => {
            const col = categoryColor(cat, idx);
            return (
              <span key={cat} className="inline-flex items-center gap-1.5 text-xs g-text-secondary font-medium">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: col.fill }} />
                {cat}
              </span>
            );
          })}
          <span className="inline-flex items-center gap-1.5 text-xs g-text-muted">
            <span className="h-2.5 w-2.5 rounded-sm bg-violet-500" />
            {t("badge.indeterminate")}
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs g-text-muted">
            <span className="h-2.5 w-2.5 rounded-sm bg-slate-400 dark:bg-slate-600" />
            {t("chart.missingError")}
          </span>
        </div>
        {hovered && (
          <div className="text-xs font-mono text-[var(--accent-text)] bg-[var(--accent-soft)] border border-[var(--accent-border)] rounded-lg px-2.5 py-1">
            {hovered.label}: {hovered.detail}
          </div>
        )}
      </div>

      <div className="space-y-4">
        {dims.map(({ batch, dim }) => {
          const isBase = batch.batchId === baselineBatchId;
          const totalPlanned = Math.max(1, dim?.planned ?? 0);
          const valid = dim?.valid ?? 0;
          const indeterminate = dim?.indeterminate ?? 0;
          const missing = dim?.missing ?? 0;

          type Seg = { key: string; count: number; pctOfPlanned: number; rateOfValid: number | null; fill: string };
          const segments: Seg[] = categories.map((cat, idx) => {
            const count = dim?.categories[cat] ?? 0;
            const rateOfValid = dim?.categoryRates[cat] ?? (valid > 0 ? Math.round((count / valid) * 10000) / 100 : 0);
            return {
              key: cat,
              count,
              pctOfPlanned: (count / totalPlanned) * 100,
              rateOfValid,
              fill: categoryColor(cat, idx).fill,
            };
          });
          if (indeterminate > 0) {
            segments.push({
              key: "Indeterminate",
              count: indeterminate,
              pctOfPlanned: (indeterminate / totalPlanned) * 100,
              rateOfValid: null,
              fill: "#8b5cf6",
            });
          }
          if (missing > 0) {
            segments.push({
              key: "Missing / Error",
              count: missing,
              pctOfPlanned: (missing / totalPlanned) * 100,
              rateOfValid: null,
              fill: "#94a3b8",
            });
          }

          let offsetX = 0;
          const barWidth = 600;

          return (
            <div key={batch.batchId} className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-semibold g-text truncate">{batch.experimentName}</span>
                  {isBase && (
                    <span className="rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2 py-0.2 text-[10px] font-mono font-semibold text-[var(--accent-text)]">
                      BASELINE
                    </span>
                  )}
                  <span className="font-mono text-[11px] g-text-faint">{shortId(batch.batchId, 8)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-3 font-mono text-[11px]">
                  {categories.map((cat, idx) => {
                    const count = dim?.categories[cat] ?? 0;
                    const rate = dim?.categoryRates[cat] ?? 0;
                    const col = categoryColor(cat, idx);
                    return (
                      <span key={cat} className={`font-semibold ${col.text}`}>
                        {cat} {rate.toFixed(0)}% ({count})
                      </span>
                    );
                  })}
                  <span className="g-text-muted">
                    valid {valid}/{dim?.planned ?? 0}
                  </span>
                </div>
              </div>

              <svg viewBox={`0 0 ${barWidth} 30`} className="w-full h-7 rounded-lg overflow-hidden">
                <rect x={0} y={0} width={barWidth} height={30} fill="var(--chart-track)" />
                {segments.map(seg => {
                  const w = (seg.pctOfPlanned / 100) * barWidth;
                  const x = offsetX;
                  offsetX += w;
                  if (w <= 0) return null;
                  const detail =
                    seg.rateOfValid !== null
                      ? `${seg.count}/${dim?.planned ?? 0} planned (${seg.rateOfValid.toFixed(1)}% of valid)`
                      : `${seg.count}/${dim?.planned ?? 0} planned`;
                  return (
                    <g
                      key={seg.key}
                      onMouseEnter={() => setHovered({ batchId: batch.batchId, label: `${batch.experimentName} · ${seg.key}`, detail })}
                      onMouseLeave={() => setHovered(null)}
                      className="cursor-pointer transition-opacity hover:opacity-85"
                    >
                      <rect x={x} y={0} width={Math.max(0, w - 1)} height={30} fill={seg.fill} />
                      {w >= 46 && (
                        <text
                          x={x + w / 2}
                          y={19}
                          textAnchor="middle"
                          fill="#ffffff"
                          fontSize="11"
                          fontWeight="700"
                          fontFamily="ui-monospace, SFMono-Regular, monospace"
                        >
                          {seg.pctOfPlanned.toFixed(0)}%
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>

              {((dim?.errors ?? 0) > 0 || (dim?.executionErrors ?? 0) > 0) && (
                <div className="flex items-center gap-3 text-[11px] text-rose-600 dark:text-rose-300 font-mono">
                  {(dim?.executionErrors ?? 0) > 0 && <span>Execution infra errors: {dim?.executionErrors}</span>}
                  {(dim?.errors ?? 0) > 0 && <span>Grader faults: {dim?.errors}</span>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Wall-Clock Duration Chart (Mean / P50 / P95)
// ---------------------------------------------------------------------------
export function DurationComparisonChart({
  batches,
  baselineBatchId,
  mode,
}: {
  batches: readonly ComparedBatchSummary[];
  baselineBatchId: string;
  mode: "worker" | "judge";
}) {
  const { t } = useI18n();
  const rows = batches.map(b => ({
    batch: b,
    stats: mode === "worker" ? b.durationMs : b.judgeDurationMs,
  }));

  const maxVal = Math.max(1, ...rows.flatMap(r => [r.stats.mean ?? 0, r.stats.p50 ?? 0, r.stats.p95 ?? 0]));

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-4 text-[11px] g-text-muted">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-cyan-500" />
          P50
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-indigo-500" />
          Mean
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-amber-500" />
          P95
        </span>
      </div>

      <div className="space-y-3.5">
        {rows.map(({ batch, stats }) => {
          const isBase = batch.batchId === baselineBatchId;
          const barW = 460;
          const xOf = (v: number | null) => (v === null ? 0 : Math.min(barW, (v / maxVal) * barW));
          const hasAny = stats.reported > 0;
          return (
            <div key={batch.batchId} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-medium g-text truncate">{batch.experimentName}</span>
                  {isBase && (
                    <span className="rounded-full g-subtle border px-1.5 py-0.2 text-[10px] font-mono g-text-muted">
                      BASE
                    </span>
                  )}
                </div>
                <span className="font-mono text-[11px] g-text-muted shrink-0">
                  {t("chart.reported", { reported: stats.reported, total: stats.totalRuns })}
                </span>
              </div>

              {hasAny ? (
                <>
                  <svg viewBox={`0 0 ${barW + 16} 24`} className="w-full h-6 overflow-visible">
                    <line x1={0} y1={12} x2={barW} y2={12} stroke="var(--chart-track)" strokeWidth={5} strokeLinecap="round" />
                    {stats.p50 !== null && stats.p95 !== null && (
                      <line
                        x1={xOf(stats.p50)}
                        y1={12}
                        x2={xOf(stats.p95)}
                        y2={12}
                        stroke="var(--chart-line)"
                        strokeWidth={5}
                        strokeLinecap="round"
                      />
                    )}
                    {stats.mean !== null && (
                      <rect x={0} y={9} width={Math.max(4, xOf(stats.mean))} height={6} rx={3} fill="#6366f1" opacity={0.75} />
                    )}
                    {stats.p50 !== null && <circle cx={Math.max(5, xOf(stats.p50))} cy={12} r={5} fill="#06b6d4" />}
                    {stats.mean !== null && <circle cx={Math.max(5, xOf(stats.mean))} cy={12} r={4} fill="#4f46e5" stroke="var(--bg-surface)" strokeWidth={1.5} />}
                    {stats.p95 !== null && <circle cx={Math.max(5, xOf(stats.p95))} cy={12} r={5} fill="#f59e0b" />}
                  </svg>
                  <div className="flex items-center gap-4 text-[11px] font-mono g-text-secondary">
                    <span>Mean: <strong className="text-indigo-600 dark:text-indigo-300">{formatDurationMs(stats.mean)}</strong></span>
                    <span>P50: <strong className="text-cyan-700 dark:text-cyan-300">{formatDurationMs(stats.p50)}</strong></span>
                    <span>P95: <strong className="text-amber-700 dark:text-amber-300">{formatDurationMs(stats.p95)}</strong></span>
                  </div>
                </>
              ) : (
                <div className="text-[11px] font-mono g-text-faint py-1">{t("chart.noDuration")}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Token Usage Chart with Honest Coverage Denominator
// ---------------------------------------------------------------------------
export function TokenComparisonChart({
  batches,
  baselineBatchId,
  mode,
}: {
  batches: readonly ComparedBatchSummary[];
  baselineBatchId: string;
  mode: "worker" | "judge";
}) {
  const { t } = useI18n();
  const rows = batches.map(b => ({
    batch: b,
    stats: mode === "worker" ? b.tokens : b.judgeTokens,
  }));

  const maxTok = Math.max(1, ...rows.flatMap(r => [r.stats.meanTotalTokens ?? 0, r.stats.medianTotalTokens ?? 0]));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] g-text-muted">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-sm bg-emerald-500" />
            {t("chart.meanTotal")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-sm bg-sky-500" />
            {t("chart.median")}
          </span>
        </div>
        <span className="text-[10px] g-text-faint">{t("chart.unreportedExcluded")}</span>
      </div>

      <div className="space-y-3.5">
        {rows.map(({ batch, stats }) => {
          const isBase = batch.batchId === baselineBatchId;
          const barW = 460;
          const meanW = stats.meanTotalTokens !== null ? (stats.meanTotalTokens / maxTok) * barW : 0;
          const medW = stats.medianTotalTokens !== null ? (stats.medianTotalTokens / maxTok) * barW : 0;
          const incomplete = stats.reported < stats.totalRuns;

          return (
            <div key={batch.batchId} className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-medium g-text truncate">{batch.experimentName}</span>
                  {isBase && (
                    <span className="rounded-full g-subtle border px-1.5 py-0.2 text-[10px] font-mono g-text-muted">
                      BASE
                    </span>
                  )}
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-mono border ${
                    stats.reported === 0
                      ? "g-subtle g-text-faint"
                      : incomplete
                        ? "bg-amber-500/12 text-amber-800 dark:text-amber-300 border-amber-500/35"
                        : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25"
                  }`}
                >
                  {stats.coverageLabel}
                </span>
              </div>

              {stats.meanTotalTokens !== null ? (
                <>
                  <svg viewBox={`0 0 ${barW} 22`} className="w-full h-5">
                    <rect x={0} y={1} width={barW} height={8} rx={4} fill="var(--chart-track)" />
                    <rect x={0} y={1} width={Math.max(4, meanW)} height={8} rx={4} fill="#10b981" />
                    <rect x={0} y={12} width={barW} height={8} rx={4} fill="var(--chart-track)" />
                    <rect x={0} y={12} width={Math.max(4, medW)} height={8} rx={4} fill="#0ea5e9" />
                  </svg>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono g-text-secondary">
                    <span>Mean: <strong className="text-emerald-700 dark:text-emerald-300">{formatTokens(stats.meanTotalTokens)}</strong></span>
                    <span>Median: <strong className="text-sky-700 dark:text-sky-300">{formatTokens(stats.medianTotalTokens)}</strong></span>
                    {stats.meanInputTokens !== null && (
                      <span className="g-text-muted">
                        in {formatTokens(stats.meanInputTokens)} / out {formatTokens(stats.meanOutputTokens)}
                      </span>
                    )}
                    {stats.meanCostUsd !== null && (
                      <span className="g-text-muted">avg {formatCostUsd(stats.meanCostUsd)}</span>
                    )}
                  </div>
                </>
              ) : (
                <div className="text-[11px] font-mono g-text-faint py-1">
                  {t("chart.tokenUnavailable", { label: stats.coverageLabel })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
