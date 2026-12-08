import { invalid, isDigest, isId, isText, ok, unique, type Result } from "./kernel.js";

/** Runtime backend family that provisions and owns a sandbox instance. */
export type RuntimeBackend = "microsandbox" | "docker" | "host";
/** Caller routing policy: auto prefers microsandbox with explicit fallback rules; host is opt-in only. */
export type RuntimePolicy = "auto" | RuntimeBackend;
/** Isolation boundary provided by a runtime backend; never silently downgraded. */
export type IsolationLevel = "microvm" | "shared-kernel" | "host";

export const runtimeBackends: readonly RuntimeBackend[] = ["microsandbox", "docker", "host"];
export const isolationLevels: readonly IsolationLevel[] = ["microvm", "shared-kernel", "host"];

/**
 * Declares a secret slot required by an OCI environment.
 * Real secret values never enter immutable environment revisions or the ledger;
 * they are resolved from host-side sources at sandbox launch time.
 */
export type SecretSlotSpec = {
  readonly name: string;
  readonly envVar: string;
  readonly allowedHosts: readonly string[];
  readonly headerFields?: readonly string[];
};

export type NetworkPolicySpec =
  | { readonly mode: "default" }
  | { readonly mode: "disabled" }
  | { readonly mode: "allowlist"; readonly allowHosts: readonly string[] };

export type DevcontainerEnvironmentContent = {
  readonly format: "grounds.devcontainer/v1";
  readonly config: string;
  readonly lockfile: string | null;
  readonly lockfileDigest: string | null;
  readonly imageDigest: string;
  readonly build?: { readonly commit: string; readonly path: string; readonly source: string };
};

export type OciEnvironmentContent = {
  readonly format: "grounds.oci/v1";
  readonly image: string;
  readonly imageDigest?: string;
  readonly cpus?: number;
  readonly memoryMib?: number;
  readonly workdir?: string;
  readonly network: NetworkPolicySpec;
  readonly secretSlots?: readonly SecretSlotSpec[];
};

export type HostEnvironmentContent = {
  readonly format: "grounds.host/v1";
  readonly workdir?: string;
  readonly inheritEnv?: readonly string[];
};

export type AnyEnvironmentContent = DevcontainerEnvironmentContent | OciEnvironmentContent | HostEnvironmentContent;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_FIELD_RE = /^[A-Za-z0-9-]{1,128}$/;
const HOST_PATTERN_RE = /^(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function isValidHost(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 253 && HOST_PATTERN_RE.test(value);
}

function isValidImageRef(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\u0000-\u001f]/.test(value);
}

function isValidPosixWorkdir(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && value.length <= 1024 && !/[\u0000-\u001f]/.test(value);
}

function parseNetworkPolicy(value: unknown): Result<NetworkPolicySpec> {
  if (!isObject(value)) return invalid("network policy must be an object");
  const mode = value.mode;
  if (mode === "default" || mode === "disabled") {
    if (value.allowHosts !== undefined) return invalid(`network mode "${mode}" does not accept allowHosts`);
    return ok({ mode });
  }
  if (mode === "allowlist") {
    const hosts = value.allowHosts;
    if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every(isValidHost)) {
      return invalid("allowlist network policy requires one or more valid hostnames");
    }
    const normalized = hosts.map(h => h.toLowerCase());
    if (!unique(normalized, h => h)) return invalid("network allowHosts must be unique");
    return ok({ mode: "allowlist", allowHosts: normalized });
  }
  return invalid('network mode must be "default", "disabled", or "allowlist"');
}

function parseSecretSlot(value: unknown): Result<SecretSlotSpec> {
  if (!isObject(value)) return invalid("secret slot must be an object");
  // Secret material must never be persisted inside immutable environment revisions.
  if ("value" in value || "secret" in value || "token" in value) {
    return invalid("secret slots declare names and allowed hosts only; never store secret values in environment revisions");
  }
  const allowedKeys = new Set(["name", "envVar", "allowedHosts", "headerFields"]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return invalid(`unknown secret slot field "${key}"`);
  }
  const { name, envVar, allowedHosts, headerFields } = value;
  if (!isId(name)) return invalid("secret slot name must be a valid identifier");
  if (typeof envVar !== "string" || !ENV_VAR_RE.test(envVar)) return invalid("secret slot envVar must be a POSIX environment variable name");
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0 || !allowedHosts.every(isValidHost)) {
    return invalid("secret slot requires at least one valid allowed host");
  }
  const normalizedHosts = allowedHosts.map(h => h.toLowerCase());
  if (!unique(normalizedHosts, h => h)) return invalid("secret slot allowedHosts must be unique");
  let normalizedHeaders: string[] | undefined;
  if (headerFields !== undefined) {
    if (!Array.isArray(headerFields) || headerFields.length === 0 || !headerFields.every(h => typeof h === "string" && HEADER_FIELD_RE.test(h))) {
      return invalid("secret slot headerFields must be a non-empty list of HTTP header names");
    }
    normalizedHeaders = headerFields.map(h => h.toLowerCase());
    if (!unique(normalizedHeaders, h => h)) return invalid("secret slot headerFields must be unique");
  }
  return ok({
    name,
    envVar,
    allowedHosts: normalizedHosts,
    ...(normalizedHeaders ? { headerFields: normalizedHeaders } : {}),
  });
}

