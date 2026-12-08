import type { CaseDiffDelta, ComparabilityStatus, Grade } from "../api/types";
import { useI18n, type MessageKey } from "../i18n";
import { categoryColor, formatGrade } from "../utils/format";

export function IsolationBadge({ tag }: { tag: string }) {
  const lower = tag.toLowerCase();
  let cls = "bg-slate-500/10 text-[var(--text-secondary)] border-slate-500/25";
  if (lower.includes("microvm") || lower.includes("microsandbox")) {
    cls = "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  } else if (lower.includes("shared-kernel") || lower.includes("docker") || lower.includes("container") || lower === "oci") {
    cls = "bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30";
  } else if (lower.includes("host")) {
    cls = "bg-amber-500/12 text-amber-800 dark:text-amber-300 border-amber-500/35";
  }
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium font-mono ${cls}`}>
      {tag}
    </span>
  );
}

export function ComparabilityBadge({ status }: { status: ComparabilityStatus }) {
  const { t } = useI18n();
  if (status === "comparable") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
        {t("badge.comparable")}
      </span>
    );
  }
  if (status === "warning") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/12 px-2.5 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
        {t("badge.comparableWarn")}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/12 px-2.5 py-0.5 text-xs font-semibold text-rose-700 dark:text-rose-300">
      <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
      {t("badge.incomparable")}
    </span>
  );
}

export function DeltaBadge({ delta }: { delta: CaseDiffDelta }) {
  const { t } = useI18n();
  const styles: Record<CaseDiffDelta, { cls: string; key: MessageKey }> = {
    baseline: { cls: "bg-slate-500/10 text-[var(--text-secondary)] border-slate-500/25", key: "badge.baseline" },
    improved: { cls: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30", key: "badge.improved" },
    regressed: { cls: "bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30", key: "badge.regressed" },
    mixed: { cls: "bg-amber-500/12 text-amber-800 dark:text-amber-300 border-amber-500/30", key: "badge.mixed" },
    error: { cls: "bg-rose-500/18 text-rose-800 dark:text-rose-200 border-rose-500/40", key: "badge.error" },
    unchanged: { cls: "bg-slate-500/8 text-[var(--text-muted)] border-slate-500/20", key: "badge.unchanged" },
  };
  const s = styles[delta];
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${s.cls}`}>
      {t(s.key)}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const lower = status.toLowerCase();
  let cls = "bg-slate-500/10 text-[var(--text-secondary)] border-slate-500/25";
  if (lower === "delivered" || lower === "completed" || lower === "accepted") {
    cls = "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  } else if (lower === "running" || lower === "active" || lower === "in-progress" || lower === "starting") {
    cls = "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border-indigo-500/30";
  } else if (lower === "failed" || lower === "rejected" || lower === "grader_fault") {
    cls = "bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30";
  } else if (lower === "cancelled" || lower === "pending" || lower === "not-started") {
    cls = "bg-slate-500/10 text-[var(--text-muted)] border-slate-500/20";
  }
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium font-mono ${cls}`}>
      {status}
    </span>
  );
}

export function GradeBadge({ grade, categoryIndex = 0 }: { grade: Grade | null | undefined; categoryIndex?: number }) {
  const { t } = useI18n();
  if (!grade) {
    return (
      <span className="inline-flex items-center rounded-full border border-slate-500/20 bg-slate-500/8 px-2.5 py-0.5 text-[11px] font-mono text-[var(--text-muted)]">
        {t("badge.ungraded")}
      </span>
    );
  }
  if (grade.form === "indeterminate") {
    return (
      <span
        title={grade.reason}
        className="inline-flex items-center rounded-full border border-violet-500/30 bg-violet-500/12 px-2.5 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-300"
      >
        {t("badge.indeterminate")}
      </span>
    );
  }
  if (grade.form === "category") {
    const col = categoryColor(grade.category, categoryIndex);
    return (
      <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${col.bg} ${col.text} ${col.border}`}>
        {grade.category}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full border border-sky-500/30 bg-sky-500/12 px-2.5 py-0.5 text-[11px] font-mono font-semibold text-sky-700 dark:text-sky-300">
      {formatGrade(grade)}
    </span>
  );
}
