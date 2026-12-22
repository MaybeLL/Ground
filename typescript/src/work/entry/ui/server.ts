// Local HTTP server for `grounds ui` (ADR 0011).
// Strictly binds to 127.0.0.1, enforces random session token + Host/Origin anti-CSRF,
// serves REST/SSE APIs over `WorkApplication`, and hosts compiled static assets from `dist/ui/`.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SQLStore } from "../../../sql-store.js";
import { handleApiRequest, sendError, type WorkbenchApp } from "./api-routes.js";
import { attachPtyWebSocketHandler } from "./pty-ws.js";
import {
  generateSessionToken,
  isRequestAuthenticated,
  sessionCookieHeader,
  tokensEqual,
  validateLocalHostAndOrigin,
} from "./security.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8",
};

const FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Grounds Local Workbench</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; max-width: 680px; margin: 4rem auto; padding: 0 1.5rem; color: #18181b; background: #fafafa; }
    code { background: #e4e4e7; padding: 0.15rem 0.4rem; border-radius: 4px; font-size: 0.9em; }
    .card { background: #fff; border: 1px solid #e4e4e7; border-radius: 10px; padding: 1.5rem; box-shadow: 0 1px 2px rgba(0,0,0,0.04); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Grounds Local Workbench API is running</h1>
    <p>The local backend is authenticated and ready at <code>/api/health</code>, <code>/api/overview</code>, and <code>/api/compare</code>.</p>
    <p>Static frontend assets (<code>typescript/dist/ui/</code>) are not built yet; build the <code>ui/</code> workspace to serve the full web workbench.</p>
  </div>
</body>
</html>`;

export interface WorkbenchServerOptions {
  readonly app: WorkbenchApp;
  readonly store: SQLStore;
  readonly cwd: string;
  /** Port to listen on. Defaults to 4317; pass 0 for an OS-assigned ephemeral port. */
  readonly port?: number;
  /** Optional explicit session token (defaults to 32-byte cryptographically random hex). */
  readonly token?: string;
  /** Optional static frontend directory (defaults to `<packageRoot>/dist/ui`). */
  readonly staticDir?: string;
}

export interface StartedWorkbenchServer {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly token: string;
  readonly url: string;
  readonly authUrl: string;
  readonly server: Server;
  close(): Promise<void>;
}

function defaultStaticDir(): string {
  // Works from both `src/work/entry/ui/server.ts` and `dist/src/work/entry/ui/server.js`.
  const here = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    resolve(here, "../../../../dist/ui"),
    resolve(here, "../../../../../dist/ui"),
  ];
  return candidates.find(dir => existsSync(join(dir, "index.html"))) ?? candidates[0]!;
}

function serveStatic(res: ServerResponse, staticDir: string, pathname: string): void {
  const hasIndex = existsSync(join(staticDir, "index.html"));
  if (!hasIndex) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(FALLBACK_HTML);
    return;
  }

  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const resolved = resolve(staticDir, rel);
  const insideRoot = resolved === staticDir || resolved.startsWith(staticDir + "/");
  let target = insideRoot && existsSync(resolved) && statSync(resolved).isFile()
    ? resolved
    : join(staticDir, "index.html");

  // Missing asset files with extensions should return 404 instead of index.html
  if (target === join(staticDir, "index.html") && rel !== "index.html" && extname(rel)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const content = readFileSync(target);
  const mime = MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": content.byteLength,
    "Cache-Control": target.endsWith(".html") ? "no-store" : "public, max-age=31536000, immutable",
  });
  res.end(content);
}

export async function startWorkbenchServer(options: WorkbenchServerOptions): Promise<StartedWorkbenchServer> {
  const token = options.token ?? generateSessionToken();
  const staticDir = resolve(options.staticDir ?? defaultStaticDir());
  const requestedPort = options.port ?? 4317;
  let boundPort = requestedPort;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const hostCheck = validateLocalHostAndOrigin(req, boundPort);
    if (!hostCheck.ok) {
      sendError(res, 403, "forbidden", hostCheck.reason);
      return;
    }

    const normalizedUrl = (req.url ?? "/").replace(/^\/+/, "/");
    const url = new URL(normalizedUrl, `http://127.0.0.1:${boundPort}`);

    // One-time browser bootstrap: `GET /?token=<token>` sets HttpOnly SameSite=Strict cookie
    // and immediately redirects to `/` so the token never stays in the URL bar or Referer.
    if ((req.method ?? "GET").toUpperCase() === "GET" && url.pathname === "/" && url.searchParams.has("token")) {
      const candidate = url.searchParams.get("token") ?? undefined;
      if (!tokensEqual(candidate, token)) {
        sendError(res, 401, "unauthorized", "invalid session token");
        return;
      }
      res.writeHead(302, {
        "Set-Cookie": sessionCookieHeader(token),
        Location: "/",
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    // All `/api/*` endpoints strictly require authentication.
    if (url.pathname.startsWith("/api/")) {
      if (!isRequestAuthenticated(req, token)) {
        sendError(res, 401, "unauthorized", "missing or invalid Grounds UI session token");
        return;
      }
      await handleApiRequest(req, res, url, { app: options.app, store: options.store, cwd: options.cwd });
      return;
    }

    // Static UI shell requires an active authenticated session cookie (or Bearer token).
    if (!isRequestAuthenticated(req, token)) {
      res.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html><body><h1>Unauthorized</h1><p>Open the authenticated URL printed by <code>grounds ui</code>.</p></body></html>");
      return;
    }

    if ((req.method ?? "GET").toUpperCase() !== "GET" && (req.method ?? "GET").toUpperCase() !== "HEAD") {
      sendError(res, 405, "invalid", "method not allowed");
      return;
    }

    serveStatic(res, staticDir, url.pathname);
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(err => {
      if (!res.headersSent) {
        sendError(res, 500, "internal", err instanceof Error ? err.message : String(err));
      } else {
        res.end();
      }
    });
  });

  const ptyBridge = attachPtyWebSocketHandler(server, {
    app: options.app,
    token,
    getPort: () => boundPort,
  });

  await new Promise<void>((ok, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      ok();
    });
  });

  boundPort = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${boundPort}/`;
  const authUrl = `http://127.0.0.1:${boundPort}/?token=${token}`;

  return {
    host: "127.0.0.1",
    port: boundPort,
    token,
    url,
    authUrl,
    server,
    close: async () => {
      await options.app.gateDriver?.shutdown();
      await ptyBridge.closeAll();
      await new Promise<void>((ok, reject) => {
        server.close(err => (err ? reject(err) : ok()));
      });
    },
  };
}
