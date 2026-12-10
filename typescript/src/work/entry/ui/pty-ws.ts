// Lightweight WebSocket PTY bridge for `WS /ws/runs/:runId/shell` (ADR 0006, ADR 0011).
// Enforces loopback Host/Origin, session token auth, and evaluation-run 403 isolation
// strictly BEFORE completing the WebSocket upgrade. Every interactive shell is opened via
// `ContainerIntervention.openShell` and cleanly detached on socket close without killing
// the underlying container.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { newUUIDv7 } from "../../../identity.js";
import type { WorkbenchApp } from "./api-routes.js";
import { isRequestAuthenticated, validateLocalHostAndOrigin } from "./security.js";

export interface PtyWsDeps {
  readonly app: WorkbenchApp;
  readonly token: string;
  readonly getPort: () => number;
}

const OUTCOME_HTTP_STATUS: Record<string, [number, string]> = {
  invalid: [400, "Bad Request"],
  unsupported: [400, "Bad Request"],
  forbidden: [403, "Forbidden"],
  "not-found": [404, "Not Found"],
  conflict: [409, "Conflict"],
  stale: [409, "Conflict"],
  unavailable: [503, "Service Unavailable"],
};

function rejectUpgrade(socket: Duplex, status: number, statusText: string, code: string, message: string): void {
  const body = JSON.stringify({ ok: false, error: { code, message } });
  const response = [
    `HTTP/1.1 ${status} ${statusText}`,
    "Content-Type: application/json; charset=utf-8",
    "Connection: close",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "",
    body,
  ].join("\r\n");
  try {
    socket.write(response);
  } finally {
    socket.destroy();
  }
}

function matchShellPath(pathname: string): string | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 4 && parts[0] === "ws" && parts[1] === "runs" && parts[3] === "shell") {
    return decodeURIComponent(parts[2]!);
  }
  return null;
}

