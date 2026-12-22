import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Copy,
  FileCode2,
  FileText,
  GitBranch,
  Loader2,
  Lock,
  Navigation,
  RefreshCw,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  StopCircle,
  Terminal,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type {
  ArtifactFileResponse,
  AssetDefinitionView,
  CheckOutputResponse,
  CriterionVerdictView,
  DeliveryProofResponse,
  DeterministicCheckResultView,
  GateRuntimePolicy,
  GradingRecordView,
  RunDetailView,
  RunGitDiffResponse,
  WorkViewResponse,
} from "../api/types";
import { GradeBadge, IsolationBadge, StatusBadge } from "../components/Badges";
import { DiffViewer } from "../components/DiffViewer";
import { LogStreamPanel } from "../components/LogStreamPanel";
import { useI18n } from "../i18n";
import { formatDurationMs, formatTimestamp, formatTokens, shortId } from "../utils/format";

const TerminalModal = lazy(() =>
  import("../components/TerminalModal").then(m => ({ default: m.TerminalModal })),
);

type DetailTab = "diff" | "artifacts" | "logs";

function faultMessageOf(fault: GradingRecordView["fault"]): string | null {
  if (!fault) return null;
  if (typeof fault === "string") return fault;
  return fault.kind ? `[${fault.kind}] ${fault.message}` : fault.message;
}

function gateStatusLabel(g: GradingRecordView): string {
  if (g.status === "grader_fault") return "grader_fault";
  if (g.status === "cancelled") return "cancelled";
  if (g.status === "running") return "pending";
  if (g.status === "completed" && g.grade?.form === "criteria") {
    const checksOk = (g.checks ?? []).every(c => c.status === "passed" && c.exitCode === 0);
    return g.grade.items.every(i => i.final === "satisfied") && checksOk ? "accepted" : "rejected";
  }
  return g.status;
}

function verdictPillClass(verdict: string | undefined): string {
  if (verdict === "satisfied" || verdict === "corroborated") {
    return "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
  }
  if (verdict === "unsatisfied" || verdict === "contradicted") {
    return "border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300";
  }
  return "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300";
}

function evidenceListOf(evidence: CriterionVerdictView["evidence"]): readonly string[] {
  if (!evidence) return [];
  if (typeof evidence === "string") return evidence.length > 0 ? [evidence] : [];
  return evidence;
}