export function parseOciEnvironmentContent(content: unknown): Result<OciEnvironmentContent> {
  if (!isObject(content)) return invalid("OCI environment content must be an object");
  if (content.format !== "grounds.oci/v1") return invalid('OCI environment format must be "grounds.oci/v1"');
  const allowedKeys = new Set(["format", "image", "imageDigest", "cpus", "memoryMib", "workdir", "network", "secretSlots"]);
  for (const key of Object.keys(content)) {
    if (!allowedKeys.has(key)) return invalid(`unknown OCI environment field "${key}"`);
  }
  if (!isValidImageRef(content.image)) return invalid("OCI environment requires a valid image reference");
  if (content.imageDigest !== undefined && !isDigest(content.imageDigest)) return invalid("imageDigest must be a valid sha256 digest");
  if (content.cpus !== undefined && (!Number.isSafeInteger(content.cpus) || (content.cpus as number) < 1 || (content.cpus as number) > 128)) {
    return invalid("cpus must be an integer between 1 and 128");
  }
  if (content.memoryMib !== undefined && (!Number.isSafeInteger(content.memoryMib) || (content.memoryMib as number) < 64 || (content.memoryMib as number) > 524288)) {
    return invalid("memoryMib must be an integer between 64 and 524288");
  }
  if (content.workdir !== undefined && !isValidPosixWorkdir(content.workdir)) {
    return invalid("workdir must be an absolute POSIX path");
  }
  const network = parseNetworkPolicy(content.network);
  if (!network.ok) return network;

  let slots: SecretSlotSpec[] | undefined;
  if (content.secretSlots !== undefined) {
    if (!Array.isArray(content.secretSlots)) return invalid("secretSlots must be a list");
    slots = [];
    for (const raw of content.secretSlots) {
      const parsed = parseSecretSlot(raw);
      if (!parsed.ok) return parsed;
      slots.push(parsed.value);
    }
    if (!unique(slots, s => s.name)) return invalid("secret slot names must be unique");
    if (!unique(slots, s => s.envVar)) return invalid("secret slot envVar names must be unique");
  }

  return ok({
    format: "grounds.oci/v1",
    image: content.image,
    ...(content.imageDigest !== undefined ? { imageDigest: content.imageDigest } : {}),
    ...(content.cpus !== undefined ? { cpus: content.cpus as number } : {}),
    ...(content.memoryMib !== undefined ? { memoryMib: content.memoryMib as number } : {}),
    ...(content.workdir !== undefined ? { workdir: content.workdir } : {}),
    network: network.value,
    ...(slots && slots.length > 0 ? { secretSlots: slots } : {}),
  });
}

export function parseHostEnvironmentContent(content: unknown): Result<HostEnvironmentContent> {
  if (!isObject(content)) return invalid("host environment content must be an object");
  if (content.format !== "grounds.host/v1") return invalid('host environment format must be "grounds.host/v1"');
  const allowedKeys = new Set(["format", "workdir", "inheritEnv"]);
  for (const key of Object.keys(content)) {
    if (!allowedKeys.has(key)) return invalid(`unknown host environment field "${key}"`);
  }
  const { workdir, inheritEnv } = content;
  if (workdir !== undefined && !isText(workdir, 1024)) {
    return invalid("host environment workdir must be a non-empty path");
  }
  let parsedInherit: string[] | undefined;
  if (inheritEnv !== undefined) {
    if (!Array.isArray(inheritEnv) || !inheritEnv.every(v => typeof v === "string" && ENV_VAR_RE.test(v))) {
      return invalid("host environment inheritEnv must be a list of valid environment variable names");
    }
    if (!unique(inheritEnv, v => v)) return invalid("host environment inheritEnv names must be unique");
    parsedInherit = [...inheritEnv];
  }
  return ok({
    format: "grounds.host/v1",
    ...(workdir !== undefined ? { workdir } : {}),
    ...(parsedInherit !== undefined ? { inheritEnv: parsedInherit } : {}),
  });
}

export function parseEnvironmentContent(content: unknown): Result<AnyEnvironmentContent> {
  if (!isObject(content)) return invalid("environment content must be an object");
  if (content.format === "grounds.oci/v1") return parseOciEnvironmentContent(content);
  if (content.format === "grounds.host/v1") return parseHostEnvironmentContent(content);
  if (content.format === "grounds.devcontainer/v1") {
    if (!isText(content.config, 1024 * 1024) || !isDigest(content.imageDigest)) {
      return invalid("devcontainer environment requires config and imageDigest");
    }
    if (content.lockfile !== null && content.lockfile !== undefined && !isText(content.lockfile, 1024 * 1024)) {
      return invalid("devcontainer lockfile must be text or null");
    }
    if (content.lockfileDigest !== null && content.lockfileDigest !== undefined && !isDigest(content.lockfileDigest)) {
      return invalid("devcontainer lockfileDigest must be a digest or null");
    }
    return ok(content as unknown as DevcontainerEnvironmentContent);
  }
  return invalid('environment format must be "grounds.oci/v1", "grounds.host/v1" or "grounds.devcontainer/v1"');
}
