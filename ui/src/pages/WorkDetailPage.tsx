import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileCode2,
  FileText,
  GitBranch,
  Lock,
  Navigation,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  StopCircle,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type { ArtifactFileResponse, RunDetailView, RunGitDiffResponse, WorkViewResponse } from "../api/types";
import { GradeBadge, IsolationBadge, StatusBadge } from "../components/Badges";
import { DiffViewer } from "../components/DiffViewer";
import { LogStreamPanel } from "../components/LogStreamPanel";
import { formatDurationMs, formatTimestamp, formatTokens, shortId } from "../utils/format";

const TerminalModal = lazy(() =>
  import("../components/TerminalModal").then(m => ({ default: m.TerminalModal })),
);

type DetailTab = "diff" | "artifacts" | "logs";

interface WorkDetailPageProps {
  workId: string | null;
  runId: string | null;
  onSelectRun: (workId: string | null, runId: string) => void;
  onBack: () => void;
  onDataChanged: () => Promise<void>;
}

export function WorkDetailPage({ workId, runId, onSelectRun, onBack, onDataChanged }: WorkDetailPageProps) {
  const [workView, setWorkView] = useState<WorkViewResponse | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(runId);
  const [detail, setDetail] = useState<RunDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [detailTab, setDetailTab] = useState<DetailTab>("artifacts");
  const [diff, setDiff] = useState<RunGitDiffResponse | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  const [selectedArtFile, setSelectedArtFile] = useState<{ artifactId: string; path: string } | null>(null);
  const [artFileContent, setArtFileContent] = useState<ArtifactFileResponse | null>(null);
  const [artFileLoading, setArtFileLoading] = useState(false);

  const [showTerminal, setShowTerminal] = useState(false);
  const [showSteerModal, setShowSteerModal] = useState(false);
  const [steerInstruction, setSteerInstruction] = useState("");
  const [steerActor, setSteerActor] = useState("web-ui");

  useEffect(() => {
    if (runId) setActiveRunId(runId);
  }, [runId]);

  const loadWorkAndRun = useCallback(async () => {
    setLoading(true);
    setBanner(null);
    try {
      let resolvedRunId = activeRunId;
      let loadedWork: WorkViewResponse | null = null;
      if (workId) {
        loadedWork = await api.getWork(workId);
        setWorkView(loadedWork);
        if (!resolvedRunId || !loadedWork.runs.some(r => r.id === resolvedRunId)) {
          resolvedRunId = loadedWork.work.head || loadedWork.runs[loadedWork.runs.length - 1]?.id || null;
          if (resolvedRunId) setActiveRunId(resolvedRunId);
        }
      } else {
        setWorkView(null);
      }

      if (resolvedRunId) {
        const d = await api.inspectRun(resolvedRunId);
        setDetail(d);
        if (!loadedWork && d.run.workId) {
          try {
            const w = await api.getWork(d.run.workId);
            setWorkView(w);
          } catch {
            // Standalone run without readable work
          }
        }
        // Choose most helpful default review tab
        const hasCandidate = d.run.manifest?.items.some(i => i.type === "candidate");
        if (hasCandidate) setDetailTab("diff");
        else if (d.artifacts.length > 0) setDetailTab("artifacts");
        else setDetailTab("logs");
      } else {
        setDetail(null);
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setLoading(false);
    }
  }, [workId, activeRunId]);

  useEffect(() => {
    void loadWorkAndRun();
  }, [loadWorkAndRun]);

  // Load Coding Git Diff when needed
  useEffect(() => {
    if (detailTab !== "diff" || !detail) return;
    const hasCandidate = detail.run.manifest?.items.some(i => i.type === "candidate");
    if (!hasCandidate) {
      setDiff(null);
      setDiffError("This run does not have a frozen Coding Git delivery.");
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    api
      .getRunDiff(detail.run.id)
      .then(res => {
        if (!cancelled) setDiff(res);
      })
      .catch(err => {
        if (!cancelled) {
          setDiff(null);
          setDiffError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailTab, detail?.run.id]);

  // Auto-select first artifact file for preview
  useEffect(() => {
    if (!detail || detail.artifacts.length === 0) {
      setSelectedArtFile(null);
      setArtFileContent(null);
      return;
    }
    const firstArt = detail.artifacts[0]!;
    const firstFile = firstArt.files[0];
    if (firstFile) {
      setSelectedArtFile({ artifactId: firstArt.id, path: firstFile.path });
    }
  }, [detail?.run.id]);

  useEffect(() => {
    if (!detail || !selectedArtFile) {
      setArtFileContent(null);
      return;
    }
    let cancelled = false;
    setArtFileLoading(true);
    api
      .readArtifactFile(detail.run.id, selectedArtFile.artifactId, selectedArtFile.path)
      .then(res => {
        if (!cancelled) setArtFileContent(res);
      })
      .catch(err => {
        if (!cancelled) setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        if (!cancelled) setArtFileLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detail?.run.id, selectedArtFile?.artifactId, selectedArtFile?.path]);

  const runAction = async (key: string, fn: () => Promise<unknown>, okText: string) => {
    setBusyAction(key);
    setBanner(null);
    try {
      await fn();
      setBanner({ kind: "ok", text: okText });
      await loadWorkAndRun();
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSteerSubmit = async () => {
    if (!detail || !steerInstruction.trim()) return;
    const latestExec = detail.executions[detail.executions.length - 1];
    await runAction(
      "steer",
      () =>
        api.steerRun(detail.run.id, {
          instruction: steerInstruction.trim(),
          actor: steerActor.trim() || "web-ui",
          ...(latestExec?.sessionRef ? { jobId: latestExec.sessionRef } : {}),
        }),
      "Recorded Stop & Steer directive and marked run human-assisted.",
    );
    setShowSteerModal(false);
    setSteerInstruction("");
  };

  if (loading && !detail) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-12 text-center text-xs text-slate-400">
        Loading work and run details…
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-100"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Overview
        </button>
        <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-10 text-center text-xs text-slate-400">
          Select a Work or Task Run from the Overview board to inspect deliveries, gates, logs, and interactive terminal sessions.
        </div>
      </div>
    );
  }

  const latestExec = detail.executions[detail.executions.length - 1];
  const interventions = detail.executions.flatMap(e => e.interventions ?? []);
  const isTerminal = ["delivered", "failed", "cancelled"].includes(detail.run.status);
  const canOpenShell = !detail.inExperiment && Boolean(detail.sandbox?.runtime);
  const canSteer = !detail.inExperiment && detail.executions.length > 0;
  const isWorkHead = workView ? workView.work.head === detail.run.id : false;

  return (
    <div className="space-y-5">
      {/* Top Bar */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-indigo-300"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Overview
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-slate-100">{detail.task.summary}</h2>
            <span className="rounded bg-slate-800 border border-slate-700 px-2 py-0.5 text-[11px] font-mono text-slate-300">
              {detail.task.kind}
            </span>
            <StatusBadge status={detail.run.status} />
            {detail.sandbox?.runtime?.isolation && <IsolationBadge tag={detail.sandbox.runtime.isolation} />}
            <span
              className={`rounded-md border px-2 py-0.5 text-[11px] font-mono font-medium ${
                detail.autonomy === "autonomous"
                  ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                  : "border-amber-500/45 bg-amber-500/15 text-amber-300"
              }`}
            >
              {detail.autonomy}
            </span>
            {detail.inExperiment && (
              <span className="inline-flex items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-[11px] font-mono text-violet-200">
                <Lock className="h-3 w-3" />
                experiment-locked
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-500">
            <span>run {detail.run.id}</span>
            {workView && <span>· work {shortId(workView.work.id, 12)} ({workView.conclusion})</span>}
            <span>· task v{detail.task.seq}</span>
            <span>· created {formatTimestamp(detail.run.createdAt)}</span>
            {latestExec?.metrics?.wallDurationMs !== undefined && (
              <span>· {formatDurationMs(latestExec.metrics.wallDurationMs)}</span>
            )}
            {latestExec?.metrics?.totalTokens !== undefined && (
              <span>· {formatTokens(latestExec.metrics.totalTokens)} tok</span>
            )}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadWorkAndRun()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2.5 py-1.5 text-xs text-slate-300"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reload
          </button>

          {workView && !isWorkHead && workView.work.status !== "closed" && (
            <button
              type="button"
              disabled={busyAction === "select-head"}
              onClick={() =>
                runAction(
                  "select-head",
                  () => api.selectWorkHead(workView.work.id, detail.run.id, workView.work.head),
                  `Moved work head to ${shortId(detail.run.id, 10)}.`,
                )
              }
              className="rounded-lg border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 px-3 py-1.5 text-xs font-medium text-indigo-200"
            >
              Select as Head
            </button>
          )}

          {workView && workView.work.status !== "closed" && (
            <button
              type="button"
              disabled={busyAction === "close-work"}
              onClick={() =>
                runAction(
                  "close-work",
                  () => api.closeWork(workView.work.id),
                  `Closed work ${shortId(workView.work.id, 10)}.`,
                )
              }
              className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs text-slate-200"
            >
              Close Work
            </button>
          )}

          {!isTerminal && (
            <button
              type="button"
              disabled={busyAction === "cancel-run"}
              onClick={() =>
                runAction(
                  "cancel-run",
                  () => api.cancelRun(detail.run.id, "Cancelled from Grounds Web Workbench"),
                  `Requested cancellation for run ${shortId(detail.run.id, 10)}.`,
                )
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 px-3 py-1.5 text-xs font-medium text-rose-200"
            >
              <StopCircle className="h-3.5 w-3.5" />
              Cancel Run
            </button>
          )}
        </div>
      </div>

      {/* Feedback Banner */}
      {banner && (
        <div
          className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5 text-xs ${
            banner.kind === "ok"
              ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
              : "border-rose-500/40 bg-rose-500/10 text-rose-200"
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="text-slate-400 hover:text-slate-200">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Refinement Chain Strip */}
      {workView && workView.runs.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-3.5 space-y-2">
          <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <GitBranch className="h-3.5 w-3.5 text-indigo-400" />
            Work Refinement Chain ({workView.runs.length} round{workView.runs.length === 1 ? "" : "s"})
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {workView.runs.map((r, idx) => {
              const selected = r.id === detail.run.id;
              const isHead = r.id === workView.work.head;
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => {
                    setActiveRunId(r.id);
                    onSelectRun(workView.work.id, r.id);
                  }}
                  className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs transition-colors ${
                    selected
                      ? "border-indigo-500/55 bg-indigo-500/20 text-indigo-100"
                      : "border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <span className="font-mono font-bold text-slate-400">#{idx + 1}</span>
                  <span className="font-mono">{shortId(r.id, 8)}</span>
                  <StatusBadge status={r.status} />
                  {isHead && (
                    <span className="rounded bg-indigo-500 px-1.5 py-0.2 text-[9px] font-mono font-bold text-white">
                      HEAD
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Two-Level Intervention Controls */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 flex flex-wrap items-center justify-between gap-4">
        {detail.inExperiment ? (
          <div className="flex items-center gap-2.5 text-xs text-violet-200">
            <Lock className="h-4 w-4 text-violet-400 shrink-0" />
            <span>
              <strong>Evaluation Isolation Active (ADR 0006):</strong> Interactive container shells and Stop &amp; Steer are hard-blocked (<code className="font-mono">403</code>) on experiment runs to protect measurement integrity. Read-only SSE logs remain available below.
            </span>
          </div>
        ) : (
          <>
            <div className="space-y-0.5">
              <div className="text-xs font-semibold text-slate-100">Controllable Human Intervention</div>
              <p className="text-[11px] text-slate-400">
                Read-only logs never change autonomy. Opening an interactive shell or steering records an audit entry and marks the run <code className="font-mono text-amber-300">human-assisted</code>.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!canOpenShell}
                title={canOpenShell ? "Attach interactive container PTY shell (xterm.js)" : "Requires an active SandboxRuntimeV2 container"}
                onClick={() => setShowTerminal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/45 bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 px-3.5 py-2 text-xs font-semibold text-amber-200 transition-colors"
              >
                <Terminal className="h-3.5 w-3.5" />
                Open Container Shell (xterm)
              </button>

              <button
                type="button"
                disabled={!canSteer}
                title={canSteer ? "Stop active job and record steering directive" : "Requires a managed execution"}
                onClick={() => setShowSteerModal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/45 bg-indigo-500/15 hover:bg-indigo-500/25 disabled:opacity-40 px-3.5 py-2 text-xs font-semibold text-indigo-200 transition-colors"
              >
                <Navigation className="h-3.5 w-3.5" />
                Stop &amp; Steer
              </button>
            </div>
          </>
        )}
      </div>

      {/* Main 2-Column Content: Delivery Review + Contract/Gates/Audit */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Left 8 Cols: Delivery Review Tabs (Git Diff / Working Artifacts / Read-only SSE Logs) */}
        <div className="xl:col-span-8 space-y-3">
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900/70 p-1">
            {(
              [
                { id: "diff", label: "Coding Git Diff", icon: FileCode2 },
                { id: "artifacts", label: `Working Artifacts (${detail.artifacts.length})`, icon: FileText },
                { id: "logs", label: "Read-Only Logs (SSE)", icon: Clock },
              ] as const
            ).map(t => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setDetailTab(t.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    detailTab === t.id
                      ? "bg-indigo-500/20 text-indigo-200 border border-indigo-500/35"
                      : "text-slate-400 hover:text-slate-200 border border-transparent"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t.label}
                </button>
              );
            })}
          </div>

          {detailTab === "diff" && (
            <div>
              {diffLoading ? (
                <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-10 text-center text-xs text-slate-400">
                  Extracting frozen Git diff…
                </div>
              ) : diff ? (
                <DiffViewer diff={diff} />
              ) : (
                <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-8 text-center text-xs text-slate-400">
                  {diffError ?? "No Git candidate delivery attached to this run."}
                </div>
              )}
            </div>
          )}

          {detailTab === "artifacts" && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden">
              {detail.artifacts.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">No saved artifacts attached to this run.</div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-12">
                  <div className="md:col-span-4 border-b md:border-b-0 md:border-r border-slate-800 divide-y divide-slate-800/70">
                    {detail.artifacts.map(art => (
                      <div key={art.id} className="p-3 space-y-1.5">
                        <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
                          slot: {art.slot}
                        </div>
                        {art.files.map(f => {
                          const active =
                            selectedArtFile?.artifactId === art.id && selectedArtFile?.path === f.path;
                          return (
                            <button
                              key={f.path}
                              type="button"
                              onClick={() => setSelectedArtFile({ artifactId: art.id, path: f.path })}
                              className={`w-full text-left rounded-md px-2.5 py-1.5 text-xs font-mono flex items-center justify-between gap-2 ${
                                active
                                  ? "bg-indigo-500/20 text-indigo-200 border border-indigo-500/35"
                                  : "text-slate-300 hover:bg-slate-800/80 border border-transparent"
                              }`}
                            >
                              <span className="truncate">{f.path}</span>
                              <span className="text-[10px] text-slate-500 shrink-0">{f.content.byteLength}B</span>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                  <div className="md:col-span-8 p-4 bg-slate-950/60">
                    {artFileLoading ? (
                      <div className="py-10 text-center text-xs text-slate-500">Reading verified blob…</div>
                    ) : artFileContent ? (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
                          <span>{artFileContent.path}</span>
                          <span>{artFileContent.byteLength} bytes · {shortId(artFileContent.digest, 16)}</span>
                        </div>
                        <pre className="max-h-[480px] overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3.5 text-xs font-mono text-slate-200 whitespace-pre-wrap break-words">
                          {artFileContent.text}
                        </pre>
                      </div>
                    ) : (
                      <div className="py-10 text-center text-xs text-slate-500">Select an artifact file to preview.</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {detailTab === "logs" && (
            <LogStreamPanel
              runId={detail.run.id}
              jobId={latestExec?.sessionRef}
              disabledReason={
                !detail.sandbox?.runtime
                  ? "This run has no attached SandboxRuntimeV2 container to stream logs from."
                  : !latestExec?.sessionRef
                    ? "This run has no active or recorded jobId to stream."
                    : undefined
              }
            />
          )}
        </div>

        {/* Right 4 Cols: Contract Criteria, Gate Verdicts, Intervention Timeline */}
        <div className="xl:col-span-4 space-y-4">
          {/* Task Contract & Acceptance Criteria */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Task Criteria ({detail.task.criteria.length})
              </h3>
              <span className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-400">
                {detail.acceptance.conclusion === "accepted" ? (
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                ) : detail.acceptance.conclusion === "rejected" ? (
                  <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
                ) : (
                  <Clock className="h-3.5 w-3.5 text-amber-400" />
                )}
                {detail.acceptance.conclusion}
              </span>
            </div>

            {detail.task.context && (
              <p className="text-xs text-slate-300 bg-slate-950/60 rounded-lg border border-slate-800 p-2.5 whitespace-pre-wrap">
                {detail.task.context}
              </p>
            )}

            <ul className="space-y-1.5 text-xs">
              {detail.task.criteria.map((c, idx) => (
                <li key={c.id ?? idx} className="rounded-lg border border-slate-800/80 bg-slate-950/50 px-3 py-2 text-slate-200">
                  <span className="font-mono text-[10px] text-slate-500 mr-2">{c.id}</span>
                  {c.statement}
                </li>
              ))}
            </ul>
          </div>

          {/* Independent Acceptance Gate Verdicts */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              Gate Verdicts ({detail.gradings.length})
            </h3>
            {detail.gradings.length === 0 ? (
              <div className="text-xs text-slate-500">No independent grading records yet.</div>
            ) : (
              <div className="space-y-2.5">
                {detail.gradings.map(g => (
                  <div key={g.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-slate-400">{shortId(g.id, 10)}</span>
                      <div className="flex items-center gap-1.5">
                        <StatusBadge status={g.status} />
                        <GradeBadge grade={g.grade} />
                      </div>
                    </div>
                    {g.grade?.form === "criteria" && (
                      <div className="space-y-1 pt-1 border-t border-slate-800/80">
                        {g.grade.items.map((item, idx) => (
                          <div key={idx} className="flex items-start gap-1.5 text-[11px]">
                            {item.final === "satisfied" ? (
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
                            ) : item.final === "unsatisfied" ? (
                              <XCircle className="h-3.5 w-3.5 text-rose-400 shrink-0 mt-0.5" />
                            ) : (
                              <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                            )}
                            <span className="text-slate-300 font-mono">
                              {item.id}: <strong>{item.final}</strong>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    {g.judgeMetadata?.rationale && (
                      <p className="text-[11px] text-slate-300 leading-relaxed">{g.judgeMetadata.rationale}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Intervention Audit Timeline */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              Intervention Audit Timeline ({interventions.length})
            </h3>
            {interventions.length === 0 ? (
              <div className="text-xs text-slate-500">
                No write interventions recorded — execution remains purely <span className="font-mono text-emerald-300">autonomous</span>.
              </div>
            ) : (
              <div className="space-y-2.5">
                {interventions.map(iv => (
                  <div key={iv.id} className="rounded-lg border border-amber-500/30 bg-amber-950/15 p-3 space-y-1 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-amber-200">{iv.kind}</span>
                      <span className="font-mono text-[10px] text-slate-400">by {iv.actor}</span>
                    </div>
                    {iv.reason && <p className="text-[11px] text-slate-200 whitespace-pre-wrap">{iv.reason}</p>}
                    <div className="text-[10px] font-mono text-slate-500">
                      started {formatTimestamp(iv.startedAt)}
                      {iv.endedAt ? ` · ended ${formatTimestamp(iv.endedAt)}` : " · active"}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Level 1: xterm.js Container Shell Modal (lazy-loaded chunk) */}
      {showTerminal && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 bg-slate-950/85 flex items-center justify-center text-xs text-slate-300">
              Loading xterm.js terminal…
            </div>
          }
        >
          <TerminalModal
            runId={detail.run.id}
            taskSummary={detail.task.summary}
            onClose={() => setShowTerminal(false)}
            onInterventionUpdated={() => void loadWorkAndRun()}
          />
        </Suspense>
      )}

      {/* Level 2: Stop & Steer Modal */}
      {showSteerModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">Level 2: Stop &amp; Steer</h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Stops any active job in the container and logs a steering directive (<code className="font-mono">human-assisted</code>).
                </p>
              </div>
              <button type="button" onClick={() => setShowSteerModal(false)} className="text-slate-400 hover:text-slate-200">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-3.5 text-xs">
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Actor</label>
                <input
                  type="text"
                  value={steerActor}
                  onChange={e => setSteerActor(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Steering Instruction</label>
                <textarea
                  rows={4}
                  value={steerInstruction}
                  onChange={e => setSteerInstruction(e.target.value)}
                  placeholder="Describe the course correction or constraint for continuation…"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSteerModal(false)}
                className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!steerInstruction.trim() || busyAction === "steer"}
                onClick={() => void handleSteerSubmit()}
                className="rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {busyAction === "steer" ? "Applying…" : "Stop Job & Record Steer"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
