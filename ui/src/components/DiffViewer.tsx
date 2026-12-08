import { useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, FileCode, GitCommit } from "lucide-react";
import type { GitChangedFile, RunGitDiffResponse } from "../api/types";
import { useI18n } from "../i18n";
import { formatTimestamp, shortId } from "../utils/format";

function statusColor(status: string): string {
  const s = status.charAt(0).toUpperCase();
  if (s === "A") return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  if (s === "D") return "bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30";
  if (s === "R" || s === "C") return "bg-violet-500/12 text-violet-700 dark:text-violet-300 border-violet-500/30";
  return "bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30";
}

function diffLineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "g-text-muted g-subtle font-semibold";
  if (line.startsWith("@@")) return "text-indigo-700 dark:text-indigo-300 bg-indigo-500/10 font-semibold";
  if (line.startsWith("+")) return "text-emerald-800 dark:text-emerald-200 bg-emerald-500/12";
  if (line.startsWith("-")) return "text-rose-800 dark:text-rose-200 bg-rose-500/12";
  if (line.startsWith("diff --git ") || line.startsWith("index ")) return "g-text-faint";
  return "g-text-secondary";
}

export function DiffViewer({ diff }: { diff: RunGitDiffResponse }) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const toggle = (path: string) => setCollapsed(prev => ({ ...prev, [path]: !prev[path] }));
  const setAllCollapsed = (value: boolean) => {
    const next: Record<string, boolean> = {};
    for (const f of diff.files) next[f.path] = value;
    setCollapsed(next);
  };

  const visibleFiles: readonly GitChangedFile[] = selectedPath
    ? diff.files.filter(f => f.path === selectedPath)
    : diff.files;

  return (
    <div className="space-y-4">
      <div className="rounded-2xl g-card p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <GitCommit className="h-4 w-4 text-[var(--accent)] shrink-0" />
            <span className="font-mono font-semibold text-[var(--accent-text)]">{shortId(diff.commit, 12)}</span>
            {diff.baseline && <span className="font-mono text-[11px] g-text-muted">from {shortId(diff.baseline, 10)}</span>}
            {diff.subject && <span className="g-text font-medium truncate">{diff.subject}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono g-text-muted">
            {diff.author && <span>author: {diff.author}</span>}
            {diff.authoredAt && <span>{formatTimestamp(diff.authoredAt)}</span>}
            <span>{t("diff.filesChanged", { count: diff.files.length })}</span>
            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">+{diff.totalAdditions}</span>
            <span className="text-rose-600 dark:text-rose-400 font-semibold">-{diff.totalDeletions}</span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {selectedPath && (
            <button
              type="button"
              onClick={() => setSelectedPath(null)}
              className="rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent-text)]"
            >
              {t("diff.showAll")}
            </button>
          )}
          <button
            type="button"
            onClick={() => setAllCollapsed(false)}
            className="rounded-lg g-btn-secondary px-2.5 py-1 text-[11px] font-medium"
          >
            {t("diff.expandAll")}
          </button>
          <button
            type="button"
            onClick={() => setAllCollapsed(true)}
            className="rounded-lg g-btn-secondary px-2.5 py-1 text-[11px] font-medium"
          >
            {t("diff.collapseAll")}
          </button>
        </div>
      </div>

      {diff.truncated && (
        <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
          {t("diff.truncated", { commit: shortId(diff.commit, 10) })}
        </div>
      )}

      {diff.files.length === 0 ? (
        <div className="rounded-2xl g-card p-8 text-center text-xs g-text-muted">{t("diff.noChanges")}</div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-4 rounded-2xl g-card overflow-hidden self-start">
            <div className="px-3.5 py-2.5 border-b g-divider g-subtle text-[11px] font-semibold uppercase tracking-wider g-text-muted">
              {t("diff.changedFiles", { count: diff.files.length })}
            </div>
            <div className="divide-y g-divider max-h-[520px] overflow-y-auto">
              {diff.files.map(file => {
                const active = selectedPath === file.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedPath(active ? null : file.path)}
                    className={`w-full px-3.5 py-2.5 text-left flex items-center justify-between gap-2 text-xs transition-colors ${
                      active ? "bg-[var(--accent-soft)] text-[var(--accent-text)]" : "g-hover g-text-secondary"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`rounded border px-1.5 py-0.2 text-[10px] font-mono font-bold shrink-0 ${statusColor(file.status)}`}>
                        {file.status}
                      </span>
                      <span className="font-mono text-[11px] truncate" title={file.path}>
                        {file.path}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] shrink-0 space-x-1">
                      {file.binary ? (
                        <span className="g-text-faint">bin</span>
                      ) : (
                        <>
                          <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
                          <span className="text-rose-600 dark:text-rose-400">-{file.deletions}</span>
                        </>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="lg:col-span-8 space-y-3">
            {visibleFiles.map(file => {
              const isCollapsed = Boolean(collapsed[file.path]);
              return (
                <div key={file.path} className="rounded-2xl g-card overflow-hidden">
                  <button
                    type="button"
                    onClick={() => toggle(file.path)}
                    className="w-full px-4 py-2.5 g-subtle border-b g-divider flex items-center justify-between gap-2 text-xs g-hover"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {isCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5 g-text-muted shrink-0" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 g-text-muted shrink-0" />
                      )}
                      <FileCode className="h-3.5 w-3.5 g-text-muted shrink-0" />
                      <span className={`rounded border px-1.5 py-0.2 text-[10px] font-mono font-bold ${statusColor(file.status)}`}>
                        {file.status}
                      </span>
                      <span className="font-mono g-text truncate">{file.path}</span>
                    </div>
                    <div className="font-mono text-[11px] shrink-0 space-x-2">
                      {file.binary ? (
                        <span className="g-text-faint">Binary file</span>
                      ) : (
                        <>
                          <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
                          <span className="text-rose-600 dark:text-rose-400">-{file.deletions}</span>
                        </>
                      )}
                    </div>
                  </button>

                  {!isCollapsed && (
                    <div className="overflow-x-auto max-h-[520px] overflow-y-auto g-code">
                      {file.binary ? (
                        <div className="p-4 text-xs font-mono g-text-faint">{t("diff.binaryOmitted")}</div>
                      ) : file.patch ? (
                        <pre className="text-[11px] font-mono leading-5 py-1.5">
                          {file.patch.split("\n").map((line, i) => (
                            <div key={i} className={`px-4 whitespace-pre ${diffLineClass(line)}`}>
                              {line || " "}
                            </div>
                          ))}
                        </pre>
                      ) : (
                        <div className="p-4 text-xs font-mono g-text-faint">{t("diff.emptyPatch")}</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
