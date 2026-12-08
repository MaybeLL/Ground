// Local security boundary for `grounds ui` (ADR 0011):
// - Binds strictly to 127.0.0.1
// - Process-unique random session token exchanged via HttpOnly SameSite=Strict cookie
// - Host & Origin checks defending against DNS Rebinding and cross-site requests (CSRF)
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const SESSION_COOKIE_NAME = "grounds_ui_session";

export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export function tokensEqual(a: string | undefined, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.byteLength !== bb.byteLength) return false;
  return timingSafeEqual(ab, bb);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
}

/**
 * Reject non-loopback `Host` headers (DNS Rebinding) and cross-origin `Origin` headers (CSRF).
 */
export function validateLocalHostAndOrigin(req: IncomingMessage, port: number): { ok: true } | { ok: false; reason: string } {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const host = req.headers.host?.toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    return { ok: false, reason: `host header "${host ?? ""}" is not allowed; only local loopback is permitted` };
  }
  const origin = req.headers.origin?.toLowerCase();
  if (origin !== undefined) {
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    if (!allowedOrigins.has(origin)) {
      return { ok: false, reason: `cross-origin request from "${origin}" is forbidden` };
    }
  }
  return { ok: true };
}

/**
 * Authenticate via `HttpOnly` session cookie OR `Authorization: Bearer <token>`.
 */
export function isRequestAuthenticated(req: IncomingMessage, expectedToken: string): boolean {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) {
    const bearer = auth.slice("Bearer ".length).trim();
    if (tokensEqual(bearer, expectedToken)) return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  return tokensEqual(cookies[SESSION_COOKIE_NAME], expectedToken);
}
