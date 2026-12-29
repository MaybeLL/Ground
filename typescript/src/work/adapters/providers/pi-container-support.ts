// Shared container preparation for `@earendil-works/pi-coding-agent` (ADR 0005, ADR 0007).
// 1. Resolves the pure-JS Pi CLI bundle from the host and mounts it read-only at `/grounds-pi`
//    when running on default Node OCI images (e.g. `node:22-alpine`).
// 2. Stages a sanitized, secret-free ephemeral `PI_CODING_AGENT_DIR` (`/grounds-pi-agent`)
//    with `settings.json` and `models.json` rewritten so:
//    - Host loopback providers (`127.0.0.1` / `localhost`) point to `host.microsandbox.internal`
//      (or `host.docker.internal` for Docker).
//    - Literal or host-env API keys NEVER enter the staged file or guest environment in plaintext:
//      on Microsandbox they are rewritten to `${GROUNDS_PI_SECRET_N}` placeholders and injected
//      strictly in memory through Microsandbox's host secret proxy scoped to each provider's host.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { canonicalizeManagedRoot, dataLayout } from "../../../data-layout.js";
import { ensureManagedSubdir, privateDirectory } from "../../../runtime-files.js";
import type {
  ContainerPiPrepInput,
  ContainerPiPrepResult,
  MountSpec,
  ResolvedSecret,
} from "../../ports/index.js";

export const DEFAULT_PI_OCI_IMAGE = "node:22-alpine";

const STANDARD_PROVIDER_SECRETS: ReadonlyArray<{
  readonly name: string;
  readonly envVar: string;
  readonly host: string;
  readonly headerFields: readonly string[];
}> = [
  { name: "openai", envVar: "OPENAI_API_KEY", host: "api.openai.com", headerFields: ["authorization"] },
  { name: "anthropic", envVar: "ANTHROPIC_API_KEY", host: "api.anthropic.com", headerFields: ["x-api-key", "authorization"] },
  { name: "gemini", envVar: "GEMINI_API_KEY", host: "generativelanguage.googleapis.com", headerFields: ["x-goog-api-key", "authorization"] },
];

