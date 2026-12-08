import { useEffect, useRef, useState } from "react";
import { Eye, Pause, Play, Trash2 } from "lucide-react";
import { api } from "../api/client";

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
        // Ignore malformed frame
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
    <div className="rounded-xl border border-slate-800 bg-slate-950/80 overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-800 bg-slate-900/90 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
            <Eye className="h-3 w-3" />
            Read-Only · Preserves autonomous status
          </span>
          <span className="font-mono text-[11px] text-slate-400">{statusMsg}</span>
        </div>

        <div className="flex items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={e => setAutoScroll(e.target.checked)}
              className="rounded border-slate-700 bg-slate-900"
            />
            Auto-scroll
          </label>
          <button
            type="button"
            onClick={() => setEntries([])}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2 py-1 text-[11px] text-slate-300"
          >
            <Trash2 className="h-3 w-3" />
            Clear
          </button>
          {streaming ? (
            <button
              type="button"
              onClick={stopStream}
              className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-2.5 py-1 text-[11px] font-medium text-amber-200"
            >
              <Pause className="h-3 w-3" />
              Disconnect
            </button>
          ) : (
            <button
              type="button"
              disabled={Boolean(disabledReason)}
              title={disabledReason}
              onClick={startStream}
              className="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 disabled:opacity-40 px-2.5 py-1 text-[11px] font-semibold text-indigo-200"
            >
              <Play className="h-3 w-3" />
              Connect SSE
            </button>
          )}
        </div>
      </div>

      <div ref={containerRef} className="h-80 overflow-y-auto p-3.5 font-mono text-xs leading-5 bg-slate-950">
        {disabledReason ? (
          <div className="text-slate-500 py-8 text-center">{disabledReason}</div>
        ) : entries.length === 0 ? (
          <div className="text-slate-500 py-8 text-center">
            {streaming ? "Waiting for log chunks…" : "Click Connect SSE to stream live container job logs (read-only)."}
          </div>
        ) : (
          entries.map((entry, idx) => (
            <div key={`${entry.cursor}-${idx}`} className="flex gap-3 hover:bg-slate-900/50">
              <span className="text-slate-600 select-none shrink-0 text-[10px] pt-0.5">{entry.cursor}</span>
              <span
                className={`whitespace-pre-wrap break-all ${
                  entry.source === "stderr" ? "text-rose-300" : "text-slate-200"
                }`}
              >
                {entry.text}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
