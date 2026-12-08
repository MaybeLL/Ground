import { useEffect, useRef, useState } from "react";
import { Eye, Pause, Play, Trash2 } from "lucide-react";
import { api } from "../api/client";
import { useI18n } from "../i18n";

interface LogEntry {
  readonly cursor: string;
  readonly timestamp: number;
  readonly source: string;
  readonly text: string;
}

export function LogStreamPanel({
  runId,
  jobId,
  disabledReason,
}: {
  runId: string;
  jobId?: string;
  disabledReason?: string;
}) {
  const { t } = useI18n();
  const [streaming, setStreaming] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [statusMsg, setStatusMsg] = useState<string>("Idle");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sourceRef = useRef<EventSource | null>(null);

  const stopStream = () => {
    if (sourceRef.current) {
      sourceRef.current.close();
      sourceRef.current = null;
    }
    setStreaming(false);
  };

  const startStream = () => {
    stopStream();
    const url = api.logsStreamUrl(runId, { ...(jobId ? { jobId } : {}), follow: true });
    const es = new EventSource(url, { withCredentials: true });
    sourceRef.current = es;
    setStreaming(true);
    setStatusMsg("Connecting…");

    es.addEventListener("ready", ev => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { jobId?: string };
        setStatusMsg(`Streaming read-only (job ${data.jobId ?? jobId ?? "active"})`);
      } catch {
        setStatusMsg("Streaming read-only");
      }
    });

    es.addEventListener("log", ev => {
      try {
        const item = JSON.parse((ev as MessageEvent).data) as LogEntry;
        setEntries(prev => [...prev.slice(-2000), item]);
      } catch {
        // ignore malformed frame
      }
    });

    es.addEventListener("end", () => {
      setStatusMsg("Stream ended (EOF)");
      stopStream();
    });

    es.addEventListener("error", ev => {
      const msg = (ev as MessageEvent).data;
      if (typeof msg === "string" && msg.trim()) {
        try {
          const parsed = JSON.parse(msg) as { message?: string };
          setStatusMsg(`Error: ${parsed.message ?? msg}`);
        } catch {
          setStatusMsg(`Error: ${msg}`);
        }
      } else {
        setStatusMsg("Stream disconnected");
      }
      stopStream();
    });
  };

  useEffect(() => {
    return () => {
      if (sourceRef.current) {
        sourceRef.current.close();
        sourceRef.current = null;
      }
    };
  }, [runId, jobId]);

  useEffect(() => {
    if (autoScroll && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [entries, autoScroll]);

  return (
    <div className="rounded-2xl g-card overflow-hidden">
      <div className="px-4 py-3 border-b g-divider g-subtle flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
            <Eye className="h-3 w-3" />
            {t("logs.readonlyBadge")}
          </span>
          <span className="font-mono text-[11px] g-text-muted">{statusMsg}</span>
        </div>

        <div className="flex items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-[11px] g-text-muted cursor-pointer">
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={e => setAutoScroll(e.target.checked)}
              className="rounded border-slate-400"
            />
            {t("logs.autoScroll")}
          </label>
          <button
            type="button"
            onClick={() => setEntries([])}
            className="inline-flex items-center gap-1 rounded-lg g-btn-secondary px-2.5 py-1 text-[11px] font-medium"
          >
            <Trash2 className="h-3 w-3" />
            {t("logs.clear")}
          </button>
          {streaming ? (
            <button
              type="button"
              onClick={stopStream}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/12 px-2.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-200"
            >
              <Pause className="h-3 w-3" />
              {t("logs.disconnect")}
            </button>
          ) : (
            <button
              type="button"
              disabled={Boolean(disabledReason)}
              title={disabledReason}
              onClick={startStream}
              className="inline-flex items-center gap-1 rounded-lg g-btn-primary disabled:opacity-40 px-2.5 py-1 text-[11px] font-semibold"
            >
              <Play className="h-3 w-3 fill-current" />
              {t("logs.connect")}
            </button>
          )}
        </div>
      </div>

      {/* Log output keeps terminal-like contrast in both themes */}
      <div ref={containerRef} className="h-80 overflow-y-auto p-4 font-mono text-xs leading-5 bg-[#0f131b] text-slate-200">
        {disabledReason ? (
          <div className="text-slate-400 py-10 text-center">{disabledReason}</div>
        ) : entries.length === 0 ? (
          <div className="text-slate-400 py-10 text-center">
            {streaming ? t("logs.waiting") : t("logs.idleHint")}
          </div>
        ) : (
          entries.map((entry, idx) => (
            <div key={`${entry.cursor}-${idx}`} className="flex gap-3 hover:bg-white/5 px-1 rounded">
              <span className="text-slate-500 select-none shrink-0 text-[10px] pt-0.5">{entry.cursor}</span>
              <span className={`whitespace-pre-wrap break-all ${entry.source === "stderr" ? "text-rose-300" : "text-slate-200"}`}>
                {entry.text}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
