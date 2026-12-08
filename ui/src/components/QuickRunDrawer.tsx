import { useState } from "react";
import { AlertTriangle, Box, CheckCircle2, Play, Terminal, X } from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type { AssetsResponse } from "../api/types";

interface QuickRunDrawerProps {
  open: boolean;
  assets: AssetsResponse | null;
  onClose: () => void;
  onCompleted: (workId: string | null, runId: string) => void;
}

export function QuickRunDrawer({ open, assets, onClose, onCompleted }: QuickRunDrawerProps) {
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"working" | "coding">("working");
  const [context, setContext] = useState("");
  const [criteriaText, setCriteriaText] = useState("");
  const [useHost, setUseHost] = useState(false);
  const [policy, setPolicy] = useState<"auto" | "microsandbox" | "docker">("auto");
  const [environmentId, setEnvironmentId] = useState("");
  const [image, setImage] = useState("node:22-alpine");
  const [provider, setProvider] = useState<"pi" | "codex" | "claude-code">("pi");
  const [model, setModel] = useState("");
  const [capture, setCapture] = useState<"final-message" | "files">("final-message");
  const [repo, setRepo] = useState(".");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ workId: string | null; runId: string; status?: string } | null>(null);

  if (!open) return null;

  const handleSubmit = async () => {
    if (!title.trim()) {
      setError("Provide a task title.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setResult(null);
    try {
      const criteria = criteriaText
        .split("\n")
        .map(s => s.trim())
        .filter(Boolean);
      const res = await api.quickRun({
        title: title.trim(),
        kind,
        ...(criteria.length > 0 ? { criteria } : {}),
        ...(context.trim() ? { context: context.trim() } : {}),
        policy: useHost ? "host" : policy,
        host: useHost,
        ...(!useHost && environmentId ? { environmentId } : {}),
        ...(!useHost && !environmentId && image.trim() ? { image: image.trim() } : {}),
        provider,
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(kind === "working" ? { capture } : { repo: repo.trim() || "." }),
      });
      setResult({ workId: res.workId ?? null, runId: res.runId, status: res.status });
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/75 backdrop-blur-sm">
      <div className="w-full max-w-xl bg-slate-900 border-l border-slate-800 shadow-2xl flex flex-col h-full">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Quick Run</h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Admits and runs a task in a container (or explicit <code className="font-mono">--host</code>) via <code className="font-mono">QuickRunWorkflow</code>.
            </p>
          </div>
          <button type="button" onClick={onClose} className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-rose-200">{error}</div>
          )}

          {result && (
            <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 space-y-2.5">
              <div className="flex items-center gap-2 text-emerald-200 font-semibold">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                Quick Run Finished ({result.status ?? "submitted"})
              </div>
              <div className="font-mono text-[11px] text-slate-300">
                run: {result.runId}
                {result.workId ? ` · work: ${result.workId}` : ""}
              </div>
              <button
                type="button"
                onClick={() => {
                  onCompleted(result.workId, result.runId);
                  onClose();
                }}
                className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3 py-1.5 text-xs font-semibold text-slate-950"
              >
                Inspect Run Detail →
              </button>
            </div>
          )}

          {/* Task Kind */}
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: "working", label: "Working Task", desc: "QA, docs, research, file artifacts" },
                { id: "coding", label: "Coding Task", desc: "Git repo baseline & frozen commit" },
              ] as const
            ).map(opt => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setKind(opt.id)}
                className={`rounded-xl border p-3 text-left transition-colors ${
                  kind === opt.id
                    ? "border-indigo-500/55 bg-indigo-500/15"
                    : "border-slate-800 bg-slate-950/60 hover:border-slate-700"
                }`}
              >
                <div className="font-semibold text-slate-100">{opt.label}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">{opt.desc}</div>
              </button>
            ))}
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">Task Title / Prompt</label>
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="e.g. Summarize the architecture boundaries in README.md"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {/* Runtime Isolation Mode */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                Execution Isolation (ADR 0005)
              </span>
              <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5">
                <button
                  type="button"
                  onClick={() => setUseHost(false)}
                  className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium ${
                    !useHost ? "bg-emerald-500/20 text-emerald-200" : "text-slate-400"
                  }`}
                >
                  <Box className="h-3 w-3" />
                  Container (OCI)
                </button>
                <button
                  type="button"
                  onClick={() => setUseHost(true)}
                  className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium ${
                    useHost ? "bg-amber-500/20 text-amber-200" : "text-slate-400"
                  }`}
                >
                  <Terminal className="h-3 w-3" />
                  Explicit --host
                </button>
              </div>
            </div>

            {useHost ? (
              <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-[11px] text-amber-200 flex items-start gap-2">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                <span>
                  Explicit host execution (<code className="font-mono">isolation: host</code>): runs directly on this machine with no container boundary. Recorded truthfully in the ledger.
                </span>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Routing Policy</label>
                  <select
                    value={policy}
                    onChange={e => setPolicy(e.target.value as "auto" | "microsandbox" | "docker")}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                  >
                    <option value="auto">auto (Microsandbox → Docker)</option>
                    <option value="microsandbox">microsandbox (MicroVM only)</option>
                    <option value="docker">docker (shared-kernel)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Published Env or Ad-hoc Image</label>
                  <select
                    value={environmentId}
                    onChange={e => setEnvironmentId(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                  >
                    <option value="">Use OCI image below…</option>
                    {(assets?.environments ?? []).map(env => (
                      <option key={env.id} value={env.id}>
                        {env.name} (v{env.head.seq})
                      </option>
                    ))}
                  </select>
                </div>
                {!environmentId && (
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-slate-400 mb-1">OCI Image</label>
                    <input
                      type="text"
                      value={image}
                      onChange={e => setImage(e.target.value)}
                      placeholder="node:22-alpine"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-slate-100"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Provider & Model */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Agent Provider</label>
              <select
                value={provider}
                onChange={e => setProvider(e.target.value as "pi" | "codex" | "claude-code")}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              >
                <option value="pi">pi</option>
                <option value="codex">codex</option>
                <option value="claude-code">claude-code</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Model Override (optional)</label>
              <input
                type="text"
                value={model}
                onChange={e => setModel(e.target.value)}
                placeholder="provider default"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
              />
            </div>
          </div>

          {kind === "working" ? (
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Working Output Capture</label>
              <select
                value={capture}
                onChange={e => setCapture(e.target.value as "final-message" | "files")}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              >
                <option value="final-message">final-message (capture agent response text)</option>
                <option value="files">files (capture files written to workspace)</option>
              </select>
            </div>
          ) : (
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Local Repository Path</label>
              <input
                type="text"
                value={repo}
                onChange={e => setRepo(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
              />
            </div>
          )}

          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">
              Acceptance Criteria (optional, one per line)
            </label>
            <textarea
              rows={3}
              value={criteriaText}
              onChange={e => setCriteriaText(e.target.value)}
              placeholder="Cites exact source paths&#10;Passes unit tests without regressions"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">Additional Context (optional)</label>
            <textarea
              rows={3}
              value={context}
              onChange={e => setContext(e.target.value)}
              placeholder="Extra constraints or background context…"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-800 bg-slate-900/90 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 px-3.5 py-2 text-xs text-slate-300 hover:bg-slate-800"
          >
            Close
          </button>
          <button
            type="button"
            disabled={submitting || !title.trim()}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white"
          >
            <Play className="h-3.5 w-3.5" />
            {submitting ? "Running…" : "Start Quick Run"}
          </button>
        </div>
      </div>
    </div>
  );
}
