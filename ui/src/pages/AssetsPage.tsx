import { useState } from "react";
import {
  Box,
  CheckCircle2,
  Cpu,
  Database,
  Plus,
  Radar,
  Scale,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type { AssetDefinitionView, AssetsResponse, HealthResponse } from "../api/types";
import { IsolationBadge } from "../components/Badges";
import { formatTimestamp, shortId } from "../utils/format";

interface AssetsPageProps {
  assets: AssetsResponse | null;
  health: HealthResponse | null;
  onDataChanged: () => Promise<void>;
}

type ModalKind = "oci" | "host" | "agent" | "grader" | null;

export function AssetsPage({ assets, health, onDataChanged }: AssetsPageProps) {
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [modal, setModal] = useState<ModalKind>(null);
  const [busy, setBusy] = useState(false);

  // Runtime route probe state
  const [probeEnvId, setProbeEnvId] = useState("");
  const [probePolicy, setProbePolicy] = useState<"auto" | "microsandbox" | "docker" | "host">("auto");
  const [probeResult, setProbeResult] = useState<{
    ok: boolean;
    backend?: string;
    isolation?: string;
    fallbackFrom?: string;
    message?: string;
  } | null>(null);
  const [probing, setProbing] = useState(false);

  // Creation form fields
  const [name, setName] = useState("");
  const [image, setImage] = useState("node:22-alpine");
  const [networkMode, setNetworkMode] = useState<"default" | "disabled">("default");
  const [workdir, setWorkdir] = useState("");
  const [provider, setProvider] = useState<"pi" | "codex" | "claude-code">("pi");
  const [model, setModel] = useState("");
  const [rubric, setRubric] = useState("");
  const [categoriesText, setCategoriesText] = useState("Pass, Partial, Fail");
  const [judgeIsolation, setJudgeIsolation] = useState<"text-no-tools" | "container" | "auto">("container");

  const openModal = (kind: ModalKind) => {
    setModal(kind);
    setName("");
    setBanner(null);
  };

  const handleProbe = async () => {
    const envs = assets?.environments ?? [];
    const target = envs.find(e => e.id === probeEnvId) ?? envs[0];
    if (!target || target.head.seq < 1) {
      setProbeResult({ ok: false, message: "Publish an environment first to probe runtime routing." });
      return;
    }
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await api.selectRuntime({
        environmentId: target.id,
        revisionSeq: target.head.seq,
        policy: probePolicy,
      });
      setProbeResult({
        ok: true,
        backend: res.backend,
        isolation: res.isolation,
        ...(res.fallbackFrom ? { fallbackFrom: res.fallbackFrom } : {}),
      });
    } catch (err) {
      setProbeResult({
        ok: false,
        message: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err),
      });
    } finally {
      setProbing(false);
    }
  };

  const handleCreateSubmit = async () => {
    if (!name.trim()) {
      setBanner({ kind: "err", text: "Name is required." });
      return;
    }
    setBusy(true);
    setBanner(null);
    try {
      if (modal === "oci") {
        const res = await api.publishOciEnvironment({
          name: name.trim(),
          image: image.trim(),
          network: { mode: networkMode },
          ...(workdir.trim() ? { workdir: workdir.trim() } : {}),
        });
        setBanner({ kind: "ok", text: `Published OCI environment ${res.environmentId} (v${res.seq}).` });
      } else if (modal === "host") {
        const res = await api.publishHostEnvironment({
          name: name.trim(),
          ...(workdir.trim() ? { workdir: workdir.trim() } : {}),
        });
        setBanner({ kind: "ok", text: `Published Host environment ${res.environmentId} (v${res.seq}).` });
      } else if (modal === "agent") {
        const res = await api.publishAgent({
          name: name.trim(),
          provider,
          ...(model.trim() ? { model: model.trim() } : {}),
        });
        setBanner({ kind: "ok", text: `Published Agent ${res.agentId} (v${res.seq}).` });
      } else if (modal === "grader") {
        const categories = categoriesText
          .split(",")
          .map(s => s.trim())
          .filter(Boolean);
        if (!rubric.trim() || categories.length < 2) {
          setBanner({ kind: "err", text: "Provide a rubric and at least two comma-separated categories." });
          setBusy(false);
          return;
        }
        const res = await api.publishPiJudge({
          name: name.trim(),
          rubric: rubric.trim(),
          scale: { form: "category", categories },
          isolation: judgeIsolation,
          ...(model.trim() ? { model: model.trim() } : {}),
        });
        setBanner({ kind: "ok", text: `Published Pi Judge grader ${res.graderId} (v${res.seq}).` });
      }
      setModal(null);
      await onDataChanged();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const envs = assets?.environments ?? [];

  return (
    <div className="space-y-6">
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

      {/* Local Runtime & Ledger Diagnostics */}
      {health && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-indigo-400" />
              <h2 className="text-sm font-semibold text-slate-100">Local Runtime &amp; Ledger Diagnostics</h2>
            </div>
            <div className="flex items-center gap-3 font-mono text-[11px] text-slate-400">
              <span>
                schema v{health.ledger.schema_version} · {health.ledger.migration_state ?? "clean"} ·{" "}
                {shortId(health.ledger.database_id, 12)}
              </span>
              {health.integrity.valid ? (
                <span className="inline-flex items-center gap-1 text-emerald-400 font-semibold">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  db status OK
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-rose-400 font-semibold">
                  <ShieldAlert className="h-3.5 w-3.5" />
                  {health.integrity.issues.length} integrity issue(s)
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {health.runtimes.map(rt => (
              <div
                key={rt.backend}
                className={`rounded-lg border p-3.5 space-y-1.5 ${
                  rt.available
                    ? "border-slate-700 bg-slate-950/70"
                    : "border-slate-800/80 bg-slate-950/30 opacity-75"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold text-slate-100">{rt.backend}</span>
                  {rt.available ? (
                    <IsolationBadge tag={rt.isolation ?? "ready"} />
                  ) : (
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono text-slate-400">
                      unavailable
                    </span>
                  )}
                </div>
                {rt.reason && <p className="text-[11px] text-slate-400 break-words">{rt.reason}</p>}
              </div>
            ))}
          </div>

          {/* Interactive Runtime Routing Dry-Run Probe */}
          <div className="pt-3 border-t border-slate-800/80 space-y-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
              <Radar className="h-4 w-4 text-cyan-400" />
              Dry-Run Runtime Route Probe (<code className="font-mono text-slate-400">POST /api/runtime/select</code>)
            </div>
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <select
                value={probeEnvId || (envs[0]?.id ?? "")}
                onChange={e => setProbeEnvId(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 min-w-[200px]"
              >
                {envs.length === 0 ? (
                  <option value="">No environments registered</option>
                ) : (
                  envs.map(e => (
                    <option key={e.id} value={e.id}>
                      {e.name} (v{e.head.seq})
                    </option>
                  ))
                )}
              </select>

              <select
                value={probePolicy}
                onChange={e => setProbePolicy(e.target.value as "auto" | "microsandbox" | "docker" | "host")}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              >
                <option value="auto">policy: auto</option>
                <option value="microsandbox">policy: microsandbox</option>
                <option value="docker">policy: docker</option>
                <option value="host">policy: host</option>
              </select>

              <button
                type="button"
                disabled={probing || envs.length === 0}
                onClick={() => void handleProbe()}
                className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 disabled:opacity-40 px-3.5 py-1.5 text-xs font-semibold text-cyan-200"
              >
                {probing ? "Probing…" : "Probe Route"}
              </button>
            </div>

            {probeResult && (
              <div
                className={`rounded-lg border px-3.5 py-2.5 text-xs font-mono flex flex-wrap items-center gap-2 ${
                  probeResult.ok
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                    : "border-rose-500/40 bg-rose-500/10 text-rose-200"
                }`}
              >
                {probeResult.ok ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Selected backend: <strong>{probeResult.backend}</strong></span>
                    {probeResult.isolation && <IsolationBadge tag={probeResult.isolation} />}
                    {probeResult.fallbackFrom && (
                      <span className="text-amber-300">(explicit fallback from {probeResult.fallbackFrom})</span>
                    )}
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
                    <span>Refused: {probeResult.message}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Asset Registries with Creation Controls */}
      {assets && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Environments */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                <Box className="h-3.5 w-3.5 text-indigo-400" />
                Environments ({assets.environments.length})
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => openModal("oci")}
                  className="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 px-2 py-0.5 text-[10px] font-semibold text-indigo-200"
                >
                  <Plus className="h-3 w-3" />
                  OCI
                </button>
                <button
                  type="button"
                  onClick={() => openModal("host")}
                  className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-2 py-0.5 text-[10px] font-semibold text-amber-200"
                >
                  <Plus className="h-3 w-3" />
                  Host
                </button>
              </div>
            </div>
            <div className="divide-y divide-slate-800/70 max-h-[420px] overflow-y-auto">
              {assets.environments.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">None registered yet.</div>
              ) : (
                assets.environments.map(item => <EnvironmentRow key={item.id} item={item} />)
              )}
            </div>
          </div>

          {/* Agents */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                <Cpu className="h-3.5 w-3.5 text-cyan-400" />
                Agents ({assets.agents.length})
              </div>
              <button
                type="button"
                onClick={() => openModal("agent")}
                className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 px-2 py-0.5 text-[10px] font-semibold text-cyan-200"
              >
                <Plus className="h-3 w-3" />
                Agent
              </button>
            </div>
            <div className="divide-y divide-slate-800/70 max-h-[420px] overflow-y-auto">
              {assets.agents.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">None registered yet.</div>
              ) : (
                assets.agents.map(item => {
                  const content = item.latestContent as { provider?: string; model?: string } | undefined;
                  return (
                    <div key={item.id} className="px-4 py-3 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-100 truncate">{item.name}</span>
                        <span className="font-mono text-[10px] text-slate-400">v{item.head.seq}</span>
                      </div>
                      <div className="font-mono text-[10px] text-cyan-300/90">
                        {content?.provider ?? "agent"}
                        {content?.model ? ` · ${content.model}` : ""}
                      </div>
                      <div className="font-mono text-[10px] text-slate-500">
                        {shortId(item.id, 12)} · {formatTimestamp(item.createdAt)}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Graders */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                <Scale className="h-3.5 w-3.5 text-violet-400" />
                Graders ({assets.graders.length})
              </div>
              <button
                type="button"
                onClick={() => openModal("grader")}
                className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-violet-500/15 hover:bg-violet-500/25 px-2 py-0.5 text-[10px] font-semibold text-violet-200"
              >
                <Plus className="h-3 w-3" />
                Pi Judge
              </button>
            </div>
            <div className="divide-y divide-slate-800/70 max-h-[420px] overflow-y-auto">
              {assets.graders.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">None registered yet.</div>
              ) : (
                assets.graders.map(item => {
                  const content = item.latestContent as { strategy?: string; isolation?: string } | undefined;
                  return (
                    <div key={item.id} className="px-4 py-3 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-100 truncate">{item.name}</span>
                        <span className="font-mono text-[10px] text-slate-400">v{item.head.seq}</span>
                      </div>
                      <div className="font-mono text-[10px] text-violet-300/90">
                        {content?.strategy ?? "grader"}
                        {content?.isolation ? ` · ${content.isolation}` : ""}
                      </div>
                      <div className="font-mono text-[10px] text-slate-500">
                        {shortId(item.id, 12)} · {formatTimestamp(item.createdAt)}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Creation Modal */}
      {modal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">
                {modal === "oci"
                  ? "Publish OCI Container Environment"
                  : modal === "host"
                    ? "Publish Explicit Host Environment"
                    : modal === "agent"
                      ? "Publish Agent Definition"
                      : "Publish Built-in Pi Judge Grader"}
              </h3>
              <button type="button" onClick={() => setModal(null)} className="text-slate-400 hover:text-slate-200">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-3.5 text-xs">
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Name</label>
                <input
                  type="text"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={modal === "oci" ? "node22-dev" : modal === "host" ? "local-host" : modal === "agent" ? "pi-default" : "qa-rubric-judge"}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>

              {modal === "oci" && (
                <>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">OCI Image</label>
                    <input
                      type="text"
                      value={image}
                      onChange={e => setImage(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">Network Mode</label>
                      <select
                        value={networkMode}
                        onChange={e => setNetworkMode(e.target.value as "default" | "disabled")}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                      >
                        <option value="default">default</option>
                        <option value="disabled">disabled</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">Workdir (optional)</label>
                      <input
                        type="text"
                        value={workdir}
                        onChange={e => setWorkdir(e.target.value)}
                        placeholder="/workspace"
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                      />
                    </div>
                  </div>
                </>
              )}

              {modal === "host" && (
                <div>
                  <label className="block text-[11px] font-medium text-slate-400 mb-1">Host Workdir (optional)</label>
                  <input
                    type="text"
                    value={workdir}
                    onChange={e => setWorkdir(e.target.value)}
                    placeholder="."
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                  />
                </div>
              )}

              {modal === "agent" && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">Provider</label>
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
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">Model (optional)</label>
                    <input
                      type="text"
                      value={model}
                      onChange={e => setModel(e.target.value)}
                      placeholder="gpt-5 / claude-sonnet"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                    />
                  </div>
                </div>
              )}

              {modal === "grader" && (
                <>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">Rubric</label>
                    <textarea
                      rows={4}
                      value={rubric}
                      onChange={e => setRubric(e.target.value)}
                      placeholder="Describe Pass / Partial / Fail grading criteria…"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-slate-100"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">Categories (comma-separated)</label>
                      <input
                        type="text"
                        value={categoriesText}
                        onChange={e => setCategoriesText(e.target.value)}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">Judge Isolation</label>
                      <select
                        value={judgeIsolation}
                        onChange={e => setJudgeIsolation(e.target.value as "text-no-tools" | "container" | "auto")}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                      >
                        <option value="container">container (RO mounts)</option>
                        <option value="text-no-tools">text-no-tools</option>
                        <option value="auto">auto</option>
                      </select>
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setModal(null)}
                className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCreateSubmit()}
                className="rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {busy ? "Publishing…" : "Publish Revision"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function EnvironmentRow({ item }: { item: AssetDefinitionView }) {
  const c = item.latestContent as
    | { format?: string; image?: string; workdir?: string; network?: { mode?: string }; secretSlots?: { name: string; envVar: string }[] }
    | undefined;
  return (
    <div className="px-4 py-3 text-xs space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-slate-100 truncate">{item.name}</span>
        <span className="font-mono text-[10px] text-slate-400">v{item.head.seq}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-slate-400">
        {c?.format && <IsolationBadge tag={c.format === "grounds.host/v1" ? "host" : c.format === "grounds.oci/v1" ? "oci" : c.format} />}
        {c?.image && <span className="text-slate-300 truncate">{c.image}</span>}
        {c?.network?.mode && <span>net:{c.network.mode}</span>}
        {c?.secretSlots && c.secretSlots.length > 0 && (
          <span className="text-indigo-300">{c.secretSlots.length} secret slot(s)</span>
        )}
      </div>
      <div className="font-mono text-[10px] text-slate-500">
        {shortId(item.id, 12)} · {formatTimestamp(item.createdAt)}
      </div>
    </div>
  );
}
