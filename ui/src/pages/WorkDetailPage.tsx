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
import { useI18n } from "../i18n";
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
  const { t } = useI18n();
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
            // standalone run
          }
        }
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

  useEffect(() => {
    if (!detail || detail.artifacts.length === 0) {
      setSelectedArtFile(null);
      setArtFileContent(null);
      return;
    }
    const firstArt = detail.artifacts[0]!;
    const firstFile = firstArt.files[0];
    if (firstFile) setSelectedArtFile({ artifactId: firstArt.id, path: firstFile.path });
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
      <div className="rounded-2xl g-card p-12 text-center text-xs g-text-muted">{t("work.loading")}</div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-4">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-1.5 text-xs g-text-muted hover:text-[var(--text-primary)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          {t("work.back")}
        </button>
        <div className="rounded-2xl g-card p-10 text-center text-xs g-text-muted">{t("work.emptySelect")}</div>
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
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 text-xs g-text-muted hover:text-[var(--accent)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t("work.back")}
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold g-text tracking-tight">{detail.task.summary}</h2>
            <span className="rounded-full g-subtle border px-2.5 py-0.5 text-[11px] font-mono g-text-secondary">
              {detail.task.kind}
            </span>
            <StatusBadge status={detail.run.status} />
            {detail.sandbox?.runtime?.isolation && <IsolationBadge tag={detail.sandbox.runtime.isolation} />}
            <span
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-mono font-medium ${
                detail.autonomy === "autonomous"
                  ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                  : "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-200"
              }`}
            >
              {detail.autonomy}
            </span>
            {detail.inExperiment && (
              <span className="inline-flex items-center gap-1 rounded-full border border-violet-500/35 bg-violet-500/12 px-2.5 py-0.5 text-[11px] font-mono text-violet-700 dark:text-violet-200">
                <Lock className="h-3 w-3" />
                experiment-locked
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs font-mono g-text-muted">
            <span>run {detail.run.id}</span>
            {workView && <span>· work {shortId(workView.work.id, 12)} ({workView.conclusion})</span>}
            <span>· task v{detail.task.seq}</span>
            <span>· created {formatTimestamp(detail.run.createdAt)}</span>
            {latestExec?.metrics?.wallDurationMs !== undefined && <span>· {formatDurationMs(latestExec.metrics.wallDurationMs)}</span>}
            {latestExec?.metrics?.totalTokens !== undefined && <span>· {formatTokens(latestExec.metrics.totalTokens)} tok</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadWorkAndRun()}
            className="inline-flex items-center gap-1.5 rounded-lg g-btn-secondary px-3 py-1.5 text-xs font-medium"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("work.reload")}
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
              className="rounded-lg g-btn-primary px-3 py-1.5 text-xs font-semibold"
            >
              {t("work.selectHead")}
            </button>
          )}

          {workView && workView.work.status !== "closed" && (
            <button
              type="button"
              disabled={busyAction === "close-work"}
              onClick={() =>
                runAction("close-work", () => api.closeWork(workView.work.id), `Closed work ${shortId(workView.work.id, 10)}.`)
              }
              className="rounded-lg g-btn-secondary px-3 py-1.5 text-xs font-medium"
            >
              {t("work.closeWork")}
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
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/12 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:text-rose-200"
            >
              <StopCircle className="h-3.5 w-3.5" />
              {t("work.cancelRun")}
            </button>
          )}
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs ${
            banner.kind === "ok"
              ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200"
              : "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-200"
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="g-text-muted">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {workView && workView.runs.length > 0 && (
        <div className="rounded-2xl g-card p-4 space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold g-text-secondary">
            <GitBranch className="h-3.5 w-3.5 text-[var(--accent)]" />
            {t("work.chain", { count: workView.runs.length })}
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
                  className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs transition-all ${
                    selected
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold"
                      : "g-subtle g-divider g-text-secondary g-hover"
                  }`}
                >
                  <span className="font-mono font-bold g-text-muted">#{idx + 1}</span>
                  <span className="font-mono">{shortId(r.id, 8)}</span>
                  <StatusBadge status={r.status} />
                  {isHead && (
                    <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.2 text-[9px] font-mono font-bold text-white">
                      HEAD
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Two-Level Human Intervention Bar */}
      <div className="rounded-2xl g-card p-4 flex flex-wrap items-center justify-between gap-4">
        {detail.inExperiment ? (
          <div className="flex items-center gap-2.5 text-xs text-violet-700 dark:text-violet-200">
            <Lock className="h-4 w-4 text-violet-500 shrink-0" />
            <span>
              <strong>{t("work.evalLockTitle")}</strong> {t("work.evalLockDesc")}
            </span>
          </div>
        ) : (
          <>
            <div className="space-y-0.5">
              <div className="text-xs font-semibold g-text">{t("work.interventionTitle")}</div>
              <p className="text-xs g-text-muted">{t("work.interventionDesc")}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!canOpenShell}
                onClick={() => setShowTerminal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/12 hover:bg-amber-500/20 disabled:opacity-40 px-3.5 py-2 text-xs font-semibold text-amber-800 dark:text-amber-200"
              >
                <Terminal className="h-3.5 w-3.5" />
                {t("work.openShell")}
              </button>

              <button
                type="button"
                disabled={!canSteer}
                onClick={() => setShowSteerModal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary disabled:opacity-40 px-3.5 py-2 text-xs font-semibold"
              >
                <Navigation className="h-3.5 w-3.5" />
                {t("work.stopSteer")}
              </button>
            </div>
          </>
        )}
      </div>

      {/* Main 2-Column Delivery & Audit */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        <div className="xl:col-span-8 space-y-3.5">
          <div className="inline-flex rounded-xl border g-divider g-subtle p-1">
            {(
              [
                { id: "diff", label: t("work.tab.diff"), icon: FileCode2 },
                { id: "artifacts", label: t("work.tab.artifacts", { count: detail.artifacts.length }), icon: FileText },
                { id: "logs", label: t("work.tab.logs"), icon: Clock },
              ] as const
            ).map(tItem => {
              const Icon = tItem.icon;
              return (
                <button
                  key={tItem.id}
                  type="button"
                  onClick={() => setDetailTab(tItem.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-all ${
                    detailTab === tItem.id
                      ? "bg-[var(--bg-surface)] g-text shadow-xs border g-divider font-semibold"
                      : "g-text-muted hover:text-[var(--text-primary)] border border-transparent"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tItem.label}
                </button>
              );
            })}
          </div>

          {detailTab === "diff" && (
            <div>
              {diffLoading ? (
                <div className="rounded-2xl g-card p-10 text-center text-xs g-text-muted">{t("work.loadingDiff")}</div>
              ) : diff ? (
                <DiffViewer diff={diff} />
              ) : (
                <div className="rounded-2xl g-card p-10 text-center text-xs g-text-muted">
                  {diffError ?? t("work.noDiff")}
                </div>
              )}
            </div>
          )}

          {detailTab === "artifacts" && (
            <div className="rounded-2xl g-card overflow-hidden">
              {detail.artifacts.length === 0 ? (
                <div className="p-10 text-center text-xs g-text-muted">{t("work.noArtifacts")}</div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-12">
                  <div className="md:col-span-4 border-b md:border-b-0 md:border-r g-divider divide-y g-divider">
                    {detail.artifacts.map(art => (
                      <div key={art.id} className="p-3.5 space-y-1.5">
                        <div className="text-[11px] font-mono uppercase tracking-wider g-text-muted">slot: {art.slot}</div>
                        {art.files.map(f => {
                          const active = selectedArtFile?.artifactId === art.id && selectedArtFile?.path === f.path;
                          return (
                            <button
                              key={f.path}
                              type="button"
                              onClick={() => setSelectedArtFile({ artifactId: art.id, path: f.path })}
                              className={`w-full text-left rounded-lg px-2.5 py-2 text-xs font-mono flex items-center justify-between gap-2 ${
                                active
                                  ? "bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)] font-semibold"
                                  : "g-text-secondary g-hover border border-transparent"
                              }`}
                            >
                              <span className="truncate">{f.path}</span>
                              <span className="text-[10px] g-text-faint shrink-0">{f.content.byteLength}B</span>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                  <div className="md:col-span-8 p-4 g-subtle">
                    {artFileLoading ? (
                      <div className="py-10 text-center text-xs g-text-muted">{t("work.readingBlob")}</div>
                    ) : artFileContent ? (
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between text-[11px] font-mono g-text-muted">
                          <span className="font-semibold g-text">{artFileContent.path}</span>
                          <span>
                            {artFileContent.byteLength} bytes · {shortId(artFileContent.digest, 16)}
                          </span>
                        </div>
                        <pre className="max-h-[480px] overflow-auto rounded-xl g-code border p-4 text-xs font-mono g-text whitespace-pre-wrap break-words">
                          {artFileContent.text}
                        </pre>
                      </div>
                    ) : (
                      <div className="py-10 text-center text-xs g-text-muted">{t("work.selectArtifact")}</div>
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

        {/* Right Column */}
        <div className="xl:col-span-4 space-y-4">
          <div className="rounded-2xl g-card p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider g-text-muted">
                {t("work.criteria", { count: detail.task.criteria.length })}
              </h3>
              <span className="inline-flex items-center gap-1 text-xs font-mono g-text-secondary">
                {detail.acceptance.conclusion === "accepted" ? (
                  <ShieldCheck className="h-4 w-4 text-emerald-500" />
                ) : detail.acceptance.conclusion === "rejected" ? (
                  <ShieldAlert className="h-4 w-4 text-rose-500" />
                ) : (
                  <Clock className="h-4 w-4 text-amber-500" />
                )}
                {detail.acceptance.conclusion}
              </span>
            </div>

            {detail.task.context && (
              <p className="text-xs g-text-secondary g-subtle rounded-xl border p-3 whitespace-pre-wrap leading-relaxed">
                {detail.task.context}
              </p>
            )}

            <ul className="space-y-2 text-xs">
              {detail.task.criteria.map((c, idx) => (
                <li key={c.id ?? idx} className="rounded-xl g-subtle border px-3 py-2.5 g-text">
                  <span className="font-mono text-[10px] g-text-faint mr-2">{c.id}</span>
                  {c.statement}
                </li>
              ))}
            </ul>
          </div>

          <div className="rounded-2xl g-card p-5 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider g-text-muted">
              {t("work.gates", { count: detail.gradings.length })}
            </h3>
            {detail.gradings.length === 0 ? (
              <div className="text-xs g-text-muted">{t("work.noGates")}</div>
            ) : (
              <div className="space-y-2.5">
                {detail.gradings.map(g => (
                  <div key={g.id} className="rounded-xl g-subtle border p-3 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] g-text-muted">{shortId(g.id, 10)}</span>
                      <div className="flex items-center gap-1.5">
                        <StatusBadge status={g.status} />
                        <GradeBadge grade={g.grade} />
                      </div>
                    </div>
                    {g.grade?.form === "criteria" && (
                      <div className="space-y-1 pt-1.5 border-t g-divider">
                        {g.grade.items.map((item, idx) => (
                          <div key={idx} className="flex items-start gap-1.5 text-[11px]">
                            {item.final === "satisfied" ? (
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                            ) : item.final === "unsatisfied" ? (
                              <XCircle className="h-3.5 w-3.5 text-rose-500 shrink-0 mt-0.5" />
                            ) : (
                              <AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                            )}
                            <span className="g-text-secondary font-mono">
                              {item.id}: <strong className="g-text">{item.final}</strong>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    {g.judgeMetadata?.rationale && (
                      <p className="text-xs g-text-secondary leading-relaxed">{g.judgeMetadata.rationale}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-2xl g-card p-5 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider g-text-muted">
              {t("work.timeline", { count: interventions.length })}
            </h3>
            {interventions.length === 0 ? (
              <div className="text-xs g-text-muted">{t("work.noInterventions")}</div>
            ) : (
              <div className="space-y-2.5">
                {interventions.map(iv => (
                  <div key={iv.id} className="rounded-xl border border-amber-500/30 bg-amber-500/[0.08] p-3 space-y-1 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-amber-800 dark:text-amber-200">{iv.kind}</span>
                      <span className="font-mono text-[10px] g-text-muted">by {iv.actor}</span>
                    </div>
                    {iv.reason && <p className="text-xs g-text whitespace-pre-wrap">{iv.reason}</p>}
                    <div className="text-[10px] font-mono g-text-muted">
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

      {showTerminal && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center text-xs text-slate-200">
              {t("term.loading")}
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

      {showSteerModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl g-modal overflow-hidden">
            <div className="px-6 py-4 border-b g-divider flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold g-text">{t("work.steerTitle")}</h3>
                <p className="text-xs g-text-muted mt-0.5">{t("work.steerDesc")}</p>
              </div>
              <button type="button" onClick={() => setShowSteerModal(false)} className="rounded-lg p-1 g-text-muted g-hover">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs">
              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("work.actor")}</label>
                <input
                  type="text"
                  value={steerActor}
                  onChange={e => setSteerActor(e.target.value)}
                  className="w-full rounded-xl g-input px-3 py-2 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("work.instruction")}</label>
                <textarea
                  rows={4}
                  value={steerInstruction}
                  onChange={e => setSteerInstruction(e.target.value)}
                  placeholder={t("work.instructionPlaceholder")}
                  className="w-full rounded-xl g-input p-3"
                />
              </div>
            </div>
            <div className="px-6 py-4 border-t g-divider flex items-center justify-end gap-2">
              <button type="button" onClick={() => setShowSteerModal(false)} className="rounded-lg g-btn-secondary px-4 py-2 text-xs font-medium">
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={!steerInstruction.trim() || busyAction === "steer"}
                onClick={() => void handleSteerSubmit()}
                className="rounded-lg g-btn-primary disabled:opacity-50 px-4 py-2 text-xs font-semibold"
              >
                {busyAction === "steer" ? t("work.applying") : t("work.applySteer")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