export function attachPtyWebSocketHandler(server: Server, deps: PtyWsDeps): { closeAll(): Promise<void> } {
  const wss = new WebSocketServer({ noServer: true });
  const activeCleanups = new Set<() => Promise<void>>();
  const encoder = new TextEncoder();

  const handleUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const port = deps.getPort();
    const hostCheck = validateLocalHostAndOrigin(req, port);
    if (!hostCheck.ok) {
      rejectUpgrade(socket, 403, "Forbidden", "forbidden", hostCheck.reason);
      return;
    }

    if (!isRequestAuthenticated(req, deps.token)) {
      rejectUpgrade(socket, 401, "Unauthorized", "unauthorized", "missing or invalid Grounds UI session token");
      return;
    }

    const normalizedUrl = (req.url ?? "/").replace(/^\/+/, "/");
    const url = new URL(normalizedUrl, `http://127.0.0.1:${port}`);
    const runId = matchShellPath(url.pathname);
    if (!runId) {
      rejectUpgrade(socket, 404, "Not Found", "not-found", `unknown WebSocket endpoint: ${url.pathname}`);
      return;
    }

    // Hard-reject experiment runs BEFORE resolving runtime or upgrading WebSocket (ADR 0006).
    const inspected = await deps.app.intervention.inspect(runId);
    if (!inspected.ok) {
      const [status, text] = OUTCOME_HTTP_STATUS[inspected.error.code] ?? [400, "Bad Request"];
      rejectUpgrade(socket, status, text, inspected.error.code, inspected.error.message);
      return;
    }
    if (inspected.value.inExperiment) {
      rejectUpgrade(socket, 403, "Forbidden", "forbidden", "evaluation batches forbid interactive container shells");
      return;
    }

    const targetRes = await deps.app.workbench.resolveRuntimeTarget(runId);
    if (!targetRes.ok) {
      const [status, text] = OUTCOME_HTTP_STATUS[targetRes.error.code] ?? [409, "Conflict"];
      rejectUpgrade(socket, status, text, targetRes.error.code, targetRes.error.message);
      return;
    }

    const actor = url.searchParams.get("actor")?.trim() || "web-ui";
    const reason = url.searchParams.get("reason")?.trim() || "Interactive shell via Grounds Web Workbench";
    const cwd = url.searchParams.get("cwd")?.trim() || undefined;
    const initialCols = Number(url.searchParams.get("cols") ?? "0");
    const initialRows = Number(url.searchParams.get("rows") ?? "0");

    const opened = await deps.app.intervention.openShell({
      requestId: newUUIDv7(),
      runId,
      actor,
      reason,
      runtime: targetRes.value.runtime,
      ...(cwd ? { cwd } : {}),
    });
    if (!opened.ok) {
      const [status, text] = OUTCOME_HTTP_STATUS[opened.error.code] ?? [400, "Bad Request"];
      rejectUpgrade(socket, status, text, opened.error.code, opened.error.message);
      return;
    }

    const { intervention, session } = opened.value;

    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      let detached = false;
      const cleanup = async () => {
        if (detached) return;
        detached = true;
        activeCleanups.delete(cleanup);
        try {
          await session.detach();
        } catch {
          // Best-effort detach on socket shutdown
        }
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
          ws.close(1000, "detached");
        }
      };
      activeCleanups.add(cleanup);

      const sendControl = (payload: Record<string, unknown>) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      };

      sendControl({
        type: "ready",
        runId,
        interventionId: intervention.interventionId,
        autonomy: intervention.autonomy,
        instanceId: targetRes.value.instanceId,
        backend: targetRes.value.backend,
      });

      if (initialRows > 0 && initialCols > 0 && session.resize) {
        void session.resize(initialRows, initialCols).catch(() => {});
      }

      ws.on("message", (raw, isBinary) => {
        if (detached) return;
        if (isBinary) {
          const bytes = Buffer.isBuffer(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : Array.isArray(raw)
              ? new Uint8Array(Buffer.concat(raw))
              : new Uint8Array(raw);
          if (session.writeStdin) {
            void session.writeStdin(bytes).catch(() => {});
          }
          return;
        }
        const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : Buffer.from(raw as ArrayBuffer).toString("utf8");
        try {
          const msg = JSON.parse(text) as { type?: string; data?: string; cols?: number; rows?: number };
          if (msg && typeof msg === "object" && typeof msg.type === "string") {
            if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number" && msg.cols > 0 && msg.rows > 0) {
              if (session.resize) void session.resize(Math.floor(msg.rows), Math.floor(msg.cols)).catch(() => {});
              return;
            }
            if (msg.type === "input" && typeof msg.data === "string") {
              if (session.writeStdin) void session.writeStdin(encoder.encode(msg.data)).catch(() => {});
              return;
            }
            if (msg.type === "detach") {
              void cleanup();
              return;
            }
          }
        } catch {
          // Treat plain non-JSON text frame as raw stdin
        }
        if (session.writeStdin) {
          void session.writeStdin(encoder.encode(text)).catch(() => {});
        }
      });

      ws.on("close", () => {
        void cleanup();
      });
      ws.on("error", () => {
        void cleanup();
      });

      // Pump PTY output events from SandboxRuntimeV2 to WebSocket client
      void (async () => {
        try {
          for await (const ev of session.events) {
            if (detached || ws.readyState !== ws.OPEN) break;
            if (ev.type === "output") {
              ws.send(Buffer.from(ev.chunk.data), { binary: true });
            } else if (ev.type === "gap") {
              sendControl({ type: "gap", cursor: ev.cursor });
            } else if (ev.type === "completed") {
              sendControl({
                type: "exit",
                state: ev.observation.state,
                ...(ev.observation.exitCode !== undefined ? { exitCode: ev.observation.exitCode } : {}),
              });
              break;
            }
          }
        } catch (err) {
          sendControl({ type: "error", message: err instanceof Error ? err.message : String(err) });
        } finally {
          await cleanup();
        }
      })();
    });
  };

  server.on("upgrade", (req, socket, head) => {
    void handleUpgrade(req, socket, head).catch(err => {
      try {
        rejectUpgrade(socket, 500, "Internal Server Error", "internal", err instanceof Error ? err.message : String(err));
      } catch {
        socket.destroy();
      }
    });
  });

  return {
    async closeAll() {
      await Promise.all([...activeCleanups].map(fn => fn()));
      wss.close();
    },
  };
}
