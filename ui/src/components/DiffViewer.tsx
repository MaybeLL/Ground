import { useState } from "react";
import { ChevronDown, ChevronRight, FileCode, GitCommit, AlertTriangle } from "lucide-react";
import type { GitChangedFile, RunGitDiffResponse } from "../api/types";
import { formatTimestamp, shortId } from "../utils/format";

function statusColor(status: string): string {
  const s = status.charAt(0).toUpperCase();
  if (s === "A") return "bg-emerald-500/15 text-emerald-300 border-emerald-500/35";
  if (s === "D") return "bg-rose-500/15 text-rose-300 border-rose-500/35";
  if (s === "R" || s === "C") return "bg-violet-500/15 text-violet-300 border-violet-500/35";
  return "bg-sky-500/15 text-sky-300 border-sky-500/35";
}

function diffLineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "text-slate-400 bg-slate-900/60 font-semibold";
  if (line.startsWith("@@")) return "text-indigo-300 bg-indigo-500/10 font-semibold";
  if (line.startsWith("+")) return "text-emerald-200 bg-emerald-500/12";
  if (line.startsWith("-")) return "text-rose-200 bg-rose-500/12";
  if (line.startsWith("diff --git ") || line.startsWith("index ")) return "text-slate-500";
  return "text-slate-300";
}

export function DiffViewer({ diff }: { diff: RunGitDiffResponse }) {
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
      {/* Commit Header */}
      <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <GitCommit className="h-4 w-4 text-indigo-400 shrink-0" />
            <span className="font-mono font-semibold text-indigo-200">{shortId(diff.commit, 12)}</span>
            {diff.baseline && (
              <span className="font-mono text-[11px] text-slate-400">
                from {shortId(diff.baseline, 10)}
              </span>
            )}
            {diff.subject && <span className="text-slate-200 font-medium truncate">{diff.subject}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-500">
            {diff.author && <span>author: {diff.author}</span>}
            {diff.authoredAt && <span>{formatTimestamp(diff.authoredAt)}</span>}
            <span>{diff.files.length} file{diff.files.length === 1 ? "" : "s"} changed</span>
            <span className="text-emerald-400">+{diff.totalAdditions}</span>
            <span className="text-rose-400">-{diff.totalDeletions}</span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {selectedPath && (
            <button
              type="button"
              onClick={() => setSelectedPath(null)}
              className="rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] text-indigo-200"
            >
              Show All Files
            </button>
          )}
          <button
            type="button"
            onClick={() => setAllCollapsed(false)}
            className="rounded-md border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2.5 py-1 text-[11px] text-slate-300"
          >
            Expand All
          </button>
          <button
            type="button"
            onClick={() => setAllCollapsed(true)}
            className="rounded-md border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2.5 py-1 text-[11px] text-slate-300"
          >
            Collapse All
          </button>
        </div>
      </div>

      {diff.truncated && (
        <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
          Large diff output was truncated for browser preview. Inspect the full commit locally with <code className="font-mono">git show {shortId(diff.commit, 10)}</code>.
        </div>
      )}

      {diff.files.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-8 text-center text-xs text-slate-500">
          No file changes between baseline and frozen commit.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* File Tree Sidebar */}
          <div className="lg:col-span-4 rounded-xl border border-slate-800 bg-slate-950/60 overflow-hidden self-start">
            <div className="px-3 py-2 border-b border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Changed Files ({diff.files.length})
            </div>
            <div className="divide-y divide-slate-800/60 max-h-[520px] overflow-y-auto">
              {diff.files.map(file => {
                const active = selectedPath === file.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedPath(active ? null : file.path)}
                    className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 text-xs transition-colors ${
                      active ? "bg-indigo-500/15 text-indigo-100" : "hover:bg-slate-900 text-slate-300"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`rounded border px-1.5 py-0.2 text-[10px] font-mono font-bold shrink-0 ${statusColor(file.status)}`}
                      >
                        {file.status}
                      </span>
                      <span className="font-mono text-[11px] truncate" title={file.path}>
                        {file.path}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] shrink-0 space-x-1">
                      {file.binary ? (
                        <span className="text-slate-500">bin</span>
                      ) : (
                        <>
                          <span className="text-emerald-400">+{file.additions}</span>
                          <span className="text-rose-400">-{file.deletions}</span>
                        </>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Collapsible Unified Patches */}
          <div className="lg:col-span-8 space-y-3">
            {visibleFiles.map(file => {
              const isCollapsed = Boolean(collapsed[file.path]);
              return (
                <div key={file.path} className="rounded-xl border border-slate-800 bg-slate-950/80 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => toggle(file.path)}
                    className="w-full px-3.5 py-2.5 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between gap-2 text-xs hover:bg-slate-900"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {isCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      )}
                      <FileCode className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      <span className={`rounded border px-1.5 py-0.2 text-[10px] font-mono font-bold ${statusColor(file.status)}`}>
                        {file.status}
                      </span>
                      <span className="font-mono text-slate-200 truncate">{file.path}</span>
                    </div>
                    <div className="font-mono text-[11px] shrink-0 space-x-2">
                      {file.binary ? (
                        <span className="text-slate-500">Binary file</span>
                      ) : (
                        <>
                          <span className="text-emerald-400">+{file.additions}</span>
                          <span className="text-rose-400">-{file.deletions}</span>
                        </>
                      )}
                    </div>
                  </button>

                  {!isCollapsed && (
                    <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
                      {file.binary ? (
                        <div className="p-4 text-xs font-mono text-slate-500">Binary diff omitted.</div>
                      ) : file.patch ? (
                        <pre className="text-[11px] font-mono leading-5 py-1">
                          {file.patch.split("\n").map((line, i) => (
                            <div key={i} className={`px-3.5 whitespace-pre ${diffLineClass(line)}`}>
                              {line || " "}
                            </div>
                          ))}
                        </pre>
                      ) : (
                        <div className="p-4 text-xs font-mono text-slate-500">Empty patch (mode or empty file change).</div>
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
