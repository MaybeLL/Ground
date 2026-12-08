import type { Grade } from "../api/types";

export function shortId(id: string | null | undefined, length = 10): string {
  if (!id) return "—";
  return id.length <= length ? id : `${id.slice(0, length)}…`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

export function formatTokens(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return "—";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 10_000) return `${(count / 1_000).toFixed(1)}k`;
  return Math.round(count).toLocaleString("en-US");
}

export function formatCostUsd(cost: number | null | undefined): string {
  if (cost === null || cost === undefined || !Number.isFinite(cost)) return "—";
  if (cost === 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(5)}`;
  return `$${cost.toFixed(4)}`;
}

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatGrade(grade: Grade | null | undefined): string {
  if (!grade) return "—";
  if (grade.form === "category") return grade.category;
  if (grade.form === "numeric") return String(grade.value);
  if (grade.form === "indeterminate") return `Indeterminate`;
  if (grade.form === "criteria") {
    const sat = grade.items.filter(i => i.final === "satisfied").length;
    return `${sat}/${grade.items.length} criteria`;
  }
  return "—";
}

/** Deterministic semantic color palette for quality categories (Pass / Partial / Fail / custom). */
export function categoryColor(category: string, index: number): {
  bg: string;
  fill: string;
  text: string;
  border: string;
} {
  const lower = category.trim().toLowerCase();
  if (lower === "pass" || lower === "passed" || lower === "satisfied" || lower === "correct" || lower === "exact" || lower === "yes") {
    return {
      bg: "bg-emerald-500/12",
      fill: "#10b981",
      text: "text-emerald-700 dark:text-emerald-300",
      border: "border-emerald-500/30",
    };
  }
  if (lower === "partial" || lower === "warn" || lower === "warning" || lower === "mixed" || lower === "acceptable") {
    return {
      bg: "bg-amber-500/12",
      fill: "#f59e0b",
      text: "text-amber-800 dark:text-amber-300",
      border: "border-amber-500/35",
    };
  }
  if (lower === "fail" || lower === "failed" || lower === "unsatisfied" || lower === "wrong" || lower === "no" || lower === "error") {
    return {
      bg: "bg-rose-500/12",
      fill: "#f43f5e",
      text: "text-rose-700 dark:text-rose-300",
      border: "border-rose-500/30",
    };
  }

  const palette = [
    { bg: "bg-sky-500/12", fill: "#0ea5e9", text: "text-sky-700 dark:text-sky-300", border: "border-sky-500/30" },
    { bg: "bg-violet-500/12", fill: "#8b5cf6", text: "text-violet-700 dark:text-violet-300", border: "border-violet-500/30" },
    { bg: "bg-teal-500/12", fill: "#14b8a6", text: "text-teal-700 dark:text-teal-300", border: "border-teal-500/30" },
    { bg: "bg-orange-500/12", fill: "#f97316", text: "text-orange-700 dark:text-orange-300", border: "border-orange-500/30" },
    { bg: "bg-pink-500/12", fill: "#ec4899", text: "text-pink-700 dark:text-pink-300", border: "border-pink-500/30" },
  ];
  return palette[index % palette.length]!;
}
