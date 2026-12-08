import { useEffect, useState } from "react";
import {
  CheckSquare,
  ChevronRight,
  FileCode2,
  FlaskConical,
  GitCompareArrows,
  Play,
  Plus,
  RotateCcw,
  Square,
  StopCircle,
  Upload,
  X,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type {
  AssetsResponse,
  BatchInspectResponse,
  BatchOverviewItem,
  ExperimentPlanView,
  SuiteRevisionResponse,
} from "../api/types";
import { GradeBadge, StatusBadge } from "../components/Badges";
import { useI18n } from "../i18n";
import { formatTimestamp, shortId } from "../utils/format";

type SubTab = "batches" | "suites" | "experiments";

const SAMPLE_SUITE_YAML = `format: grounds.suite-import/v1
name: sample-qa-suite
cases:
  - key: refund-policy
    kind: working
    title: Explain standard refund eligibility window
    prompt: Summarize when a customer qualifies for a full refund.
    capture: final-message
    bindings:
      - key: accuracy
        grader:
          type: builtin-pi-judge
          name: qa-rubric-judge
          rubric: |
            Grade Pass if the answer accurately states the 14-day window and unused condition.
            Grade Partial if only one condition is covered.
            Grade Fail otherwise.
          scale:
            form: category
            categories: [Pass, Partial, Fail]
          isolation: container
        materials:
          - role: reference-answer
            path: reference.md
            content: |
              Full refunds are available within 14 days of purchase for unused items with proof of receipt.
`;

interface EvaluationsPageProps {
  batches: readonly BatchOverviewItem[];
  assets: AssetsResponse | null;
  experiments: readonly ExperimentPlanView[];
  selectedBatchIds: readonly string[];
  onToggleBatchSelect: (batchId: string) => void;
  onClearBatchSelect: () => void;
  onOpenCompare: (batchIds: readonly string[]) => void;
  onDataChanged: () => Promise<void>;
}

export function EvaluationsPage({
  batches,
  assets,
  experiments,
  selectedBatchIds,
  onToggleBatchSelect,
  onClearBatchSelect,
  onOpenCompare,
  onDataChanged,
}: EvaluationsPageProps) {
  const { t } = useI18n();
  const [subTab, setSubTab] = useState<SubTab>("batches");
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [inspectedBatchId, setInspectedBatchId] = useState<string | null>(null);
  const [inspectedBatch, setInspectedBatch] = useState<BatchInspectResponse | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const suites = assets?.suites ?? [];
  const [selectedSuiteId, setSelectedSuiteId] = useState<string | null>(null);
  const [suiteDetail, setSuiteDetail] = useState<SuiteRevisionResponse | null>(null);
  const [suiteLoading, setSuiteLoading] = useState(false);

  const [showImportModal, setShowImportModal] = useState(false);
  const [importContent, setImportContent] = useState("");
  const [importName, setImportName] = useState("");
  const [importFormat, setImportFormat] = useState<"yaml" | "json" | "">("");
  const [dragOver, setDragOver] = useState(false);

  const [showDefineModal, setShowDefineModal] = useState(false);
  const [expName, setExpName] = useState("");
  const [expSuiteId, setExpSuiteId] = useState("");
  const [expAgentId, setExpAgentId] = useState("");
  const [expRepoPath, setExpRepoPath] = useState(".");

  const [launchPlan, setLaunchPlan] = useState<ExperimentPlanView | null>(null);
  const [repeatCount, setRepeatCount] = useState(1);
  const [taskConcurrency, setTaskConcurrency] = useState(5);

  useEffect(() => {
    if (!selectedSuiteId && suites.length > 0) setSelectedSuiteId(suites[0]!.id);
  }, [suites, selectedSuiteId]);

  useEffect(() => {
    if (subTab !== "suites" || !selectedSuiteId) return;
    const def = suites.find(s => s.id === selectedSuiteId);
    if (!def || def.head.seq < 1) {
      setSuiteDetail(null);
      return;
    }
    let cancelled = false;
    setSuiteLoading(true);
    api
      .showSuiteRevision(def.id, def.head.seq)
      .then(res => {
        if (!cancelled) setSuiteDetail(res);
      })
      .catch(err => {
        if (!cancelled) setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        if (!cancelled) setSuiteLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subTab, selectedSuiteId, suites]);

  const loadBatchDetail = async (batchId: string) => {
    setInspectedBatchId(batchId);
    setInspectLoading(true);
    try {
      const detail = await api.inspectBatch(batchId);
      setInspectedBatch(detail);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setInspectLoading(false);
    }
  };

  const runBatchAction = async (key: string, fn: () => Promise<unknown>, successMsg: string) => {
    setBusyAction(key);
    setBanner(null);
    try {
      await fn();
      setBanner({ kind: "ok", text: successMsg });
      await onDataChanged();
      if (inspectedBatchId) await loadBatchDetail(inspectedBatchId);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFileDrop = async (file: File) => {
    const text = await file.text();
    setImportContent(text);
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".json")) setImportFormat("json");
    else if (lower.endsWith(".yaml") || lower.endsWith(".yml")) setImportFormat("yaml");
  };

  const handleImportSubmit = async () => {
    if (!importContent.trim()) return;
    setBusyAction("import-suite");
    setBanner(null);
    try {
      const res = await api.importSuite({
        content: importContent,
        ...(importFormat ? { formatHint: importFormat } : {}),
        ...(importName.trim() ? { name: importName.trim() } : {}),
      });
      setShowImportModal(false);
      setImportContent("");
      setImportName("");
      setImportFormat("");
      setSubTab("suites");
      setSelectedSuiteId(res.suiteId);
      setBanner({
        kind: "ok",
        text: `Imported suite ${res.suiteId} (v${res.seq}, ${res.caseCount} case${res.caseCount === 1 ? "" : "s"}).`,
      });
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDefineExperiment = async () => {
    const suite = suites.find(s => s.id === expSuiteId);
    const agent = (assets?.agents ?? []).find(a => a.id === expAgentId);
    if (!expName.trim() || !suite || !agent?.head.revisionId) {
      setBanner({ kind: "err", text: "Provide an experiment name, a suite revision, and an agent revision." });
      return;
    }
    setBusyAction("define-exp");
    setBanner(null);
    try {
      const res = await api.defineExperiment({
        name: expName.trim(),
        suiteId: suite.id,
        seq: suite.head.seq,
        agentId: agent.id,
        agentRevisionId: agent.head.revisionId,
        ...(expRepoPath.trim() ? { repositoryPath: expRepoPath.trim() } : {}),
      });
      setShowDefineModal(false);
      setExpName("");
      setBanner({ kind: "ok", text: `Defined experiment plan ${res.experimentId} (${res.caseCount} cases).` });
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleLaunchBatch = async () => {
    if (!launchPlan) return;
    setBusyAction("launch-batch");
    setBanner(null);
    try {
      const res = await api.launchExperiment(launchPlan.id, {
        repeatCount: Math.max(1, repeatCount),
        taskConcurrency: Math.max(1, taskConcurrency),
      });
      setLaunchPlan(null);
      setSubTab("batches");
      setBanner({ kind: "ok", text: `Launched batch ${res.batchId} (${res.memberCount} planned members).` });
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl border g-divider g-subtle p-1">
          {(
            [
              { id: "batches", label: t("eval.tab.batches"), count: batches.length },
              { id: "suites", label: t("eval.tab.suites"), count: suites.length },
              { id: "experiments", label: t("eval.tab.plans"), count: experiments.length },
            ] as const
          ).map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition-all flex items-center gap-2 ${
                subTab === tab.id
                  ? "bg-[var(--bg-surface)] g-text shadow-xs border g-divider font-semibold"
                  : "g-text-muted hover:text-[var(--text-primary)] border border-transparent"
              }`}
            >
              <span>{tab.label}</span>
              <span className="rounded-full g-subtle px-1.5 py-0.2 text-[10px] font-mono g-text-muted">
                {tab.count}
              </span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowImportModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary px-3.5 py-2 text-xs font-semibold shadow-xs"
          >
            <Upload className="h-3.5 w-3.5" />
            {t("eval.importSuite")}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!expSuiteId && suites[0]) setExpSuiteId(suites[0].id);
              if (!expAgentId && assets?.agents[0]) setExpAgentId(assets.agents[0].id);
              setShowDefineModal(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg g-btn-secondary px-3.5 py-2 text-xs font-medium"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("eval.defineExp")}
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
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

      {selectedBatchIds.length > 0 && (
        <div className="rounded-2xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <GitCompareArrows className="h-4 w-4 text-[var(--accent)]" />
            <span className="font-semibold text-[var(--accent-text)]">
              {t("eval.selectedBatches", { count: selectedBatchIds.length })}
            </span>
            <span className="g-text-muted">{t("eval.firstIsBase")}</span>
            {selectedBatchIds.map((id, idx) => {
              const b = batches.find(item => item.batchId === id);
              return (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--bg-surface)] px-2.5 py-0.5 font-mono text-[11px] g-text"
                >
                  {idx === 0 && <span className="text-[var(--accent)] font-bold">BASE</span>}
                  {b?.experimentName ?? shortId(id, 8)}
                </span>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClearBatchSelect} className="rounded-lg g-btn-secondary px-3 py-1.5 text-xs font-medium">
              {t("eval.clear")}
            </button>
            <button
              type="button"
              disabled={selectedBatchIds.length < 2}
              onClick={() => onOpenCompare(selectedBatchIds)}
              className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary disabled:opacity-40 px-3.5 py-1.5 text-xs font-semibold"
            >
              <GitCompareArrows className="h-3.5 w-3.5" />
              {t("eval.compareSelected", { count: selectedBatchIds.length })}
            </button>
          </div>
        </div>
      )}

      {/* TAB 1: BATCHES */}
      {subTab === "batches" && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className={inspectedBatchId ? "xl:col-span-7" : "xl:col-span-12"}>
            {batches.length === 0 ? (
              <div className="rounded-2xl g-card p-12 text-center space-y-3.5">
                <div className="h-11 w-11 rounded-2xl g-subtle border flex items-center justify-center mx-auto">
                  <FlaskConical className="h-5 w-5 g-text-muted" />
                </div>
                <div className="text-sm font-semibold g-text">{t("eval.emptyBatchesTitle")}</div>
                <p className="text-xs g-text-secondary max-w-md mx-auto leading-relaxed">{t("eval.emptyBatchesDesc")}</p>
                <div className="pt-1 flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowImportModal(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary px-3.5 py-2 text-xs font-semibold"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {t("eval.importFirst")}
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl g-card overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b g-divider g-subtle text-[11px] font-semibold uppercase tracking-wider g-text-muted">
                        <th className="py-3 pl-4 pr-2 w-10">{t("eval.col.pick")}</th>
                        <th className="py-3 px-3">{t("eval.col.expBatch")}</th>
                        <th className="py-3 px-3">{t("eval.col.suite")}</th>
                        <th className="py-3 px-3">{t("eval.col.agent")}</th>
                        <th className="py-3 px-3">{t("eval.col.progress")}</th>
                        <th className="py-3 px-3">{t("eval.col.created")}</th>
                        <th className="py-3 pl-3 pr-4 text-right">{t("eval.col.actions")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y g-divider text-xs">
                      {batches.map(batch => {
                        const selectedIdx = selectedBatchIds.indexOf(batch.batchId);
                        const isSelected = selectedIdx >= 0;
                        const isInspected = inspectedBatchId === batch.batchId;
                        const total = Math.max(1, batch.planned);
                        const pctDelivered = (batch.delivered / total) * 100;
                        const pctActive = (batch.active / total) * 100;
                        const pctFailed = (batch.failed / total) * 100;
                        return (
                          <tr key={batch.batchId} className={`transition-colors ${isInspected ? "bg-[var(--accent-soft)]" : "g-hover"}`}>
                            <td className="py-3.5 pl-4 pr-2">
                              <button
                                type="button"
                                onClick={() => onToggleBatchSelect(batch.batchId)}
                                className="g-text-muted hover:text-[var(--accent)]"
                              >
                                {isSelected ? (
                                  <CheckSquare className="h-4 w-4 text-[var(--accent)]" />
                                ) : (
                                  <Square className="h-4 w-4" />
                                )}
                              </button>
                            </td>
                            <td className="py-3.5 px-3">
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => loadBatchDetail(batch.batchId)}
                                  className="font-semibold g-text hover:text-[var(--accent)] text-left"
                                >
                                  {batch.experimentName}
                                </button>
                                {selectedIdx === 0 && (
                                  <span className="rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2 py-0.2 text-[10px] font-mono font-semibold text-[var(--accent-text)]">
                                    BASE
                                  </span>
                                )}
                                {batch.cancelledBatch && <StatusBadge status="cancelled" />}
                              </div>
                              <div className="text-[11px] font-mono g-text-muted mt-0.5">
                                {batch.batchId} · repeat×{batch.repeatCount}
                              </div>
                            </td>
                            <td className="py-3.5 px-3">
                              <div className="g-text font-medium">{batch.suiteName}</div>
                              <div className="text-[11px] font-mono g-text-muted">v{batch.suiteSeq}</div>
                            </td>
                            <td className="py-3.5 px-3">
                              <div className="g-text">{batch.agentName}</div>
                              <div className="text-[11px] font-mono g-text-muted">{shortId(batch.agentRevisionId, 8)}</div>
                            </td>
                            <td className="py-3.5 px-3 min-w-[160px]">
                              <div className="flex items-center justify-between text-[11px] font-mono mb-1.5">
                                <span className="text-emerald-700 dark:text-emerald-300 font-medium">
                                  {t("eval.delivered", { delivered: batch.delivered, planned: batch.planned })}
                                </span>
                                {batch.failed > 0 && <span className="text-rose-600 dark:text-rose-400">{batch.failed} err</span>}
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-[var(--chart-track)] overflow-hidden flex">
                                <div className="bg-emerald-500 h-full" style={{ width: `${pctDelivered}%` }} />
                                <div className="bg-indigo-500 h-full" style={{ width: `${pctActive}%` }} />
                                <div className="bg-rose-500 h-full" style={{ width: `${pctFailed}%` }} />
                              </div>
                            </td>
                            <td className="py-3.5 px-3 text-[11px] font-mono g-text-muted whitespace-nowrap">
                              {formatTimestamp(batch.createdAt)}
                            </td>
                            <td className="py-3.5 pl-3 pr-4 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => loadBatchDetail(batch.batchId)}
                                  className="rounded-lg g-btn-secondary px-2.5 py-1 text-[11px] font-medium"
                                >
                                  {t("eval.inspect")}
                                </button>
                                {!batch.cancelledBatch && batch.delivered + batch.failed + batch.cancelled < batch.planned && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={busyAction === `resume:${batch.batchId}`}
                                      onClick={() =>
                                        runBatchAction(`resume:${batch.batchId}`, () => api.resumeBatch(batch.batchId), `Resumed batch ${batch.batchId}.`)
                                      }
                                      title="Resume batch"
                                      className="rounded-lg border border-emerald-500/35 bg-emerald-500/12 p-1.5 text-emerald-700 dark:text-emerald-300"
                                    >
                                      <RotateCcw className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busyAction === `cancel:${batch.batchId}`}
                                      onClick={() =>
                                        runBatchAction(`cancel:${batch.batchId}`, () => api.cancelBatch(batch.batchId), `Cancelled batch ${batch.batchId}.`)
                                      }
                                      title="Cancel batch"
                                      className="rounded-lg border border-rose-500/35 bg-rose-500/12 p-1.5 text-rose-700 dark:text-rose-300"
                                    >
                                      <StopCircle className="h-3.5 w-3.5" />
                                    </button>
                                  </>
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
          </div>

          {inspectedBatchId && (
            <div className="xl:col-span-5 rounded-2xl g-card p-5 space-y-4 self-start">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-semibold g-text">{t("eval.memberDetails")}</div>
                  <div className="text-xs font-mono g-text-muted truncate mt-0.5">{inspectedBatchId}</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInspectedBatchId(null);
                    setInspectedBatch(null);
                  }}
                  className="rounded-lg p-1 g-text-muted g-hover"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {inspectLoading || !inspectedBatch ? (
                <div className="py-8 text-center text-xs g-text-muted">{t("eval.loadingBatch")}</div>
              ) : (
                <>
                  <div className="grid grid-cols-4 gap-2 text-center">
                    {[
                      { label: t("eval.stat.planned"), val: inspectedBatch.counts.planned, cls: "g-text" },
                      { label: t("eval.stat.delivered"), val: inspectedBatch.counts.delivered, cls: "text-emerald-600 dark:text-emerald-400" },
                      { label: t("eval.stat.graded"), val: inspectedBatch.counts.fullyGraded, cls: "text-[var(--accent)]" },
                      { label: t("eval.stat.errors"), val: inspectedBatch.counts.failed + inspectedBatch.counts.executionErrors, cls: "text-rose-600 dark:text-rose-400" },
                    ].map(stat => (
                      <div key={stat.label} className="rounded-xl g-subtle border p-2.5">
                        <div className={`text-base font-semibold tabular-nums ${stat.cls}`}>{stat.val}</div>
                        <div className="text-[10px] g-text-muted">{stat.label}</div>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2.5 max-h-[520px] overflow-y-auto pr-1">
                    {inspectedBatch.members.map(member => (
                      <div key={member.key} className="rounded-xl g-subtle border p-3.5 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-mono text-xs font-semibold g-text">
                            {member.caseKey}
                            <span className="g-text-muted font-normal ml-1.5">#{member.repeatIndex}</span>
                          </div>
                          <StatusBadge status={member.status} />
                        </div>

                        <div className="space-y-1.5">
                          {member.requirements.map(req => (
                            <div
                              key={req.key}
                              className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] border g-divider px-3 py-2 text-[11px]"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-mono g-text-secondary truncate">{req.key}</span>
                                <GradeBadge grade={req.grade} />
                                {req.notStarted && <span className="text-[10px] g-text-faint font-mono">({req.notStarted})</span>}
                              </div>
                              {member.status === "delivered" && (
                                <button
                                  type="button"
                                  disabled={busyAction === `regrade:${member.key}:${req.key}`}
                                  onClick={() =>
                                    runBatchAction(
                                      `regrade:${member.key}:${req.key}`,
                                      () => api.regradeMember(inspectedBatch.batch.id, member.key, req.key),
                                      `Triggered regrade for ${member.key} / ${req.key}.`,
                                    )
                                  }
                                  className="shrink-0 rounded-md g-btn-secondary px-2 py-0.5 text-[10px] font-medium"
                                >
                                  {t("eval.regrade")}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: SUITES */}
      {subTab === "suites" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-4 space-y-2.5">
            {suites.length === 0 ? (
              <div className="rounded-2xl g-card p-8 text-center space-y-3">
                <FileCode2 className="h-7 w-7 g-text-faint mx-auto" />
                <div className="text-xs g-text-muted">{t("eval.noSuites")}</div>
                <button
                  type="button"
                  onClick={() => setShowImportModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary px-3.5 py-2 text-xs font-semibold"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {t("eval.importSuite")}
                </button>
              </div>
            ) : (
              suites.map(suite => {
                const active = selectedSuiteId === suite.id;
                const caseCount = (suite.latestContent as { caseCount?: number } | undefined)?.caseCount;
                return (
                  <button
                    key={suite.id}
                    type="button"
                    onClick={() => setSelectedSuiteId(suite.id)}
                    className={`w-full text-left rounded-2xl border p-4 transition-all flex items-center justify-between gap-2 ${
                      active
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                        : "g-card g-hover"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold g-text truncate">{suite.name}</div>
                      <div className="text-xs font-mono g-text-muted mt-0.5">
                        v{suite.head.seq} · {caseCount ?? "?"} case{caseCount === 1 ? "" : "s"} · {shortId(suite.id, 8)}
                      </div>
                    </div>
                    <ChevronRight className={`h-4 w-4 shrink-0 ${active ? "text-[var(--accent)]" : "g-text-faint"}`} />
                  </button>
                );
              })
            )}
          </div>

          <div className="lg:col-span-8">
            {suiteLoading ? (
              <div className="rounded-2xl g-card p-10 text-center text-xs g-text-muted">{t("eval.loadingSuite")}</div>
            ) : suiteDetail ? (
              <div className="rounded-2xl g-card p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b g-divider pb-3.5">
                  <div>
                    <h3 className="text-base font-semibold g-text">{suiteDetail.name}</h3>
                    <div className="text-xs font-mono g-text-muted mt-0.5">
                      {suiteDetail.suite.definitionId} · rev v{suiteDetail.suite.seq} ({shortId(suiteDetail.suite.revisionId, 10)})
                    </div>
                  </div>
                  <span className="rounded-full g-subtle border px-3 py-1 text-xs font-mono g-text-secondary">
                    {t("eval.frozenCases", { count: suiteDetail.cases.length })}
                  </span>
                </div>

                <div className="space-y-3">
                  {suiteDetail.cases.map(c => (
                    <div key={c.key} className="rounded-xl g-subtle border p-4 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-semibold text-[var(--accent-text)]">{c.key}</span>
                          <span className="rounded-full bg-[var(--bg-surface)] border g-divider px-2 py-0.5 text-[10px] font-mono g-text-secondary">
                            {c.origin?.type ?? "historical"}
                          </span>
                        </div>
                        <span className="text-[11px] font-mono g-text-muted">
                          task {shortId(c.taskRevision.definitionId, 8)} v{c.taskRevision.seq}
                        </span>
                      </div>

                      <div className="space-y-1.5">
                        {c.bindings.map(b => (
                          <div
                            key={b.key}
                            className="rounded-lg bg-[var(--bg-surface)] border g-divider px-3 py-2 text-[11px] flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono font-semibold g-text">{b.key}</span>
                              <span className="g-text-faint">grader</span>
                              <span className="font-mono text-sky-700 dark:text-sky-300">
                                {shortId(b.graderRevision.definitionId, 8)} v{b.graderRevision.seq}
                              </span>
                              {b.includeTrace && b.includeTrace !== "none" && (
                                <span className="rounded-full bg-violet-500/12 border border-violet-500/30 px-2 py-0.2 text-[10px] font-mono text-violet-700 dark:text-violet-300">
                                  trace:{b.includeTrace}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {b.materials.map(m => (
                                <span
                                  key={`${m.role}:${m.path}`}
                                  className="rounded-md g-subtle border px-2 py-0.5 text-[10px] font-mono g-text-secondary"
                                >
                                  {m.role}: {m.path}
                                </span>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rounded-2xl g-card p-10 text-center text-xs g-text-muted">{t("eval.selectSuite")}</div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: EXPERIMENT PLANS */}
      {subTab === "experiments" && (
        <div>
          {experiments.length === 0 ? (
            <div className="rounded-2xl g-card p-12 text-center space-y-2.5">
              <div className="text-sm font-semibold g-text">{t("eval.noPlansTitle")}</div>
              <p className="text-xs g-text-muted max-w-md mx-auto">{t("eval.noPlansDesc")}</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {experiments.map(plan => (
                <div key={plan.id} className="rounded-2xl g-card p-5 flex flex-col justify-between gap-4">
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-sm font-semibold g-text">{plan.name}</h3>
                      <span className="rounded-full g-subtle border px-2 py-0.5 text-[10px] font-mono g-text-secondary">
                        {plan.cases.length} cases
                      </span>
                    </div>
                    <div className="text-xs font-mono g-text-muted space-y-1">
                      <div>Plan: {shortId(plan.id, 12)}</div>
                      <div>Suite: {shortId(plan.suite.definitionId, 10)} (v{plan.suite.seq})</div>
                      <div>Agent: {shortId(plan.agent.definitionId, 10)} (v{plan.agent.seq})</div>
                      <div className="g-text-faint">Created {formatTimestamp(plan.createdAt)}</div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setLaunchPlan(plan);
                      setRepeatCount(1);
                      setTaskConcurrency(5);
                    }}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-white transition-colors"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    {t("eval.launchNewBatch")}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* MODAL: IMPORT SUITE */}
      {showImportModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-2xl g-modal overflow-hidden">
            <div className="px-6 py-4 border-b g-divider flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold g-text">{t("eval.importModalTitle")}</h2>
                <p className="text-xs g-text-muted mt-0.5">{t("eval.importModalDesc")}</p>
              </div>
              <button type="button" onClick={() => setShowImportModal(false)} className="rounded-lg p-1 g-text-muted g-hover">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              <div
                onDragOver={e => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => {
                  e.preventDefault();
                  setDragOver(false);
                  const file = e.dataTransfer.files[0];
                  if (file) void handleFileDrop(file);
                }}
                className={`rounded-xl border-2 border-dashed p-5 text-center transition-colors ${
                  dragOver
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                    : "g-divider g-subtle"
                }`}
              >
                <div className="flex flex-wrap items-center justify-center gap-3 text-xs g-text-secondary">
                  <Upload className="h-4 w-4 text-[var(--accent)]" />
                  <span>{t("eval.dropHint")}</span>
                  <label className="cursor-pointer rounded-lg g-btn-secondary px-3 py-1 text-xs font-medium">
                    {t("eval.chooseFile")}
                    <input
                      type="file"
                      accept=".yaml,.yml,.json"
                      className="hidden"
                      onChange={e => {
                        const file = e.target.files?.[0];
                        if (file) void handleFileDrop(file);
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setImportContent(SAMPLE_SUITE_YAML);
                      setImportFormat("yaml");
                    }}
                    className="text-[var(--accent)] hover:underline font-medium"
                  >
                    {t("eval.loadSample")}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.suiteNameOverride")}</label>
                  <input
                    type="text"
                    value={importName}
                    onChange={e => setImportName(e.target.value)}
                    placeholder={t("eval.suiteNamePlaceholder")}
                    className="w-full rounded-xl g-input px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.formatHint")}</label>
                  <select
                    value={importFormat}
                    onChange={e => setImportFormat(e.target.value as "yaml" | "json" | "")}
                    className="w-full rounded-xl g-input px-3 py-2 text-xs"
                  >
                    <option value="">{t("eval.autoDetect")}</option>
                    <option value="yaml">YAML</option>
                    <option value="json">JSON</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.suiteContent")}</label>
                <textarea
                  rows={12}
                  value={importContent}
                  onChange={e => setImportContent(e.target.value)}
                  placeholder={t("eval.suiteContentPlaceholder")}
                  className="w-full rounded-xl g-input p-3.5 font-mono text-xs"
                />
              </div>
            </div>

            <div className="px-6 py-4 border-t g-divider flex items-center justify-end gap-2">
              <button type="button" onClick={() => setShowImportModal(false)} className="rounded-lg g-btn-secondary px-4 py-2 text-xs font-medium">
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={!importContent.trim() || busyAction === "import-suite"}
                onClick={handleImportSubmit}
                className="rounded-lg g-btn-primary disabled:opacity-50 px-4 py-2 text-xs font-semibold"
              >
                {busyAction === "import-suite" ? t("eval.importing") : t("eval.importFreeze")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: DEFINE EXPERIMENT */}
      {showDefineModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl g-modal overflow-hidden">
            <div className="px-6 py-4 border-b g-divider flex items-center justify-between">
              <h2 className="text-sm font-semibold g-text">{t("eval.defineModalTitle")}</h2>
              <button type="button" onClick={() => setShowDefineModal(false)} className="rounded-lg p-1 g-text-muted g-hover">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs">
              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.expName")}</label>
                <input
                  type="text"
                  value={expName}
                  onChange={e => setExpName(e.target.value)}
                  placeholder="e.g. gpt-5-codex-baseline"
                  className="w-full rounded-xl g-input px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.evalSuite")}</label>
                <select
                  value={expSuiteId}
                  onChange={e => setExpSuiteId(e.target.value)}
                  className="w-full rounded-xl g-input px-3 py-2"
                >
                  <option value="">{t("eval.selectSuiteOpt")}</option>
                  {suites.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.name} (v{s.head.seq})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.agentRev")}</label>
                <select
                  value={expAgentId}
                  onChange={e => setExpAgentId(e.target.value)}
                  className="w-full rounded-xl g-input px-3 py-2"
                >
                  <option value="">{t("eval.selectAgentOpt")}</option>
                  {(assets?.agents ?? []).map(a => (
                    <option key={a.id} value={a.id}>
                      {a.name} (v{a.head.seq})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.repoPath")}</label>
                <input
                  type="text"
                  value={expRepoPath}
                  onChange={e => setExpRepoPath(e.target.value)}
                  className="w-full rounded-xl g-input px-3 py-2 font-mono"
                />
              </div>
            </div>
            <div className="px-6 py-4 border-t g-divider flex items-center justify-end gap-2">
              <button type="button" onClick={() => setShowDefineModal(false)} className="rounded-lg g-btn-secondary px-4 py-2 text-xs font-medium">
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={busyAction === "define-exp"}
                onClick={handleDefineExperiment}
                className="rounded-lg g-btn-primary disabled:opacity-50 px-4 py-2 text-xs font-semibold"
              >
                {busyAction === "define-exp" ? t("eval.defining") : t("eval.createPlan")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: LAUNCH BATCH */}
      {launchPlan && (
        <div className="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl g-modal overflow-hidden">
            <div className="px-6 py-4 border-b g-divider flex items-center justify-between">
              <h2 className="text-sm font-semibold g-text">{t("eval.launchModalTitle", { name: launchPlan.name })}</h2>
              <button type="button" onClick={() => setLaunchPlan(null)} className="rounded-lg p-1 g-text-muted g-hover">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.repeatCount")}</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={repeatCount}
                    onChange={e => setRepeatCount(Number(e.target.value) || 1)}
                    className="w-full rounded-xl g-input px-3 py-2 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("eval.concurrency")}</label>
                  <input
                    type="number"
                    min={1}
                    max={32}
                    value={taskConcurrency}
                    onChange={e => setTaskConcurrency(Number(e.target.value) || 1)}
                    className="w-full rounded-xl g-input px-3 py-2 font-mono"
                  />
                </div>
              </div>
              <div className="rounded-xl g-subtle border p-3.5 text-xs g-text-secondary">
                {t("eval.plannedMembers", {
                  total: launchPlan.cases.length * Math.max(1, repeatCount),
                  cases: launchPlan.cases.length,
                  repeat: Math.max(1, repeatCount),
                })}
              </div>
            </div>
            <div className="px-6 py-4 border-t g-divider flex items-center justify-end gap-2">
              <button type="button" onClick={() => setLaunchPlan(null)} className="rounded-lg g-btn-secondary px-4 py-2 text-xs font-medium">
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={busyAction === "launch-batch"}
                onClick={handleLaunchBatch}
                className="rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white"
              >
                {busyAction === "launch-batch" ? t("eval.launching") : t("eval.launchBatch")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