function isCriteriaPiJudgeGrader(asset: AssetDefinitionView): boolean {
  const content = asset.latestContent;
  if (!content || !asset.head.revisionId) return false;
  const scale = content.scale as { form?: unknown } | undefined;
  return content.strategy === "agent" && content.builtin === "pi-judge" && scale?.form === "criteria";
}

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

  const [gateRuntimePolicy, setGateRuntimePolicy] = useState<GateRuntimePolicy>("auto");
  const [selectedGateGrader, setSelectedGateGrader] = useState<string>("");
  const [criteriaGraders, setCriteriaGraders] = useState<readonly AssetDefinitionView[]>([]);
  const [showGateHistory, setShowGateHistory] = useState(false);
  const prevHasRunningGate = useRef(false);

  const [openCheckOutput, setOpenCheckOutput] = useState<{
    gradingId: string;
    checkId: string;
    stream: "stdout" | "stderr";
  } | null>(null);
  const [checkOutputCache, setCheckOutputCache] = useState<Record<string, CheckOutputResponse>>({});
  const [checkOutputLoading, setCheckOutputLoading] = useState<string | null>(null);
  const [checkOutputError, setCheckOutputError] = useState<Record<string, string>>({});

  const [showProofModal, setShowProofModal] = useState(false);
  const [proofLoading, setProofLoading] = useState(false);
  const [proofData, setProofData] = useState<DeliveryProofResponse | null>(null);
  const [proofError, setProofError] = useState<string | null>(null);
  const [proofCopied, setProofCopied] = useState(false);

  useEffect(() => {
    if (runId) setActiveRunId(runId);
  }, [runId]);

  const loadWorkAndRun = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent === true;
    if (!silent) {
      setLoading(true);
      setBanner(null);
    }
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
        if (!silent) {
          const hasCandidate = d.run.manifest?.items.some(i => i.type === "candidate");
          if (hasCandidate) setDetailTab("diff");
          else if (d.artifacts.length > 0) setDetailTab("artifacts");
          else setDetailTab("logs");
        }
      } else {
        setDetail(null);
      }
    } catch (err) {
      if (!silent) {
        setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [workId, activeRunId]);

  useEffect(() => {
    void loadWorkAndRun();
  }, [loadWorkAndRun]);

  const canRunPiGate = Boolean(
    detail && detail.run.status === "delivered" && !detail.inExperiment && detail.task.criteria.length > 0,
  );
  const hasRunningGate = Boolean(detail?.gradings.some(g => g.status === "running"));

  useEffect(() => {
    if (!canRunPiGate) return;
    let cancelled = false;
    api
      .assets()
      .then(res => {
        if (!cancelled) {
          setCriteriaGraders(res.graders.filter(isCriteriaPiJudgeGrader));
        }
      })
      .catch(() => {
        // Optional grader list; built-in Pi Judge gate remains available.
      });
    return () => {
      cancelled = true;
    };
  }, [canRunPiGate]);

  useEffect(() => {
    if (prevHasRunningGate.current && !hasRunningGate) {
      void onDataChanged();
    }
    prevHasRunningGate.current = hasRunningGate;
  }, [hasRunningGate, onDataChanged]);

  useEffect(() => {
    if (!hasRunningGate) return;
    const timer = window.setInterval(() => {
      void loadWorkAndRun({ silent: true });
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasRunningGate, loadWorkAndRun]);

  const sortedGradings = useMemo(() => {
    if (!detail) return [];
    return [...detail.gradings].sort((a, b) => {
      const seqDiff = (b.requestSeq ?? 0) - (a.requestSeq ?? 0);
      if (seqDiff !== 0) return seqDiff;
      return b.createdAt.localeCompare(a.createdAt);
    });
  }, [detail]);

  const criteriaById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of detail?.task.criteria ?? []) {
      map.set(c.id, c.statement);
    }
    return map;
  }, [detail]);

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

  const handleLaunchPiGate = async () => {
    if (!detail) return;
    setBusyAction("launch-pi-gate");
    setBanner(null);
    try {
      const picked = criteriaGraders.find(g => g.id === selectedGateGrader);
      const res = await api.launchPiJudgeGate(detail.run.id, {
        runtimePolicy: gateRuntimePolicy,
        ...(picked?.head.revisionId
          ? { graderId: picked.id, graderRevisionId: picked.head.revisionId }
          : {}),
      });
      setBanner({
        kind: "ok",
        text: res.alreadyRunning
          ? t("work.gate.alreadyRunning", { id: shortId(res.gradingId, 10) })
          : t("work.gate.launchedOk", { id: shortId(res.gradingId, 10) }),
      });
      await loadWorkAndRun({ silent: true });
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelGate = async (gradingId: string) => {
    setBusyAction(`cancel-gate:${gradingId}`);
    setBanner(null);
    try {
      const res = await api.cancelGrading(gradingId);
      setBanner({
        kind: "ok",
        text: t("work.gate.cancelledOk", { id: shortId(gradingId, 10), status: res.status }),
      });
      await loadWorkAndRun({ silent: true });
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReconcileGate = async (gradingId: string) => {
    setBusyAction(`reconcile-gate:${gradingId}`);
    setBanner(null);
    try {
      const res = await api.reconcileGrading(gradingId);
      const statusDetail = res.detail ? `${res.status} (${res.detail})` : res.status;
      setBanner({
        kind: "ok",
        text: t("work.gate.reconciledOk", { id: shortId(gradingId, 10), status: statusDetail }),
      });
      await loadWorkAndRun({ silent: true });
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  useEffect(() => {
    setOpenCheckOutput(null);
    setShowProofModal(false);
    setProofData(null);
    setProofError(null);
    setProofCopied(false);
  }, [detail?.run.id]);

  const handleToggleCheckOutput = async (gradingId: string, checkId: string, stream: "stdout" | "stderr") => {
    if (
      openCheckOutput?.gradingId === gradingId &&
      openCheckOutput.checkId === checkId &&
      openCheckOutput.stream === stream
    ) {
      setOpenCheckOutput(null);
      return;
    }
    setOpenCheckOutput({ gradingId, checkId, stream });
    const key = `${gradingId}:${checkId}:${stream}`;
    if (checkOutputCache[key]) return;
    setCheckOutputLoading(key);
    setCheckOutputError(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    try {
      const res = await api.getCheckOutput(gradingId, checkId, stream);
      setCheckOutputCache(prev => ({ ...prev, [key]: res }));
    } catch (err) {
      const message = err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err);
      setCheckOutputError(prev => ({ ...prev, [key]: message }));
    } finally {
      setCheckOutputLoading(curr => (curr === key ? null : curr));
    }
  };

  const handleOpenProofModal = async () => {
    if (!detail) return;
    setShowProofModal(true);
    setProofLoading(true);
    setProofError(null);
    setProofCopied(false);
    try {
      const res = await api.getRunProof(detail.run.id);
      setProofData(res);
    } catch (err) {
      setProofData(null);
      setProofError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      setProofLoading(false);
    }
  };

  const handleCopyProofMarkdown = async () => {
    if (!proofData?.markdown) return;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(proofData.markdown);
        copied = true;
      }
    } catch {
      // Fallback below
    }
    if (!copied) {
      try {
        const el = document.createElement("textarea");
        el.value = proofData.markdown;
        el.setAttribute("readonly", "");
        el.style.position = "fixed";
        el.style.opacity = "0";
        document.body.appendChild(el);
        el.select();
        copied = document.execCommand("copy");
        document.body.removeChild(el);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setProofCopied(true);
      window.setTimeout(() => setProofCopied(false), 2000);
    }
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
  const latestGate = sortedGradings[0];
  const priorGates = sortedGradings.slice(1);

  const renderGateCard = (g: GradingRecordView, opts?: { isLatest?: boolean }) => {
    const statusLabel = gateStatusLabel(g);
    const isAdopted = detail.acceptance.adopted === g.id;
    const faultText = faultMessageOf(g.fault);
    const jm = g.judgeMetadata;
    const isRunning = g.status === "running";

    return (
      <div
        key={g.id}
        className={`rounded-xl border p-4 space-y-3 text-xs ${
          g.status === "grader_fault"
            ? "border-rose-500/40 bg-rose-500/[0.04]"
            : "g-subtle g-divider"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {opts?.isLatest && (
              <span className="rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent-text)]">
                {t("work.gate.latest")}
              </span>
            )}
            <span className="font-mono text-[11px] g-text-secondary">
              {g.requestSeq !== undefined ? `#${g.requestSeq} · ` : ""}
              {shortId(g.id, 12)}
            </span>
            <StatusBadge status={statusLabel} />
            {g.grade && g.grade.form !== "criteria" && <GradeBadge grade={g.grade} />}
            {isAdopted && (
              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                {t("work.gate.adopted")}
              </span>
            )}
            {isRunning && g.cancelIntent && (
              <span className="rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                {t("work.gate.cancelPending")}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-mono g-text-muted">
              {formatTimestamp(g.terminalAt ?? g.completedAt ?? g.createdAt)}
            </span>
            {isRunning && (
              <>
                <button
                  type="button"
                  disabled={busyAction === `reconcile-gate:${g.id}`}
                  onClick={() => void handleReconcileGate(g.id)}
                  className="inline-flex items-center gap-1 rounded-lg g-btn-secondary disabled:opacity-50 px-2.5 py-1 text-[11px] font-medium"
                >
                  <Wrench className="h-3 w-3" />
                  {t("work.gate.reconcile")}
                </button>
                <button
                  type="button"
                  disabled={busyAction === `cancel-gate:${g.id}`}
                  onClick={() => void handleCancelGate(g.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/12 hover:bg-rose-500/20 disabled:opacity-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 dark:text-rose-200"
                >
                  <StopCircle className="h-3 w-3" />
                  {t("work.gate.cancel")}
                </button>
              </>
            )}
          </div>
        </div>

        {/* JudgeMetadata summary row */}
        {jm && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
            {(jm.judgeProvider || jm.judgeModel) && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface)] border g-divider px-2.5 py-0.5 g-text-secondary">
                <Sparkles className="h-3 w-3 text-violet-500" />
                {jm.judgeProvider ?? "pi"}
                {jm.judgeModel ? ` / ${jm.judgeModel}` : ""}
              </span>
            )}
            <IsolationBadge tag={jm.judgeIsolation} />
            {jm.containerIsolation && <IsolationBadge tag={jm.containerIsolation} />}
            {jm.runtimeBackend && (
              <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2.5 py-0.5 g-text-secondary">
                backend:{jm.runtimeBackend}
              </span>
            )}
            {jm.traceIncluded && (
              <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2.5 py-0.5 g-text-secondary">
                trace:{jm.traceIncluded}
              </span>
            )}
            {jm.metrics?.wallDurationMs !== undefined && (
              <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2.5 py-0.5 g-text-muted">
                {formatDurationMs(jm.metrics.wallDurationMs)}
              </span>
            )}
            {jm.metrics?.totalTokens !== undefined ? (
              <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2.5 py-0.5 g-text-muted">
                {formatTokens(jm.metrics.totalTokens)} tok
                {jm.metrics.usageCoverage && jm.metrics.usageCoverage !== "complete"
                  ? ` (${jm.metrics.usageCoverage})`
                  : ""}
              </span>
            ) : (
              jm.metrics?.usageCoverage && (
                <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2.5 py-0.5 g-text-muted">
                  tokens:{jm.metrics.usageCoverage}
                </span>
              )
            )}
          </div>
        )}

        {/* Prominent grader_fault disclosure */}
        {g.status === "grader_fault" && (
          <div className="rounded-xl border border-rose-500/45 bg-rose-500/12 p-3 text-rose-800 dark:text-rose-200 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-xs">
              <ShieldAlert className="h-4 w-4 text-rose-500 shrink-0" />
              {t("work.gate.faultTitle")}
            </div>
            <p className="font-mono text-[11px] whitespace-pre-wrap break-words">
              {faultText ?? "Grader reported an unspecified fault."}
            </p>
          </div>
        )}

        {/* Deterministic Checks (Machine Verified) */}
        {g.checks && g.checks.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider g-text-secondary">
              <Terminal className="h-3.5 w-3.5 text-[var(--accent)]" />
              {t("work.checks.title")}
            </div>
            <div className="overflow-x-auto rounded-xl border g-divider bg-[var(--bg-surface)]">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b g-divider g-subtle text-[10px] uppercase tracking-wider g-text-muted">
                    <th className="py-2 px-3 font-semibold">{t("work.checks.col.id")}</th>
                    <th className="py-2 px-2.5 font-semibold">{t("work.checks.col.command")}</th>
                    <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.checks.col.exit")}</th>
                    <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.checks.col.duration")}</th>
                    <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.checks.col.status")}</th>
                    <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.checks.col.logs")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y g-divider">
                  {g.checks.map((chk: DeterministicCheckResultView) => {
                    const isOpenHere = openCheckOutput?.gradingId === g.id && openCheckOutput.checkId === chk.id;
                    const activeStream = isOpenHere ? openCheckOutput.stream : null;
                    const cacheKey = activeStream ? `${g.id}:${chk.id}:${activeStream}` : null;
                    const loadedOut = cacheKey ? checkOutputCache[cacheKey] : undefined;
                    const isLoadingOut = cacheKey !== null && checkOutputLoading === cacheKey;
                    const outErr = cacheKey ? checkOutputError[cacheKey] : undefined;
                    return (
                      <tr key={chk.id} className="align-top">
                        <td className="py-2 px-3 font-mono font-semibold g-text whitespace-nowrap">{chk.id}</td>
                        <td className="py-2 px-2.5 min-w-[220px] space-y-1">
                          <div className="font-mono text-[11px] g-text-secondary break-all">
                            {chk.argv.join(" ")}
                          </div>
                          {chk.workdir && (
                            <div className="font-mono text-[10px] g-text-faint">cwd: {chk.workdir}</div>
                          )}
                          {isOpenHere && activeStream && (
                            <div className="mt-2 rounded-lg border g-divider g-subtle p-2.5 space-y-1.5">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono g-text-muted">
                                <span className="font-semibold g-text-secondary">{activeStream}</span>
                                {loadedOut && (
                                  <span>
                                    {loadedOut.byteLength}B · {shortId(loadedOut.digest, 16)}
                                  </span>
                                )}
                              </div>
                              {isLoadingOut ? (
                                <div className="flex items-center gap-1.5 text-[11px] g-text-muted py-2">
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                  {t("work.checks.loadingOutput")}
                                </div>
                              ) : outErr ? (
                                <div className="text-[11px] font-mono text-rose-600 dark:text-rose-300">{outErr}</div>
                              ) : loadedOut ? (
                                <>
                                  {loadedOut.truncated && (
                                    <div className="text-[10px] font-mono text-amber-700 dark:text-amber-300">
                                      {t("work.checks.truncated", {
                                        shown: loadedOut.text.length,
                                        total: loadedOut.observedBytes,
                                      })}
                                    </div>
                                  )}
                                  <pre className="max-h-56 overflow-auto rounded-lg g-code border p-2.5 text-[11px] font-mono g-text whitespace-pre-wrap break-words">
                                    {loadedOut.text || t("work.checks.emptyOutput")}
                                  </pre>
                                </>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-2.5 font-mono text-[11px] whitespace-nowrap g-text-secondary">
                          {chk.exitCode}
                        </td>
                        <td className="py-2 px-2.5 font-mono text-[11px] whitespace-nowrap g-text-muted">
                          {formatDurationMs(chk.durationMs)}
                        </td>
                        <td className="py-2 px-2.5 whitespace-nowrap">
                          {chk.status === "passed" ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                              <CheckCircle2 className="h-3 w-3" />
                              {t("work.checks.passed")}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/12 px-2 py-0.5 text-[10px] font-mono font-semibold text-rose-700 dark:text-rose-300">
                              <XCircle className="h-3 w-3" />
                              {t("work.checks.failed")}
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-2.5 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {chk.stdout && (
                              <button
                                type="button"
                                onClick={() => void handleToggleCheckOutput(g.id, chk.id, "stdout")}
                                className={`rounded-md border px-2 py-0.5 text-[10px] font-mono transition-colors ${
                                  activeStream === "stdout"
                                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold"
                                    : "g-divider g-subtle g-text-secondary g-hover"
                                }`}
                              >
                                {t("work.checks.stdout")}
                              </button>
                            )}
                            {chk.stderr && (
                              <button
                                type="button"
                                onClick={() => void handleToggleCheckOutput(g.id, chk.id, "stderr")}
                                className={`rounded-md border px-2 py-0.5 text-[10px] font-mono transition-colors ${
                                  activeStream === "stderr"
                                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold"
                                    : "g-divider g-subtle g-text-secondary g-hover"
                                }`}
                              >
                                {t("work.checks.stderr")}
                              </button>
                            )}
                            {!chk.stdout && !chk.stderr && (
                              <span className="font-mono text-[10px] g-text-faint">—</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Per-criterion verdict matrix */}
        {g.grade?.form === "criteria" && (
          <div className="overflow-x-auto rounded-xl border g-divider bg-[var(--bg-surface)]">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b g-divider g-subtle text-[10px] uppercase tracking-wider g-text-muted">
                  <th className="py-2 px-3 font-semibold">{t("work.gate.col.criterion")}</th>
                  <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.gate.col.independent")}</th>
                  <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.gate.col.reconciliation")}</th>
                  <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.gate.col.final")}</th>
                </tr>
              </thead>
              <tbody className="divide-y g-divider">
                {g.grade.items.map((item, idx) => {
                  const cid = item.criterionId ?? item.id ?? `c-${idx + 1}`;
                  const statement = criteriaById.get(cid);
                  const evList = evidenceListOf(item.evidence);
                  return (
                    <tr key={`${cid}-${idx}`} className="align-top">
                      <td className="py-2.5 px-3 space-y-1.5 min-w-[260px]">
                        <div className="flex items-start gap-1.5">
                          {item.final === "satisfied" ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                          ) : item.final === "unsatisfied" ? (
                            <XCircle className="h-3.5 w-3.5 text-rose-500 shrink-0 mt-0.5" />
                          ) : (
                            <AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                          )}
                          <div className="space-y-0.5">
                            <div className="g-text font-medium leading-snug">
                              {statement ?? cid}
                            </div>
                            <div className="font-mono text-[10px] g-text-faint">{cid}</div>
                          </div>
                        </div>
                        {item.rationale && (
                          <p className="text-[11px] g-text-secondary leading-relaxed pl-5 whitespace-pre-wrap">
                            {item.rationale}
                          </p>
                        )}
                        {evList.length > 0 && (
                          <div className="pl-5 space-y-1">
                            <div className="text-[10px] font-semibold uppercase tracking-wider g-text-faint">
                              {t("work.gate.evidence")}
                            </div>
                            <ul className="space-y-0.5 list-disc list-inside text-[11px] font-mono g-text-muted">
                              {evList.map((ev, eIdx) => (
                                <li key={eIdx} className="break-words">{ev}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {item.independent ? (
                          <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-mono font-medium ${verdictPillClass(item.independent)}`}>
                            {item.independent}
                          </span>
                        ) : (
                          <span className="font-mono text-[10px] g-text-faint">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {item.reconciliation ? (
                          <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-mono font-medium ${verdictPillClass(item.reconciliation)}`}>
                            {item.reconciliation}
                          </span>
                        ) : (
                          <span className="font-mono text-[10px] g-text-faint">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-mono font-semibold ${verdictPillClass(item.final)}`}>
                          {item.final}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Top-level judge rationale/evidence (for non-criteria or summary notes) */}
        {jm?.rationale && (
          <p className="text-xs g-text-secondary leading-relaxed whitespace-pre-wrap">{jm.rationale}</p>
        )}
        {jm?.evidence && jm.evidence.length > 0 && (
          <ul className="space-y-0.5 list-disc list-inside text-[11px] font-mono g-text-muted">
            {jm.evidence.map((ev, idx) => (
              <li key={idx} className="break-words">{ev}</li>
            ))}
          </ul>
        )}
      </div>
    );
  };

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
          {detail.run.status === "delivered" && (
            <button
              type="button"
              onClick={() => void handleOpenProofModal()}
              className="inline-flex items-center gap-1.5 rounded-lg g-btn-secondary px-3 py-1.5 text-xs font-medium"
            >
              <ClipboardCheck className="h-3.5 w-3.5 text-[var(--accent)]" />
              {t("work.proof.button")}
            </button>
          )}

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

      {/* Independent Gate (Pi Judge) Section */}
      {(canRunPiGate || sortedGradings.length > 0 || (detail.task.verificationCommands?.length ?? 0) > 0) && (
        <div className="rounded-2xl g-card p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Scale className="h-4 w-4 text-[var(--accent)]" />
                <h3 className="text-sm font-semibold g-text">{t("work.gate.title")}</h3>
                <StatusBadge status={detail.acceptance.conclusion} />
                {detail.acceptance.disputed && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                    <AlertTriangle className="h-3 w-3" />
                    {t("work.gate.disputed")}
                  </span>
                )}
              </div>
              {canRunPiGate && <p className="text-xs g-text-muted">{t("work.gate.desc")}</p>}
            </div>

            {canRunPiGate && (
              <div className="flex flex-wrap items-end gap-2.5">
                <div>
                  <label className="block text-[10px] font-medium uppercase tracking-wider g-text-muted mb-1">
                    {t("work.gate.runtimePolicy")}
                  </label>
                  <select
                    value={gateRuntimePolicy}
                    onChange={e => setGateRuntimePolicy(e.target.value as GateRuntimePolicy)}
                    className="rounded-lg g-input px-2.5 py-1.5 text-xs font-mono"
                  >
                    <option value="auto">auto</option>
                    <option value="microsandbox">microsandbox</option>
                    <option value="docker">docker</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] font-medium uppercase tracking-wider g-text-muted mb-1">
                    {t("work.gate.grader")}
                  </label>
                  <select
                    value={selectedGateGrader}
                    onChange={e => setSelectedGateGrader(e.target.value)}
                    className="rounded-lg g-input px-2.5 py-1.5 text-xs max-w-[240px]"
                  >
                    <option value="">{t("work.gate.builtinDefault")}</option>
                    {criteriaGraders.map(g => (
                      <option key={g.id} value={g.id}>
                        {g.name} (v{g.head.seq})
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  disabled={busyAction === "launch-pi-gate"}
                  onClick={() => void handleLaunchPiGate()}
                  className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary disabled:opacity-50 px-3.5 py-1.5 text-xs font-semibold"
                >
                  {busyAction === "launch-pi-gate" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  {busyAction === "launch-pi-gate" ? t("work.gate.launching") : t("work.gate.launch")}
                </button>
              </div>
            )}
          </div>

          {hasRunningGate && (
            <div className="flex items-center gap-2 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-2 text-xs text-indigo-700 dark:text-indigo-200">
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              <span>{t("work.gate.runningHint")}</span>
            </div>
          )}

          {detail.task.verificationCommands &&
            detail.task.verificationCommands.length > 0 &&
            !(latestGate?.checks && latestGate.checks.length > 0) && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider g-text-secondary">
                    <Terminal className="h-3.5 w-3.5 text-[var(--accent)]" />
                    {t("work.checks.title")}
                  </div>
                  <span className="text-[11px] g-text-muted">{t("work.checks.declaredHint")}</span>
                </div>
                <div className="overflow-x-auto rounded-xl border g-divider bg-[var(--bg-surface)]">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b g-divider g-subtle text-[10px] uppercase tracking-wider g-text-muted">
                        <th className="py-2 px-3 font-semibold">{t("work.checks.col.id")}</th>
                        <th className="py-2 px-2.5 font-semibold">{t("work.checks.col.command")}</th>
                        <th className="py-2 px-2.5 font-semibold whitespace-nowrap">{t("work.checks.col.status")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y g-divider">
                      {detail.task.verificationCommands.map(cmd => (
                        <tr key={cmd.id}>
                          <td className="py-2 px-3 font-mono font-semibold g-text whitespace-nowrap">{cmd.id}</td>
                          <td className="py-2 px-2.5 font-mono text-[11px] g-text-secondary break-all">
                            {cmd.argv.join(" ")}
                            {cmd.workdir && <span className="ml-2 text-[10px] g-text-faint">(cwd: {cmd.workdir})</span>}
                          </td>
                          <td className="py-2 px-2.5 whitespace-nowrap">
                            <span className="inline-flex rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-mono text-amber-800 dark:text-amber-300">
                              {t("work.checks.pending")}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

          {latestGate ? (
            <div className="space-y-3">
              {renderGateCard(latestGate, { isLatest: sortedGradings.length > 1 })}

              {priorGates.length > 0 && (
                <div className="space-y-2.5">
                  <button
                    type="button"
                    onClick={() => setShowGateHistory(prev => !prev)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium g-text-muted hover:text-[var(--text-primary)]"
                  >
                    {showGateHistory ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    {t("work.gate.history", { count: priorGates.length })}
                  </button>
                  {showGateHistory && (
                    <div className="space-y-2.5">
                      {priorGates.map(g => renderGateCard(g))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs g-text-muted">{t("work.noGates")}</div>
          )}
        </div>
      )}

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

          {!canRunPiGate && sortedGradings.length === 0 && (
            <div className="rounded-2xl g-card p-5 space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider g-text-muted">
                {t("work.gates", { count: 0 })}
              </h3>
              <div className="text-xs g-text-muted">{t("work.noGates")}</div>
            </div>
          )}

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

      {showProofModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="w-full max-w-3xl rounded-2xl g-modal overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 border-b g-divider flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold g-text flex items-center gap-2">
                  <ClipboardCheck className="h-4 w-4 text-[var(--accent)]" />
                  {t("work.proof.modalTitle")}
                </h3>
                <p className="text-xs g-text-muted mt-0.5">{t("work.proof.modalDesc")}</p>
              </div>
              <button
                type="button"
                onClick={() => setShowProofModal(false)}
                className="rounded-lg p-1 g-text-muted g-hover"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-6 space-y-4 overflow-y-auto text-xs">
              {proofLoading ? (
                <div className="py-10 flex items-center justify-center gap-2 g-text-muted">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{t("work.proof.loading")}</span>
                </div>
              ) : proofError ? (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-4 text-rose-700 dark:text-rose-200 font-mono">
                  {proofError}
                </div>
              ) : proofData ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={proofData.proof.acceptance.conclusion} />
                    <StatusBadge status={proofData.proof.run.status} />
                    {proofData.proof.execution.isolation && (
                      <IsolationBadge tag={proofData.proof.execution.isolation} />
                    )}
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-mono font-medium ${
                        proofData.proof.execution.autonomy === "autonomous"
                          ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                          : "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-200"
                      }`}
                    >
                      {proofData.proof.execution.autonomy}
                    </span>
                    {proofData.proof.warnings.length === 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {t("work.proof.cleanBadge")}
                      </span>
                    )}
                  </div>

                  {proofData.proof.warnings.length > 0 && (
                    <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 space-y-1.5 text-amber-900 dark:text-amber-200">
                      <div className="flex items-center gap-1.5 font-semibold text-xs">
                        <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
                        {t("work.proof.warningsTitle", { count: proofData.proof.warnings.length })}
                      </div>
                      <ul className="list-disc list-inside space-y-0.5 text-[11px]">
                        {proofData.proof.warnings.map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <pre className="max-h-[48vh] overflow-auto rounded-xl g-code border p-4 text-[11px] font-mono g-text whitespace-pre-wrap break-words">
                    {proofData.markdown}
                  </pre>
                </>
              ) : null}
            </div>

            <div className="px-6 py-4 border-t g-divider flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowProofModal(false)}
                className="rounded-lg g-btn-secondary px-4 py-2 text-xs font-medium"
              >
                {t("common.close")}
              </button>
              <button
                type="button"
                disabled={!proofData?.markdown}
                onClick={() => void handleCopyProofMarkdown()}
                className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary disabled:opacity-50 px-4 py-2 text-xs font-semibold"
              >
                {proofCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {proofCopied ? t("work.proof.copied") : t("work.proof.copy")}
              </button>
            </div>
          </div>
        </div>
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