function readBundlePiVersion(bundleDir: string): string | undefined {
  let cur = bundleDir;
  for (let i = 0; i < 4; i++) {
    const pkgPath = join(cur, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
      } catch { /* ignore */ }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/**
 * Three-tier Pi CLI bundle resolution for container runtimes (ADR 0007 §1.4):
 * 1. Explicit override (`GROUNDS_PI_CLI` or `overridePath`) -> "override"
 * 2. Under `"auto"`, custom non-default OCI images use the image's pre-installed `pi` -> undefined
 * 3. Default image (`node:22-alpine`) or explicit `"bundled"` mounts local pure-JS Pi CLI -> "bundled"
 */
export function resolveHostPiBundle(opts: {
  policy?: "auto" | "bundled" | "image" | "override";
  overridePath?: string;
  image?: string;
} = {}): { source: "bundled" | "override"; bundleDir: string; entryFile: string; version?: string } | undefined {
  if (opts.policy === "image") return undefined;
  const envOverride = opts.overridePath ?? process.env.GROUNDS_PI_CLI;
  if (envOverride && existsSync(envOverride)) {
    const resolved = realpathSync(envOverride);
    const bundleDir = dirname(resolved);
    const version = readBundlePiVersion(bundleDir);
    return { source: "override", bundleDir, entryFile: basename(resolved), ...(version ? { version } : {}) };
  }
  if (opts.policy === "override") return undefined;

  if ((opts.policy === undefined || opts.policy === "auto") && opts.image && opts.image !== DEFAULT_PI_OCI_IMAGE) {
    return undefined;
  }

  try {
    const req = createRequire(import.meta.url);
    const resolved = realpathSync(req.resolve("@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
    if (existsSync(resolved)) {
      const bundleDir = dirname(resolved);
      const version = readBundlePiVersion(bundleDir);
      return { source: "bundled", bundleDir, entryFile: basename(resolved), ...(version ? { version } : {}) };
    }
  } catch { /* fall through to well-known global install locations */ }

  const candidates = [
    join(homedir(), ".npm-global", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const resolved = realpathSync(candidate);
      const bundleDir = dirname(resolved);
      const version = readBundlePiVersion(bundleDir);
      return { source: "bundled", bundleDir, entryFile: basename(resolved), ...(version ? { version } : {}) };
    }
  }
  return undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function resolveHostApiKeySpec(raw: unknown, env: NodeJS.ProcessEnv): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  if (raw.startsWith("!")) return undefined; // Never execute arbitrary shell commands from config
  const braced = /^\$\{([A-Z_][A-Z0-9_]*)\}$/.exec(raw);
  if (braced) return env[braced[1]!];
  const dollar = /^\$([A-Z_][A-Z0-9_]*)$/.exec(raw);
  if (dollar) return env[dollar[1]!];
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(raw) && env[raw]) return env[raw];
  return raw;
}

export interface SanitizePiConfigOptions {
  readonly hostAgentDir: string;
  readonly backend: "microsandbox" | "docker";
  readonly networkMode: "default" | "disabled" | "allowlist";
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly existingSecretEnvVars?: ReadonlySet<string>;
}

export interface SanitizedPiConfig {
  readonly settingsJson?: Record<string, unknown>;
  readonly modelsJson?: Record<string, unknown>;
  readonly secrets: readonly ResolvedSecret[];
  readonly allowHostLoopback: boolean;
}

/**
 * Pure, testable sanitization of host `~/.pi/agent/{settings.json, models.json}` for
 * isolated container execution. Real API keys are extracted solely into memory-only
 * `ResolvedSecret` entries for Microsandbox's host secret proxy and replaced with
 * `${GROUNDS_PI_SECRET_N}` references in `models.json`.
 */
export function sanitizeHostPiConfig(opts: SanitizePiConfigOptions): SanitizedPiConfig {
  const hostEnv = opts.hostEnv ?? process.env;
  const secrets: ResolvedSecret[] = [];
  const usedEnvVars = new Set<string>(opts.existingSecretEnvVars ?? []);
  let allowHostLoopback = false;
  let secretIdx = 0;

  let settingsJson: Record<string, unknown> | undefined;
  const settingsPath = join(opts.hostAgentDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      const safe: Record<string, unknown> = {};
      for (const key of ["defaultProvider", "defaultModel", "defaultThinkingLevel"] as const) {
        if (parsed[key] !== undefined) safe[key] = parsed[key];
      }
      if (Object.keys(safe).length > 0) settingsJson = safe;
    } catch { /* ignore malformed user settings */ }
  }

  let modelsJson: Record<string, unknown> | undefined;
  const modelsPath = join(opts.hostAgentDir, "models.json");
  if (existsSync(modelsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers?: Record<string, Record<string, unknown>> };
      if (parsed && typeof parsed === "object" && parsed.providers && typeof parsed.providers === "object") {
        const sanitizedProviders: Record<string, Record<string, unknown>> = {};
        for (const [providerName, rawProvider] of Object.entries(parsed.providers)) {
          if (!rawProvider || typeof rawProvider !== "object") continue;
          const copy: Record<string, unknown> = { ...rawProvider };
          let targetHost: string | undefined;
          let isHttps = true;
          if (typeof copy.baseUrl === "string" && copy.baseUrl.trim()) {
            try {
              const parsedUrl = new URL(copy.baseUrl);
              isHttps = parsedUrl.protocol === "https:";
              if (isLoopbackHost(parsedUrl.hostname)) {
                const guestHost = opts.backend === "microsandbox" ? "host.microsandbox.internal" : "host.docker.internal";
                parsedUrl.hostname = guestHost;
                copy.baseUrl = parsedUrl.toString().replace(/\/$/, copy.baseUrl.endsWith("/") ? "/" : "");
                targetHost = guestHost;
                if (opts.networkMode === "default") allowHostLoopback = true;
              } else {
                targetHost = parsedUrl.hostname;
              }
            } catch { /* keep unparseable baseUrl untouched */ }
          }

          const secretVal = resolveHostApiKeySpec(copy.apiKey, hostEnv);
          if (secretVal && targetHost) {
            if (opts.backend === "microsandbox") {
              let envVar = `GROUNDS_PI_SECRET_${secretIdx++}`;
              while (usedEnvVars.has(envVar)) envVar = `GROUNDS_PI_SECRET_${secretIdx++}`;
              usedEnvVars.add(envVar);
              copy.apiKey = `\${${envVar}}`;
              secrets.push({
                slot: {
                  name: `pi-${providerName}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 48),
                  envVar,
                  allowedHosts: [targetHost],
                  headerFields: ["authorization", "x-api-key", "api-key"],
                },
                value: secretVal,
                requireTlsIdentity: isHttps,
              });
            } else {
              // ADR 0005: Docker has no host TLS secret proxy; never write plaintext keys into staged config.
              delete copy.apiKey;
            }
          } else if (typeof copy.apiKey === "string" && !/^\$\{[A-Z_][A-Z0-9_]*\}$/.test(copy.apiKey)) {
            // Strip any unresolved literal/command key so no secret leaks into the container.
            delete copy.apiKey;
          }

          sanitizedProviders[providerName] = copy;
        }
        if (Object.keys(sanitizedProviders).length > 0) {
          modelsJson = { providers: sanitizedProviders };
        }
      }
    } catch { /* ignore malformed user models.json */ }
  }

  // Under Microsandbox + default network, also expose standard provider API keys through
  // strict HTTPS TLS proxy slots when set on the host and not already declared.
  if (opts.backend === "microsandbox" && opts.networkMode === "default") {
    for (const std of STANDARD_PROVIDER_SECRETS) {
      if (usedEnvVars.has(std.envVar)) continue;
      const val = hostEnv[std.envVar];
      if (!val) continue;
      usedEnvVars.add(std.envVar);
      secrets.push({
        slot: {
          name: `pi-std-${std.name}`,
          envVar: std.envVar,
          allowedHosts: [std.host],
          headerFields: [...std.headerFields],
        },
        value: val,
        requireTlsIdentity: true,
      });
    }
  }

  return {
    ...(settingsJson ? { settingsJson } : {}),
    ...(modelsJson ? { modelsJson } : {}),
    secrets,
    allowHostLoopback,
  };
}

/**
 * Prepare mounts, sanitized `PI_CODING_AGENT_DIR`, proxy secrets, and rewritten argv so
 * `provider: "pi"` runs seamlessly inside Microsandbox / Docker containers on default
 * Node images without leaking host secrets.
 */
export function prepareContainerPiSetup(
  input: ContainerPiPrepInput,
  opts: { readonly hostAgentDir?: string; readonly hostEnv?: NodeJS.ProcessEnv; readonly overrideBundlePath?: string; readonly stagingDir?: string } = {},
): ContainerPiPrepResult {
  if (input.backend === "host") {
    return { mounts: [], env: {}, secrets: [], argv: input.baseArgv, allowHostLoopback: false, cleanup() {} };
  }

  const mounts: MountSpec[] = [];
  const env: Record<string, string> = {};
  let argv: readonly string[] = input.baseArgv;
  let stagedAgentDir: string | undefined;

  // 1. Mount pure-JS Pi bundle read-only when running on default Node image (or GROUNDS_PI_CLI override)
  const bundle = resolveHostPiBundle({
    policy: "auto",
    ...(input.image ? { image: input.image } : {}),
    ...(opts.overrideBundlePath ? { overridePath: opts.overrideBundlePath } : {}),
  });
  if (bundle && input.baseArgv[0] === "pi") {
    mounts.push({ hostPath: bundle.bundleDir, guestPath: "/grounds-pi", mode: "ro" });
    const rest = input.baseArgv.slice(1);
    const hasNoExt = rest.includes("--no-extensions") || rest.includes("-ne");
    const hasNoMcp = rest.includes("--no-mcp");
    const extraFlags = [...(hasNoExt ? [] : ["--no-extensions"]), ...(hasNoMcp ? [] : ["--no-mcp"])];
    argv = ["node", `/grounds-pi/${bundle.entryFile}`, ...extraFlags, ...rest];
  }

  // 2. Stage sanitized ephemeral PI_CODING_AGENT_DIR (writable for pi's settings.json.lock, zero plaintext secrets)
  const hostAgentDir = opts.hostAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const sanitized = sanitizeHostPiConfig({
    hostAgentDir,
    backend: input.backend,
    networkMode: input.networkMode,
    ...(opts.hostEnv ? { hostEnv: opts.hostEnv } : {}),
    ...(input.existingSecretEnvVars ? { existingSecretEnvVars: input.existingSecretEnvVars } : {}),
  });

  if (sanitized.settingsJson || sanitized.modelsJson) {
    const baseDir = opts.stagingDir !== undefined
      ? privateDirectory(canonicalizeManagedRoot(opts.stagingDir))
      : ensureManagedSubdir(dataLayout().root, "cache", "pi-agent");
    stagedAgentDir = realpathSync(mkdtempSync(join(baseDir, "grounds-pi-agent-")));
    try {
      if (sanitized.settingsJson) {
        writeFileSync(join(stagedAgentDir, "settings.json"), JSON.stringify(sanitized.settingsJson, null, 2), { mode: 0o600 });
      }
      if (sanitized.modelsJson) {
        writeFileSync(join(stagedAgentDir, "models.json"), JSON.stringify(sanitized.modelsJson, null, 2), { mode: 0o600 });
      }
    } catch (err) {
      try { rmSync(stagedAgentDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }
    mounts.push({ hostPath: stagedAgentDir, guestPath: "/grounds-pi-agent", mode: "rw" });
    env.PI_CODING_AGENT_DIR = "/grounds-pi-agent";
  }

  env.PI_OFFLINE = "1";
  env.PI_TELEMETRY = "0";

  return {
    mounts,
    env,
    secrets: sanitized.secrets,
    argv,
    allowHostLoopback: sanitized.allowHostLoopback,
    cleanup() {
      if (stagedAgentDir) {
        try { rmSync(stagedAgentDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  };
}
