import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { AlertTriangle, Power, Terminal, X } from "lucide-react";
import { api } from "../api/client";
import { shortId } from "../utils/format";

interface TerminalModalProps {
  runId: string;
  taskSummary: string;
  onClose: () => void;
  onInterventionUpdated: () => void;
}

export function TerminalModal({ runId, taskSummary, onClose, onInterventionUpdated }: TerminalModalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "closed" | "error">("connecting");
  const [meta, setMeta] = useState<{ interventionId?: string; backend?: string; instanceId?: string } | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: {
        background: "#020617",
        foreground: "#e2e8f0",
        cursor: "#818cf8",
        selectionBackground: "rgba(99, 102, 241, 0.35)",
      },
      convertEol: true,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    fitAddon.fit();

    const wsUrl = api.shellWsUrl(runId, { cols: term.cols, rows: term.rows, actor: "web-ui" });
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onopen = () => {
      term.focus();
    };

    ws.onmessage = ev => {
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data));
        return;
      }
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            interventionId?: string;
            backend?: string;
            instanceId?: string;
            exitCode?: number;
            message?: string;
          };
          if (msg.type === "ready") {
            setStatus("connected");
            setMeta({
              interventionId: msg.interventionId,
              backend: msg.backend,
              instanceId: msg.instanceId,
            });
            onInterventionUpdated();
            return;
          }
          if (msg.type === "exit") {
            term.writeln(`\r\n\x1b[33m[shell exited with code ${msg.exitCode ?? 0}]\x1b[0m`);
            setStatus("closed");
            onInterventionUpdated();
            return;
          }
          if (msg.type === "error") {
            setStatus("error");
            setErrorText(msg.message ?? "Terminal stream error");
            term.writeln(`\r\n\x1b[31m[error: ${msg.message ?? "unknown"}]\x1b[0m`);
            return;
          }
        } catch {
          term.write(ev.data);
        }
      }
    };

    ws.onerror = () => {
      setStatus("error");
      setErrorText("Failed to open interactive container shell (check container state or evaluation isolation policy).");
    };

    ws.onclose = () => {
      setStatus(prev => (prev === "error" ? prev : "closed"));
      onInterventionUpdated();
    };

    const dataDisp = term.onData(data => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const resizeObs = new ResizeObserver(() => {
      try {
        fitAddon.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
      } catch {
        // Ignore resize race on unmount
      }
    });
    resizeObs.observe(container);

    return () => {
      resizeObs.disconnect();
      dataDisp.dispose();
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "detach" }));
        } catch {
          // ignore
        }
        ws.close(1000, "modal-closed");
      }
      wsRef.current = null;
      term.dispose();
    };
  }, [runId]);

  const handleDetach = () => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "detach" }));
      ws.close(1000, "user-detach");
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-5xl h-[80vh] rounded-2xl border border-slate-700/90 bg-slate-950 shadow-2xl flex flex-col overflow-hidden">
        {/* Top Bar */}
        <div className="px-4 py-3 border-b border-slate-800 bg-slate-900 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Terminal className="h-4 w-4 text-amber-400 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-slate-100 truncate">
                  Interactive Container Shell · {taskSummary}
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-mono border ${
                    status === "connected"
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : status === "error"
                        ? "border-rose-500/40 bg-rose-500/15 text-rose-300"
                        : "border-slate-700 bg-slate-800 text-slate-300"
                  }`}
                >
                  {status}
                </span>
              </div>
              <div className="text-[10px] font-mono text-slate-400 mt-0.5 flex flex-wrap items-center gap-2">
                <span>run {shortId(runId, 12)}</span>
                {meta?.backend && <span>· {meta.backend}</span>}
                {meta?.instanceId && <span>· {shortId(meta.instanceId, 12)}</span>}
                {meta?.interventionId && (
                  <span className="text-amber-300">· audited intervention {shortId(meta.interventionId, 10)} (human-assisted)</span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleDetach}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-3 py-1.5 text-xs font-semibold text-amber-200"
            >
              <Power className="h-3.5 w-3.5" />
              Detach (Keep Container Alive)
            </button>
            <button
              type="button"
              onClick={handleDetach}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              title="Close & Detach"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Audit Notice */}
        <div className="px-4 py-1.5 border-b border-amber-500/20 bg-amber-950/25 text-[11px] text-amber-200/90 flex items-center gap-2">
          <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
          <span>
            Level 1 Intervention: this session is audited in the ledger (<code className="font-mono">container-shell</code>) and marks the run <code className="font-mono">human-assisted</code>. Closing detaches cleanly without stopping the container.
          </span>
        </div>

        {errorText && (
          <div className="px-4 py-2.5 bg-rose-500/15 border-b border-rose-500/35 text-xs text-rose-200">
            {errorText}
          </div>
        )}

        {/* xterm.js Canvas */}
        <div ref={hostRef} className="flex-1 min-h-0 p-2 bg-slate-950" />
      </div>
    </div>
  );
}
