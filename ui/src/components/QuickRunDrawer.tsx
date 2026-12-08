import { useState } from "react";
import { AlertTriangle, Box, CheckCircle2, Play, Terminal, X } from "lucide-react";
import { api, ApiClientError } from "../api/client";
import type { AssetsResponse } from "../api/types";
import { useI18n } from "../i18n";

interface QuickRunDrawerProps {
  open: boolean;
  assets: AssetsResponse | null;
  onClose: () => void;
  onCompleted: (workId: string | null, runId: string) => void;
}

export function QuickRunDrawer({ open, assets, onClose, onCompleted }: QuickRunDrawerProps) {
  const { t } = useI18n();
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
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/45 backdrop-blur-[2px]">
      <div className="w-full max-w-xl g-modal border-y-0 border-r-0 flex flex-col h-full">
        <div className="px-6 py-4 border-b g-divider flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold g-text">{t("qr.title")}</h2>
            <p className="text-xs g-text-muted mt-0.5">{t("qr.desc")}</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1.5 g-text-muted g-hover">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-4 text-xs">
          {error && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-rose-700 dark:text-rose-200">
              {error}
            </div>
          )}

          {result && (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-4 space-y-2.5">
              <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-200 font-semibold">
                <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                {t("qr.finished", { status: result.status ?? "submitted" })}
              </div>
              <div className="font-mono text-[11px] g-text-secondary">
                run: {result.runId}
                {result.workId ? ` · work: ${result.workId}` : ""}
              </div>
              <button
                type="button"
                onClick={() => {
                  onCompleted(result.workId, result.runId);
                  onClose();
                }}
                className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-white"
              >
                {t("qr.inspectRun")}
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            {(
              [
                { id: "working", label: t("qr.working"), desc: t("qr.workingDesc") },
                { id: "coding", label: t("qr.coding"), desc: t("qr.codingDesc") },
              ] as const
            ).map(opt => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setKind(opt.id)}
                className={`rounded-xl border p-3.5 text-left transition-all ${
                  kind === opt.id ? "border-[var(--accent-border)] bg-[var(--accent-soft)]" : "g-subtle g-divider g-hover"
                }`}
              >
                <div className={`font-semibold ${kind === opt.id ? "text-[var(--accent-text)]" : "g-text"}`}>
                  {opt.label}
                </div>
                <div className="text-[11px] g-text-muted mt-0.5">{opt.desc}</div>
              </button>
            ))}
          </div>

          <div>
            <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.taskTitle")}</label>
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder={t("qr.taskPlaceholder")}
              className="w-full rounded-xl g-input px-3.5 py-2.5 text-xs"
            />
          </div>

          <div className="rounded-xl g-subtle border p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold g-text">{t("qr.isolationTitle")}</span>
              <div className="inline-flex rounded-lg border g-divider bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  onClick={() => setUseHost(false)}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${
                    !useHost ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "g-text-muted"
                  }`}
                >
                  <Box className="h-3 w-3" />
                  {t("qr.containerOci")}
                </button>
                <button
                  type="button"
                  onClick={() => setUseHost(true)}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${
                    useHost ? "bg-amber-500/15 text-amber-800 dark:text-amber-300" : "g-text-muted"
                  }`}
                >
                  <Terminal className="h-3 w-3" />
                  {t("qr.explicitHost")}
                </button>
              </div>
            </div>

            {useHost ? (
              <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-[11px] text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                <span>{t("qr.hostWarn")}</span>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium g-text-muted mb-1">{t("qr.routingPolicy")}</label>
                  <select
                    value={policy}
                    onChange={e => setPolicy(e.target.value as "auto" | "microsandbox" | "docker")}
                    className="w-full rounded-lg g-input px-2.5 py-2 text-xs"
                  >
                    <option value="auto">auto (Microsandbox → Docker)</option>
                    <option value="microsandbox">microsandbox (MicroVM)</option>
                    <option value="docker">docker (shared-kernel)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium g-text-muted mb-1">{t("qr.publishedEnv")}</label>
                  <select
                    value={environmentId}
                    onChange={e => setEnvironmentId(e.target.value)}
                    className="w-full rounded-lg g-input px-2.5 py-2 text-xs"
                  >
                    <option value="">{t("qr.useImageBelow")}</option>
                    {(assets?.environments ?? []).map(env => (
                      <option key={env.id} value={env.id}>
                        {env.name} (v{env.head.seq})
                      </option>
                    ))}
                  </select>
                </div>
                {!environmentId && (
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-medium g-text-muted mb-1">{t("qr.ociImage")}</label>
                    <input
                      type="text"
                      value={image}
                      onChange={e => setImage(e.target.value)}
                      placeholder="node:22-alpine"
                      className="w-full rounded-lg g-input px-3 py-2 font-mono text-xs"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.provider")}</label>
              <select
                value={provider}
                onChange={e => setProvider(e.target.value as "pi" | "codex" | "claude-code")}
                className="w-full rounded-xl g-input px-3 py-2 text-xs"
              >
                <option value="pi">pi</option>
                <option value="codex">codex</option>
                <option value="claude-code">claude-code</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.modelOverride")}</label>
              <input
                type="text"
                value={model}
                onChange={e => setModel(e.target.value)}
                placeholder={t("qr.providerDefault")}
                className="w-full rounded-xl g-input px-3 py-2 font-mono text-xs"
              />
            </div>
          </div>

          {kind === "working" ? (
            <div>
              <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.capture")}</label>
              <select
                value={capture}
                onChange={e => setCapture(e.target.value as "final-message" | "files")}
                className="w-full rounded-xl g-input px-3 py-2 text-xs"
              >
                <option value="final-message">final-message</option>
                <option value="files">files</option>
              </select>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.repo")}</label>
              <input
                type="text"
                value={repo}
                onChange={e => setRepo(e.target.value)}
                className="w-full rounded-xl g-input px-3 py-2 font-mono text-xs"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.criteria")}</label>
            <textarea
              rows={3}
              value={criteriaText}
              onChange={e => setCriteriaText(e.target.value)}
              className="w-full rounded-xl g-input p-3 text-xs"
            />
          </div>

          <div>
            <label className="block text-xs font-medium g-text-secondary mb-1.5">{t("qr.context")}</label>
            <textarea
              rows={3}
              value={context}
              onChange={e => setContext(e.target.value)}
              placeholder={t("qr.contextPlaceholder")}
              className="w-full rounded-xl g-input p-3 text-xs"
            />
          </div>
        </div>

        <div className="px-6 py-4 border-t g-divider flex items-center justify-end gap-2.5">
          <button type="button" onClick={onClose} className="rounded-lg g-btn-secondary px-4 py-2 text-xs font-medium">
            {t("common.close")}
          </button>
          <button
            type="button"
            disabled={submitting || !title.trim()}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary disabled:opacity-50 px-4 py-2 text-xs font-semibold"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            {submitting ? t("qr.running") : t("qr.start")}
          </button>
        </div>
      </div>
    </div>
  );
}
