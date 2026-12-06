export type UsageCoverage = "complete" | "partial" | "unavailable";

export type UsageEventData = {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly model?: string;
};

/**
 * Normalized token and cost summary derived from provider trace events.
 * Missing metrics remain absent rather than being fabricated as zero, and
 * `usageCoverage` states honestly whether every turn reported usage.
 */
export type TokenUsageSummary = {
  readonly usageCoverage: UsageCoverage;
  readonly reportedTurns: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly model?: string;
};

export type ExecutionMetrics = TokenUsageSummary & {
  readonly wallDurationMs?: number;
};

const isNonNegFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Aggregate normalized provider `usage` events into a `TokenUsageSummary`.
 * Never fabricates `0` when no usage was reported (`usageCoverage: "unavailable"`).
 */
export function aggregateUsageEvents(
  events: readonly UsageEventData[],
  expectedTurns?: number,
): TokenUsageSummary {
  if (events.length === 0) {
    return { usageCoverage: "unavailable", reportedTurns: 0 };
  }
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let explicitTotalTokens: number | undefined;
  let costUsd: number | undefined;
  let model: string | undefined;

  const add = (acc: number | undefined, v: number | undefined): number | undefined =>
    isNonNegFinite(v) ? (acc ?? 0) + v : acc;

  for (const ev of events) {
    inputTokens = add(inputTokens, ev.inputTokens);
    outputTokens = add(outputTokens, ev.outputTokens);
    cacheReadTokens = add(cacheReadTokens, ev.cacheReadTokens);
    cacheWriteTokens = add(cacheWriteTokens, ev.cacheWriteTokens);
    explicitTotalTokens = add(explicitTotalTokens, ev.totalTokens);
    costUsd = add(costUsd, ev.costUsd);
    if (typeof ev.model === "string" && ev.model.length > 0) model = ev.model;
  }

  const computedTotal =
    explicitTotalTokens !== undefined
      ? explicitTotalTokens
      : inputTokens !== undefined || outputTokens !== undefined
        ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
        : undefined;

  const hasAnyMetric =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined ||
    computedTotal !== undefined ||
    costUsd !== undefined;

  if (!hasAnyMetric) {
    return { usageCoverage: "unavailable", reportedTurns: 0, ...(model ? { model } : {}) };
  }

  const usageCoverage: UsageCoverage =
    expectedTurns !== undefined && expectedTurns > events.length ? "partial" : "complete";

  return {
    usageCoverage,
    reportedTurns: events.length,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(computedTotal !== undefined ? { totalTokens: computedTotal } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export function metricsViolations(metrics: ExecutionMetrics): string[] {
  const problems: string[] = [];
  if (!["complete", "partial", "unavailable"].includes(metrics.usageCoverage)) {
    problems.push("metrics usageCoverage must be complete, partial or unavailable");
  }
  if (!Number.isSafeInteger(metrics.reportedTurns) || metrics.reportedTurns < 0) {
    problems.push("metrics reportedTurns must be a non-negative integer");
  }
  if (metrics.wallDurationMs !== undefined && !isNonNegFinite(metrics.wallDurationMs)) {
    problems.push("metrics wallDurationMs must be a non-negative finite number");
  }
  for (const [k, v] of [
    ["inputTokens", metrics.inputTokens],
    ["outputTokens", metrics.outputTokens],
    ["cacheReadTokens", metrics.cacheReadTokens],
    ["cacheWriteTokens", metrics.cacheWriteTokens],
    ["totalTokens", metrics.totalTokens],
    ["costUsd", metrics.costUsd],
  ] as const) {
    if (v !== undefined && !isNonNegFinite(v)) problems.push(`metrics ${k} must be a non-negative finite number`);
  }
  if (
    metrics.usageCoverage === "unavailable" &&
    (metrics.inputTokens !== undefined || metrics.outputTokens !== undefined || metrics.totalTokens !== undefined)
  ) {
    problems.push("unavailable usage coverage must not report fabricated token totals");
  }
  return problems;
}
