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
  const [subTab, setSubTab] = useState<SubTab>("batches");
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Batch inspection drawer
  const [inspectedBatchId, setInspectedBatchId] = useState<string | null>(null);
  const [inspectedBatch, setInspectedBatch] = useState<BatchInspectResponse | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Suite revision inspector
  const suites = assets?.suites ?? [];
  const [selectedSuiteId, setSelectedSuiteId] = useState<string | null>(null);
  const [suiteDetail, setSuiteDetail] = useState<SuiteRevisionResponse | null>(null);
  const [suiteLoading, setSuiteLoading] = useState(false);

  // Modals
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
    if (!selectedSuiteId && suites.length > 0) {
      setSelectedSuiteId(suites[0]!.id);
    }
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
      if (inspectedBatchId) {
        await loadBatchDetail(inspectedBatchId);
      }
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
      {/* Top Action Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900/70 p-1">
          {(
            [
              { id: "batches", label: "Experiment Batches", count: batches.length },
              { id: "suites", label: "Evaluation Suites", count: suites.length },
              { id: "experiments", label: "Experiment Plans", count: experiments.length },
            ] as const
          ).map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors flex items-center gap-2 ${
                subTab === tab.id
                  ? "bg-indigo-500/20 text-indigo-200 border border-indigo-500/35"
                  : "text-slate-400 hover:text-slate-200 border border-transparent"
              }`}
            >
              <span>{tab.label}</span>
              <span className="rounded-full bg-slate-800 px-1.5 py-0.2 text-[10px] font-mono text-slate-300">
                {tab.count}
              </span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowImportModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 px-3 py-1.5 text-xs font-semibold text-indigo-200 transition-colors"
          >
            <Upload className="h-3.5 w-3.5" />
            Import Suite (YAML/JSON)
          </button>
          <button
            type="button"
            onClick={() => {
              if (!expSuiteId && suites[0]) setExpSuiteId(suites[0].id);
              if (!expAgentId && assets?.agents[0]) setExpAgentId(assets.agents[0].id);
              setShowDefineModal(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors"
          >
            <Plus className="h-3.5 w-3.5" />
            Define Experiment
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {banner && (
        <div
          className={`flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-xs ${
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

      {/* Multi-Select Compare Floating Bar */}
      {selectedBatchIds.length > 0 && (
        <div className="rounded-xl border border-indigo-500/40 bg-indigo-950/40 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <GitCompareArrows className="h-4 w-4 text-indigo-400" />
            <span className="font-semibold text-indigo-100">
              {selectedBatchIds.length} batch{selectedBatchIds.length === 1 ? "" : "es"} selected
            </span>
            <span className="text-slate-400">
              (first selected is <strong className="text-slate-200">Baseline</strong>):
            </span>
            {selectedBatchIds.map((id, idx) => {
              const b = batches.find(item => item.batchId === id);
              return (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-400/30 bg-slate-900/90 px-2 py-0.5 font-mono text-[11px] text-slate-200"
                >
                  {idx === 0 && <span className="text-indigo-300 font-bold">BASE</span>}
                  {b?.experimentName ?? shortId(id, 8)}
                </span>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClearBatchSelect}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              Clear
            </button>
            <button
              type="button"
              disabled={selectedBatchIds.length < 2}
              onClick={() => onOpenCompare(selectedBatchIds)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:bg-slate-800 disabled:text-slate-500 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors"
            >
              <GitCompareArrows className="h-3.5 w-3.5" />
              Compare Selected ({selectedBatchIds.length})
            </button>
          </div>
        </div>
      )}

      {/* ==================== TAB 1: BATCHES ==================== */}
      {subTab === "batches" && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className={inspectedBatchId ? "xl:col-span-7" : "xl:col-span-12"}>
            {batches.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/30 p-10 text-center space-y-3">
                <FlaskConical className="h-8 w-8 text-slate-600 mx-auto" />
                <div className="text-sm font-medium text-slate-300">No experiment batches yet</div>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Import a YAML/JSON evaluation suite, define an experiment plan binding it to an agent revision, and launch a batch to compare results.
                </p>
              </div>
            ) : (
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/40 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400 bg-slate-900/80">
                        <th className="py-2.5 pl-4 pr-2 w-10">Pick</th>
                        <th className="py-2.5 px-3">Experiment / Batch</th>
                        <th className="py-2.5 px-3">Suite</th>
                        <th className="py-2.5 px-3">Agent</th>
                        <th className="py-2.5 px-3">Progress</th>
                        <th className="py-2.5 px-3">Created</th>
                        <th className="py-2.5 pl-3 pr-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70 text-xs">
                      {batches.map(batch => {
                        const selectedIdx = selectedBatchIds.indexOf(batch.batchId);
                        const isSelected = selectedIdx >= 0;
                        const isInspected = inspectedBatchId === batch.batchId;
                        const total = Math.max(1, batch.planned);
                        const pctDelivered = (batch.delivered / total) * 100;
                        const pctActive = (batch.active / total) * 100;
                        const pctFailed = (batch.failed / total) * 100;
                        return (
                          <tr
                            key={batch.batchId}
                            className={`transition-colors ${
                              isInspected ? "bg-indigo-500/10" : "hover:bg-slate-900/80"
                            }`}
                          >
                            <td className="py-3 pl-4 pr-2">
                              <button
                                type="button"
                                onClick={() => onToggleBatchSelect(batch.batchId)}
                                title="Select batch for multi-batch comparison"
                                className="text-slate-400 hover:text-indigo-300"
                              >
                                {isSelected ? (
                                  <CheckSquare className="h-4 w-4 text-indigo-400" />
                                ) : (
                                  <Square className="h-4 w-4" />
                                )}
                              </button>
                            </td>
                            <td className="py-3 px-3">
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => loadBatchDetail(batch.batchId)}
                                  className="font-semibold text-slate-100 hover:text-indigo-300 text-left"
                                >
                                  {batch.experimentName}
                                </button>
                                {selectedIdx === 0 && (
                                  <span className="rounded bg-indigo-500/20 border border-indigo-400/35 px-1.5 py-0.2 text-[10px] font-mono text-indigo-200">
                                    BASE
                                  </span>
                                )}
                                {batch.cancelledBatch && <StatusBadge status="cancelled" />}
                              </div>
                              <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                                {batch.batchId} · repeat×{batch.repeatCount}
                              </div>
                            </td>
                            <td className="py-3 px-3">
                              <div className="text-slate-200 font-medium">{batch.suiteName}</div>
                              <div className="text-[11px] font-mono text-slate-500">v{batch.suiteSeq}</div>
                            </td>
                            <td className="py-3 px-3">
                              <div className="text-slate-200">{batch.agentName}</div>
                              <div className="text-[11px] font-mono text-slate-500">{shortId(batch.agentRevisionId, 8)}</div>
                            </td>
                            <td className="py-3 px-3 min-w-[160px]">
                              <div className="flex items-center justify-between text-[11px] font-mono mb-1">
                                <span className="text-emerald-300">{batch.delivered}/{batch.planned} delivered</span>
                                {batch.failed > 0 && <span className="text-rose-400">{batch.failed} err</span>}
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden flex">
                                <div className="bg-emerald-500 h-full" style={{ width: `${pctDelivered}%` }} />
                                <div className="bg-indigo-400 h-full" style={{ width: `${pctActive}%` }} />
                                <div className="bg-rose-500 h-full" style={{ width: `${pctFailed}%` }} />
                              </div>
                            </td>
                            <td className="py-3 px-3 text-[11px] font-mono text-slate-400 whitespace-nowrap">
                              {formatTimestamp(batch.createdAt)}
                            </td>
                            <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => loadBatchDetail(batch.batchId)}
                                  className="rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2 py-1 text-[11px] text-slate-200"
                                >
                                  Inspect
                                </button>
                                {!batch.cancelledBatch && batch.delivered + batch.failed + batch.cancelled < batch.planned && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={busyAction === `resume:${batch.batchId}`}
                                      onClick={() =>
                                        runBatchAction(
                                          `resume:${batch.batchId}`,
                                          () => api.resumeBatch(batch.batchId),
                                          `Resumed batch ${batch.batchId}.`,
                                        )
                                      }
                                      title="Resume batch"
                                      className="rounded border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 p-1 text-emerald-300"
                                    >
                                      <RotateCcw className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busyAction === `cancel:${batch.batchId}`}
                                      onClick={() =>
                                        runBatchAction(
                                          `cancel:${batch.batchId}`,
                                          () => api.cancelBatch(batch.batchId),
                                          `Cancelled batch ${batch.batchId}.`,
                                        )
                                      }
                                      title="Cancel batch"
                                      className="rounded border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 p-1 text-rose-300"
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

          {/* Right Batch Detail Inspector */}
          {inspectedBatchId && (
            <div className="xl:col-span-5 rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-4 self-start">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-100">Batch Member Details</div>
                  <div className="text-[11px] font-mono text-slate-400 truncate mt-0.5">{inspectedBatchId}</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInspectedBatchId(null);
                    setInspectedBatch(null);
                  }}
                  className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {inspectLoading || !inspectedBatch ? (
                <div className="py-8 text-center text-xs text-slate-500">Loading batch inspection…</div>
              ) : (
                <>
                  <div className="grid grid-cols-4 gap-2 text-center">
                    {[
                      { label: "Planned", val: inspectedBatch.counts.planned, cls: "text-slate-200" },
                      { label: "Delivered", val: inspectedBatch.counts.delivered, cls: "text-emerald-300" },
                      { label: "Graded", val: inspectedBatch.counts.fullyGraded, cls: "text-indigo-300" },
                      { label: "Errors", val: inspectedBatch.counts.failed + inspectedBatch.counts.executionErrors, cls: "text-rose-300" },
                    ].map(stat => (
                      <div key={stat.label} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2">
                        <div className={`text-sm font-mono font-bold ${stat.cls}`}>{stat.val}</div>
                        <div className="text-[10px] text-slate-500">{stat.label}</div>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2 max-h-[520px] overflow-y-auto pr-1">
                    {inspectedBatch.members.map(member => (
                      <div key={member.key} className="rounded-lg border border-slate-800/90 bg-slate-950/60 p-3 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-mono text-xs font-semibold text-slate-200">
                            {member.caseKey}
                            <span className="text-slate-500 font-normal ml-1.5">#{member.repeatIndex}</span>
                          </div>
                          <StatusBadge status={member.status} />
                        </div>

                        <div className="space-y-1.5">
                          {member.requirements.map(req => (
                            <div
                              key={req.key}
                              className="flex items-center justify-between gap-2 rounded bg-slate-900/70 px-2.5 py-1.5 text-[11px]"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-mono text-slate-300 truncate">{req.key}</span>
                                <GradeBadge grade={req.grade} />
                                {req.notStarted && (
                                  <span className="text-[10px] text-slate-500 font-mono">({req.notStarted})</span>
                                )}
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
                                  className="shrink-0 rounded border border-slate-700 hover:border-indigo-500/40 bg-slate-900 hover:bg-indigo-500/15 px-2 py-0.5 text-[10px] text-slate-300 hover:text-indigo-200"
                                >
                                  Regrade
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

      {/* ==================== TAB 2: SUITES ==================== */}
      {subTab === "suites" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-4 space-y-2">
            {suites.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/30 p-8 text-center space-y-3">
                <FileCode2 className="h-7 w-7 text-slate-600 mx-auto" />
                <div className="text-xs text-slate-400">No evaluation suites imported yet.</div>
                <button
                  type="button"
                  onClick={() => setShowImportModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500/20 border border-indigo-500/40 px-3 py-1.5 text-xs font-medium text-indigo-200"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Import YAML / JSON Suite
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
                    className={`w-full text-left rounded-xl border p-3.5 transition-colors flex items-center justify-between gap-2 ${
                      active
                        ? "border-indigo-500/45 bg-indigo-500/10"
                        : "border-slate-800 bg-slate-900/40 hover:bg-slate-900/80"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-100 truncate">{suite.name}</div>
                      <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                        v{suite.head.seq} · {caseCount ?? "?"} case{caseCount === 1 ? "" : "s"} · {shortId(suite.id, 8)}
                      </div>
                    </div>
                    <ChevronRight className={`h-4 w-4 shrink-0 ${active ? "text-indigo-400" : "text-slate-600"}`} />
                  </button>
                );
              })
            )}
          </div>

          <div className="lg:col-span-8">
            {suiteLoading ? (
              <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-8 text-center text-xs text-slate-400">
                Loading frozen suite snapshot…
              </div>
            ) : suiteDetail ? (
              <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-100">{suiteDetail.name}</h3>
                    <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                      {suiteDetail.suite.definitionId} · rev v{suiteDetail.suite.seq} ({shortId(suiteDetail.suite.revisionId, 10)})
                    </div>
                  </div>
                  <span className="rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] font-mono text-slate-300">
                    {suiteDetail.cases.length} frozen case{suiteDetail.cases.length === 1 ? "" : "s"}
                  </span>
                </div>

                <div className="space-y-3">
                  {suiteDetail.cases.map(c => (
                    <div key={c.key} className="rounded-lg border border-slate-800/90 bg-slate-950/60 p-3.5 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-semibold text-indigo-200">{c.key}</span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono text-slate-300">
                            {c.origin?.type ?? "historical"}
                          </span>
                        </div>
                        <span className="text-[11px] font-mono text-slate-500">
                          task {shortId(c.taskRevision.definitionId, 8)} v{c.taskRevision.seq}
                        </span>
                      </div>

                      <div className="space-y-1.5">
                        {c.bindings.map(b => (
                          <div
                            key={b.key}
                            className="rounded border border-slate-800 bg-slate-900/70 px-3 py-2 text-[11px] flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono font-semibold text-slate-200">{b.key}</span>
                              <span className="text-slate-500">grader</span>
                              <span className="font-mono text-cyan-300">
                                {shortId(b.graderRevision.definitionId, 8)} v{b.graderRevision.seq}
                              </span>
                              {b.includeTrace && b.includeTrace !== "none" && (
                                <span className="rounded bg-violet-500/15 border border-violet-500/30 px-1.5 py-0.2 text-[10px] font-mono text-violet-300">
                                  trace:{b.includeTrace}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {b.materials.map(m => (
                                <span
                                  key={`${m.role}:${m.path}`}
                                  className="rounded bg-slate-800/90 border border-slate-700 px-1.5 py-0.5 text-[10px] font-mono text-slate-300"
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
              <div className="rounded-xl border border-slate-800 bg-slate-900/30 p-8 text-center text-xs text-slate-500">
                Select a suite to inspect its frozen cases, graders, and grader-private materials.
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== TAB 3: EXPERIMENT PLANS ==================== */}
      {subTab === "experiments" && (
        <div className="space-y-3">
          {experiments.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/30 p-10 text-center space-y-3">
              <div className="text-sm font-medium text-slate-300">No experiment plans defined</div>
              <p className="text-xs text-slate-500">
                Bind an immutable suite revision and an agent revision into an Experiment Plan, then launch one or more batches.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {experiments.map(plan => (
                <div
                  key={plan.id}
                  className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 flex flex-col justify-between gap-4"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-sm font-semibold text-slate-100">{plan.name}</h3>
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono text-slate-300">
                        {plan.cases.length} cases
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 space-y-1">
                      <div>Plan: {shortId(plan.id, 12)}</div>
                      <div>Suite: {shortId(plan.suite.definitionId, 10)} (v{plan.suite.seq})</div>
                      <div>Agent: {shortId(plan.agent.definitionId, 10)} (v{plan.agent.seq})</div>
                      <div className="text-slate-500">Created {formatTimestamp(plan.createdAt)}</div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setLaunchPlan(plan);
                      setRepeatCount(1);
                      setTaskConcurrency(5);
                    }}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 px-3 py-2 text-xs font-semibold text-emerald-200 transition-colors"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Launch New Batch
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ==================== MODAL: IMPORT SUITE ==================== */}
      {showImportModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">Import Evaluation Suite (YAML / JSON)</h2>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Uses the exact same <code className="text-indigo-300">grounds.suite-import/v1</code> parser as the CLI.
                </p>
              </div>
              <button type="button" onClick={() => setShowImportModal(false)} className="text-slate-400 hover:text-slate-200">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {/* Drag & Drop File Target */}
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
                className={`rounded-xl border-2 border-dashed p-4 text-center transition-colors ${
                  dragOver
                    ? "border-indigo-400 bg-indigo-500/10"
                    : "border-slate-700 bg-slate-950/50 hover:border-slate-600"
                }`}
              >
                <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-slate-300">
                  <Upload className="h-4 w-4 text-indigo-400" />
                  <span>Drop a .yaml / .yml / .json file here, or</span>
                  <label className="cursor-pointer rounded-md border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-xs font-medium text-slate-100">
                    Choose File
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
                    className="text-indigo-300 hover:text-indigo-200 underline underline-offset-2"
                  >
                    Load Sample YAML
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-medium text-slate-400 mb-1">
                    Suite Name Override (optional)
                  </label>
                  <input
                    type="text"
                    value={importName}
                    onChange={e => setImportName(e.target.value)}
                    placeholder="Leave blank to use name inside file"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-400 mb-1">Format Hint</label>
                  <select
                    value={importFormat}
                    onChange={e => setImportFormat(e.target.value as "yaml" | "json" | "")}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="">Auto-detect</option>
                    <option value="yaml">YAML</option>
                    <option value="json">JSON</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Suite Definition Content</label>
                <textarea
                  rows={12}
                  value={importContent}
                  onChange={e => setImportContent(e.target.value)}
                  placeholder="Paste grounds.suite-import/v1 YAML or JSON here…"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-800 flex items-center justify-end gap-2 bg-slate-900/80">
              <button
                type="button"
                onClick={() => setShowImportModal(false)}
                className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!importContent.trim() || busyAction === "import-suite"}
                onClick={handleImportSubmit}
                className="rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {busyAction === "import-suite" ? "Importing…" : "Import & Freeze Snapshot"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: DEFINE EXPERIMENT ==================== */}
      {showDefineModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Define Experiment Plan</h2>
              <button type="button" onClick={() => setShowDefineModal(false)} className="text-slate-400 hover:text-slate-200">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-3.5 text-xs">
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Experiment Name</label>
                <input
                  type="text"
                  value={expName}
                  onChange={e => setExpName(e.target.value)}
                  placeholder="e.g. gpt-5-codex-baseline"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Evaluation Suite (latest revision)</label>
                <select
                  value={expSuiteId}
                  onChange={e => setExpSuiteId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="">Select a suite…</option>
                  {suites.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.name} (v{s.head.seq})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Agent Revision</label>
                <select
                  value={expAgentId}
                  onChange={e => setExpAgentId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="">Select an agent…</option>
                  {(assets?.agents ?? []).map(a => (
                    <option key={a.id} value={a.id}>
                      {a.name} (v{a.head.seq})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Repository Path (for coding cases)</label>
                <input
                  type="text"
                  value={expRepoPath}
                  onChange={e => setExpRepoPath(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDefineModal(false)}
                className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyAction === "define-exp"}
                onClick={handleDefineExperiment}
                className="rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {busyAction === "define-exp" ? "Defining…" : "Create Plan"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: LAUNCH BATCH ==================== */}
      {launchPlan && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Launch Batch · {launchPlan.name}</h2>
              <button type="button" onClick={() => setLaunchPlan(null)} className="text-slate-400 hover:text-slate-200">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-400 mb-1">Repeat Count (N)</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={repeatCount}
                    onChange={e => setRepeatCount(Number(e.target.value) || 1)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-400 mb-1">Task Concurrency</label>
                  <input
                    type="number"
                    min={1}
                    max={32}
                    value={taskConcurrency}
                    onChange={e => setTaskConcurrency(Number(e.target.value) || 1)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                  />
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-[11px] text-slate-400">
                Planned members: <strong className="text-slate-200 font-mono">{launchPlan.cases.length * Math.max(1, repeatCount)}</strong> ({launchPlan.cases.length} cases × {Math.max(1, repeatCount)} repeat)
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setLaunchPlan(null)}
                className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyAction === "launch-batch"}
                onClick={handleLaunchBatch}
                className="rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 px-4 py-1.5 text-xs font-semibold text-slate-950"
              >
                {busyAction === "launch-batch" ? "Launching…" : "Launch Batch"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
