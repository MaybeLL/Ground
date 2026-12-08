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
import { useI18n } from "../i18n";
import { formatTimestamp, shortId } from "../utils/format";

interface AssetsPageProps {
  assets: AssetsResponse | null;
  health: HealthResponse | null;
  onDataChanged: () => Promise<void>;
}

type ModalKind = "oci" | "host" | "agent" | "grader" | null;

export function AssetsPage({ assets, health, onDataChanged }: AssetsPageProps) {
  const { t } = useI18n();
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [modal, setModal] = useState<ModalKind>(null);
  const [busy, setBusy] = useState(false);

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

      {health && (
        <div className="rounded-2xl g-card p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Database className="h-4 w-4 text-[var(--accent)]" />
              <h2 className="text-sm font-semibold g-text">{t("assets.diagTitle")}</h2>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-xs g-text-muted">
              <span>
                schema v{health.ledger.schema_version} · {health.ledger.migration_state ?? "clean"} ·{" "}
                {shortId(health.ledger.database_id, 12)}
              </span>
              {health.integrity.valid ? (
                <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-semibold">
                  <ShieldCheck className="h-4 w-4" />
                  {t("assets.dbOk")}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 font-semibold">
                  <ShieldAlert className="h-4 w-4" />
                  {t("assets.dbIssues", { count: health.integrity.issues.length })}
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
            {health.runtimes.map(rt => (
              <div key={rt.backend} className={`rounded-xl border p-4 space-y-2 ${rt.available ? "g-subtle" : "g-subtle opacity-65"}`}>
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold g-text">{rt.backend}</span>
                  {rt.available ? (
                    <IsolationBadge tag={rt.isolation ?? "ready"} />
                  ) : (
                    <span className="rounded-full border g-divider px-2 py-0.5 text-[10px] font-mono g-text-muted">
                      {t("assets.unavailable")}
                    </span>
                  )}
                </div>
                {rt.reason && <p className="text-xs g-text-muted break-words leading-relaxed">{rt.reason}</p>}
              </div>
            ))}
          </div>

          <div className="pt-4 border-t g-divider space-y-3">
            <div className="flex items-center gap-2 text-xs font-semibold g-text">
              <Radar className="h-4 w-4 text-sky-500" />
              {t("assets.probeTitle")} <code className="font-mono font-normal g-text-muted">POST /api/runtime/select</code>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <select
                value={probeEnvId || (envs[0]?.id ?? "")}
                onChange={e => setProbeEnvId(e.target.value)}
                className="rounded-lg g-input px-3 py-2 min-w-[220px]"
              >
                {envs.length === 0 ? (
                  <option value="">{t("assets.noEnvOpt")}</option>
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
                className="rounded-lg g-input px-3 py-2"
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
                className="rounded-lg g-btn-primary disabled:opacity-40 px-4 py-2 text-xs font-semibold"
              >
                {probing ? t("assets.probing") : t("assets.probeBtn")}
              </button>
            </div>

            {probeResult && (
              <div
                className={`rounded-xl border px-4 py-3 text-xs font-mono flex flex-wrap items-center gap-2 ${
                  probeResult.ok
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200"
                    : "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-200"
                }`}
              >
                {probeResult.ok ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                    <span>{t("assets.selectedBackend")} <strong>{probeResult.backend}</strong></span>
                    {probeResult.isolation && <IsolationBadge tag={probeResult.isolation} />}
                    {probeResult.fallbackFrom && (
                      <span className="text-amber-700 dark:text-amber-300">(fallback from {probeResult.fallbackFrom})</span>
                    )}
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-4 w-4 text-rose-500" />
                    <span>{t("assets.refused")} {probeResult.message}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {assets && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="rounded-2xl g-card overflow-hidden flex flex-col">
            <div className="px-4 py-3.5 border-b g-divider g-subtle flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold g-text">
                <Box className="h-4 w-4 text-[var(--accent)]" />
                {t("assets.environments", { count: assets.environments.length })}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => openModal("oci")}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent-text)]"
                >
                  <Plus className="h-3 w-3" />
                  OCI
                </button>
                <button
                  type="button"
                  onClick={() => openModal("host")}
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/12 px-2.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-200"
                >
                  <Plus className="h-3 w-3" />
                  Host
                </button>
              </div>
            </div>
            <div className="divide-y g-divider max-h-[420px] overflow-y-auto">
              {assets.environments.length === 0 ? (
                <div className="p-8 text-center text-xs g-text-muted">{t("assets.noEnvs")}</div>
              ) : (
                assets.environments.map(item => <EnvironmentRow key={item.id} item={item} />)
              )}
            </div>
          </div>

          <div className="rounded-2xl g-card overflow-hidden flex flex-col">
            <div className="px-4 py-3.5 border-b g-divider g-subtle flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold g-text">
                <Cpu className="h-4 w-4 text-sky-500" />
                {t("assets.agents", { count: assets.agents.length })}
              </div>
              <button
                type="button"
                onClick={() => openModal("agent")}
                className="inline-flex items-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/12 px-2.5 py-1 text-[11px] font-semibold text-sky-700 dark:text-sky-200"
              >
                <Plus className="h-3 w-3" />
                Agent
              </button>
            </div>
            <div className="divide-y g-divider max-h-[420px] overflow-y-auto">
              {assets.agents.length === 0 ? (
                <div className="p-8 text-center text-xs g-text-muted">{t("assets.noAgents")}</div>
              ) : (
                assets.agents.map(item => {
                  const content = item.latestContent as { provider?: string; model?: string } | undefined;
                  return (
                    <div key={item.id} className="px-4 py-3.5 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold g-text truncate">{item.name}</span>
                        <span className="font-mono text-[11px] g-text-muted">v{item.head.seq}</span>
                      </div>
                      <div className="font-mono text-[11px] text-sky-700 dark:text-sky-300">
                        {content?.provider ?? "agent"}
                        {content?.model ? ` · ${content.model}` : ""}
                      </div>
                      <div className="font-mono text-[10px] g-text-faint">
                        {shortId(item.id, 12)} · {formatTimestamp(item.createdAt)}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="rounded-2xl g-card overflow-hidden flex flex-col">
            <div className="px-4 py-3.5 border-b g-divider g-subtle flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold g-text">
                <Scale className="h-4 w-4 text-violet-500" />
                {t("assets.graders", { count: assets.graders.length })}
              </div>
              <button
                type="button"
                onClick={() => openModal("grader")}
                className="inline-flex items-center gap-1 rounded-lg border border-violet-500/35 bg-violet-500/12 px-2.5 py-1 text-[11px] font-semibold text-violet-700 dark:text-violet-200"
              >
                <Plus className="h-3 w-3" />
                Pi Judge
              </button>
            </div>
            <div className="divide-y g-divider max-h-[420px] overflow-y-auto">
              {assets.graders.length === 0 ? (
                <div className="p-8 text-center text-xs g-text-muted">{t("assets.noGraders")}</div>
              ) : (
                assets.graders.map(item => {
                  const content = item.latestContent as { strategy?: string; isolation?: string } | undefined;
                  return (
                    <div key={item.id} className="px-4 py-3.5 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold g-text truncate">{item.name}</span>
                        <span className="font-mono text-[11px] g-text-muted">v{item.head.seq}</span>
                      </div>
                      <div className="font-mono text-[11px] text-violet-700 dark:text-violet-300">
                        {content?.strategy ?? "grader"}
                        {content?.isolation ? ` · ${content.isolation}` : ""}
                      </div>
                      <div className="font-mono text-[10px] g-text-faint">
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

      {modal && (
        <div className="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl g-modal overflow-hidden">
            <div className="px-5 py-4 border-b g-divider flex items-center justify-between">
              <h3 className="text-sm font-semibold g-text">
                {modal === "oci"
                  ? t("assets.modal.oci")
                  : modal === "host"
                    ? t("assets.modal.host")
                    : modal === "agent"
                      ? t("assets.modal.agent")
                      : t("assets.modal.grader")}
              </h3>
              <button type="button" onClick={() => setModal(null)} className="rounded-lg p-1 g-text-muted g-hover">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div>
                <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.name")}</label>
                <input
                  type="text"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={modal === "oci" ? "node22-dev" : modal === "host" ? "local-host" : modal === "agent" ? "pi-default" : "qa-rubric-judge"}
                  className="w-full rounded-xl g-input px-3 py-2"
                />
              </div>

              {modal === "oci" && (
                <>
                  <div>
                    <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.ociImage")}</label>
                    <input
                      type="text"
                      value={image}
                      onChange={e => setImage(e.target.value)}
                      className="w-full rounded-xl g-input px-3 py-2 font-mono"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.network")}</label>
                      <select
                        value={networkMode}
                        onChange={e => setNetworkMode(e.target.value as "default" | "disabled")}
                        className="w-full rounded-xl g-input px-3 py-2"
                      >
                        <option value="default">default</option>
                        <option value="disabled">disabled</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.workdir")}</label>
                      <input
                        type="text"
                        value={workdir}
                        onChange={e => setWorkdir(e.target.value)}
                        placeholder="/workspace"
                        className="w-full rounded-xl g-input px-3 py-2 font-mono"
                      />
                    </div>
                  </div>
                </>
              )}

              {modal === "host" && (
                <div>
                  <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.hostWorkdir")}</label>
                  <input
                    type="text"
                    value={workdir}
                    onChange={e => setWorkdir(e.target.value)}
                    placeholder="."
                    className="w-full rounded-xl g-input px-3 py-2 font-mono"
                  />
                </div>
              )}

              {modal === "agent" && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.provider")}</label>
                    <select
                      value={provider}
                      onChange={e => setProvider(e.target.value as "pi" | "codex" | "claude-code")}
                      className="w-full rounded-xl g-input px-3 py-2"
                    >
                      <option value="pi">pi</option>
                      <option value="codex">codex</option>
                      <option value="claude-code">claude-code</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.model")}</label>
                    <input
                      type="text"
                      value={model}
                      onChange={e => setModel(e.target.value)}
                      placeholder="gpt-5 / claude-sonnet"
                      className="w-full rounded-xl g-input px-3 py-2 font-mono"
                    />
                  </div>
                </div>
              )}

              {modal === "grader" && (
                <>
                  <div>
                    <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.rubric")}</label>
                    <textarea
                      rows={4}
                      value={rubric}
                      onChange={e => setRubric(e.target.value)}
                      className="w-full rounded-xl g-input p-3"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.categories")}</label>
                      <input
                        type="text"
                        value={categoriesText}
                        onChange={e => setCategoriesText(e.target.value)}
                        className="w-full rounded-xl g-input px-3 py-2 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("assets.field.judgeIso")}</label>
                      <select
                        value={judgeIsolation}
                        onChange={e => setJudgeIsolation(e.target.value as "text-no-tools" | "container" | "auto")}
                        className="w-full rounded-xl g-input px-3 py-2"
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

            <div className="px-5 py-4 border-t g-divider flex items-center justify-end gap-2">
              <button type="button" onClick={() => setModal(null)} className="rounded-lg g-btn-secondary px-4 py-2 text-xs font-medium">
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCreateSubmit()}
                className="rounded-lg g-btn-primary disabled:opacity-50 px-4 py-2 text-xs font-semibold"
              >
                {busy ? t("assets.publishing") : t("assets.publish")}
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
    <div className="px-4 py-3.5 text-xs space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold g-text truncate">{item.name}</span>
        <span className="font-mono text-[11px] g-text-muted">v{item.head.seq}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] g-text-muted">
        {c?.format && <IsolationBadge tag={c.format === "grounds.host/v1" ? "host" : c.format === "grounds.oci/v1" ? "oci" : c.format} />}
        {c?.image && <span className="g-text-secondary truncate">{c.image}</span>}
        {c?.network?.mode && <span>net:{c.network.mode}</span>}
        {c?.secretSlots && c.secretSlots.length > 0 && (
          <span className="text-[var(--accent-text)]">{c.secretSlots.length} secret slot(s)</span>
        )}
      </div>
      <div className="font-mono text-[10px] g-text-faint">
        {shortId(item.id, 12)} · {formatTimestamp(item.createdAt)}
      </div>
    </div>
  );
}
