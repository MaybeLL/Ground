import type { CaseDiffDelta, ComparabilityStatus, Grade } from "../api/types";
import { categoryColor, formatGrade } from "../utils/format";

export function IsolationBadge({ tag }: { tag: string }) {
  const lower = tag.toLowerCase();
  let cls = "bg-slate-800/80 text-slate-300 border-slate-700";
  if (lower.includes("microvm") || lower.includes("microsandbox")) {
    cls = "bg-emerald-500/15 text-emerald-300 border-emerald-500/35";
  } else if (lower.includes("shared-kernel") || lower.includes("docker") || lower.includes("container")) {
    cls = "bg-sky-500/15 text-sky-300 border-sky-500/35";
  } else if (lower.includes("host")) {
    cls = "bg-amber-500/15 text-amber-300 border-amber-500/40";
  }
  return (
    <span className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium font-mono ${cls}`}>
      {tag}
    </span>
  );
}

export function ComparabilityBadge({ status }: { status: ComparabilityStatus }) {
  if (status === "comparable") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-300">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
        Comparable
      </span>
    );
  }
  if (status === "warning") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/45 bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-300">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
        Comparable with Warnings
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/45 bg-rose-500/15 px-2.5 py-0.5 text-xs font-semibold text-rose-300">
      <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
      Incomparable
    </span>
  );
}

export function DeltaBadge({ delta }: { delta: CaseDiffDelta }) {
  const styles: Record<CaseDiffDelta, { cls: string; label: string }> = {
    baseline: { cls: "bg-slate-800 text-slate-300 border-slate-700", label: "Baseline" },
    improved: { cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/35", label: "↑ Improved" },
    regressed: { cls: "bg-rose-500/15 text-rose-300 border-rose-500/35", label: "↓ Regressed" },
    mixed: { cls: "bg-amber-500/15 text-amber-300 border-amber-500/35", label: "~ Mixed" },
    error: { cls: "bg-rose-950/80 text-rose-300 border-rose-700/60", label: "! Error" },
    unchanged: { cls: "bg-slate-800/70 text-slate-400 border-slate-700/70", label: "= Unchanged" },
  };
  const s = styles[delta];
  return (
    <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${s.cls}`}>
      {s.label}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const lower = status.toLowerCase();
  let cls = "bg-slate-800 text-slate-300 border-slate-700";
  if (lower === "delivered" || lower === "completed" || lower === "accepted") {
    cls = "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
  } else if (lower === "running" || lower === "active" || lower === "in-progress" || lower === "starting") {
    cls = "bg-indigo-500/15 text-indigo-300 border-indigo-500/35";
  } else if (lower === "failed" || lower === "rejected" || lower === "grader_fault") {
    cls = "bg-rose-500/15 text-rose-300 border-rose-500/35";
  } else if (lower === "cancelled" || lower === "pending" || lower === "not-started") {
    cls = "bg-slate-800/80 text-slate-400 border-slate-700";
  }
  return (
    <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium font-mono ${cls}`}>
      {status}
    </span>
  );
}

export function GradeBadge({ grade, categoryIndex = 0 }: { grade: Grade | null | undefined; categoryIndex?: number }) {
  if (!grade) {
    return (
      <span className="inline-flex items-center rounded-md border border-slate-800 bg-slate-900 px-2 py-0.5 text-[11px] font-mono text-slate-500">
        ungraded
      </span>
    );
  }
  if (grade.form === "indeterminate") {
    return (
      <span
        title={grade.reason}
        className="inline-flex items-center rounded-md border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 text-[11px] font-medium text-violet-300"
      >
        Indeterminate
      </span>
    );
  }
  if (grade.form === "category") {
    const col = categoryColor(grade.category, categoryIndex);
    return (
      <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${col.bg} ${col.text} ${col.border}`}>
        {grade.category}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-md border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-mono font-semibold text-sky-300">
      {formatGrade(grade)}
    </span>
  );
}
