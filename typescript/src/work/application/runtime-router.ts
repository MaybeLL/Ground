import type { AnyEnvironmentContent, IsolationLevel, RuntimeBackend } from "../domain/index.js";
import type { RuntimePolicy, SandboxRuntimeV2 } from "../ports/index.js";
import { fail, succeed, type Outcome } from "./outcome.js";

export interface RuntimeProbeResult {
  readonly available: boolean;
  readonly reason?: string;
}

export interface RuntimeCandidate {
  readonly backend: RuntimeBackend;
  readonly runtime: SandboxRuntimeV2;
  probe(): Promise<RuntimeProbeResult>;
}

export interface RuntimeSelection {
  readonly backend: RuntimeBackend;
  readonly isolation: IsolationLevel;
  /** Set whenever `auto` explicitly fell back from Microsandbox to Docker. */
  readonly fallbackFrom?: { readonly backend: RuntimeBackend; readonly reason: string };
  readonly runtime: SandboxRuntimeV2;
}

export interface RouteRequest {
  readonly policy: RuntimePolicy;
  readonly environment: AnyEnvironmentContent;
  /** True when the environment declares secretSlots or launch supplies resolved secrets. */
  readonly requiresSecretProxy?: boolean;
}

/**
 * Pure application policy for routing a task/grading environment to a `SandboxRuntimeV2`
 * backend (ADR 0005 Section 5.1).
 *
 * Guarantees:
 * - `grounds.devcontainer/v1` routes exclusively to Docker (never Microsandbox).
 * - `policy === "microsandbox"` enforces hardware microVM isolation without fallback.
 * - `policy === "auto"` prefers Microsandbox for `grounds.oci/v1`; when unavailable,
 *   explicitly falls back to Docker ONLY if all security guarantees (secret proxy,
 *   domain allowlist) are still satisfied, and explicitly tags `isolation: "shared-kernel"`
 *   plus `fallbackFrom`.
 */
export class RuntimeRouter {
  private readonly byBackend: Partial<Record<RuntimeBackend, RuntimeCandidate>>;

  constructor(candidates: readonly RuntimeCandidate[]) {
    this.byBackend = {};
    for (const candidate of candidates) {
      this.byBackend[candidate.backend] = candidate;
    }
  }

  /**
   * Look up a registered `SandboxRuntimeV2` backend directly (e.g. for sandbox lifecycle
   * pause/release on an already-provisioned sandbox) without fabricating a dummy environment.
   */
  async getRuntime(backend: RuntimeBackend): Promise<Outcome<SandboxRuntimeV2>> {
    const candidate = this.byBackend[backend];
    if (!candidate) return fail("unavailable", `${backend} runtime driver is not configured`);
    const probe = await candidate.probe();
    if (!probe.available) return fail("unavailable", probe.reason ?? `${backend} runtime is unavailable`);
    return succeed(candidate.runtime);
  }

  async select(request: RouteRequest): Promise<Outcome<RuntimeSelection>> {
    const { policy, environment } = request;
    const needsSecretProxy =
      Boolean(request.requiresSecretProxy) ||
      (environment.format === "grounds.oci/v1" && (environment.secretSlots?.length ?? 0) > 0);
    const needsAllowlist = environment.format === "grounds.oci/v1" && environment.network.mode === "allowlist";
    const needsDisabledNetwork = environment.format === "grounds.oci/v1" && environment.network.mode === "disabled";

    // 1. Host environments (`grounds.host/v1`) route exclusively to the explicit host backend.
    if (environment.format === "grounds.host/v1") {
      if (policy === "microsandbox" || policy === "docker") {
        return fail("unsupported", `${policy} does not support grounds.host/v1; select host or auto`);
      }
      return this.selectSingle("host", { needsSecretProxy: false, needsAllowlist: false, needsDevcontainer: false });
    }

    // 2. devcontainer.json environments require Docker (with devcontainer capability).
    if (environment.format === "grounds.devcontainer/v1") {
      if (policy === "microsandbox" || policy === "host") {
        return fail("unsupported", `${policy} does not support grounds.devcontainer/v1; select docker or auto`);
      }
      return this.selectSingle("docker", { needsSecretProxy, needsAllowlist, needsDevcontainer: true });
    }

    // 3. Explicit backend pins never silently fall back.
    if (policy === "microsandbox") {
      return this.selectSingle("microsandbox", { needsSecretProxy, needsAllowlist, needsDevcontainer: false });
    }
    if (policy === "docker") {
      return this.selectSingle("docker", { needsSecretProxy, needsAllowlist, needsDevcontainer: false });
    }
    if (policy === "host") {
      if (needsSecretProxy || needsAllowlist || needsDisabledNetwork) {
        return fail(
          "unsupported",
          "host runtime cannot enforce OCI secret proxy, network allowlist, or disabled network isolation; use microsandbox or docker",
        );
      }
      return this.selectSingle("host", { needsSecretProxy: false, needsAllowlist: false, needsDevcontainer: false });
    }

    // 4. `auto` for `grounds.oci/v1`: prefer Microsandbox, allow honest fallback to Docker.
    const msbCandidate = this.byBackend.microsandbox;
    let msbReason = "microsandbox driver is not registered";
    if (msbCandidate) {
      const probe = await msbCandidate.probe();
      if (probe.available) {
        const desc = await msbCandidate.runtime.describe();
        return succeed({
          backend: "microsandbox",
          isolation: desc.capabilities.isolation,
          runtime: msbCandidate.runtime,
        });
      }
      msbReason = probe.reason ?? "microsandbox is unavailable on this host";
    }

    const dockerCandidate = this.byBackend.docker;
    if (!dockerCandidate) {
      return fail("unavailable", `microsandbox is unavailable (${msbReason}) and no docker fallback is configured`);
    }
    const dockerProbe = await dockerCandidate.probe();
    if (!dockerProbe.available) {
      return fail(
        "unavailable",
        `neither microsandbox (${msbReason}) nor docker (${dockerProbe.reason ?? "unavailable"}) is available`,
      );
    }
    const dockerDesc = await dockerCandidate.runtime.describe();
    if (needsSecretProxy && !dockerDesc.capabilities.supportsSecretProxy) {
      return fail(
        "unsupported",
        `microsandbox is unavailable (${msbReason}) and docker fallback cannot protect secretSlots via a host TLS proxy`,
      );
    }
    if (needsAllowlist) {
      return fail(
        "unsupported",
        `microsandbox is unavailable (${msbReason}) and docker fallback cannot enforce domain-level network allowlists`,
      );
    }
    return succeed({
      backend: "docker",
      isolation: dockerDesc.capabilities.isolation,
      fallbackFrom: { backend: "microsandbox", reason: msbReason },
      runtime: dockerCandidate.runtime,
    });
  }

  private async selectSingle(
    backend: RuntimeBackend,
    reqs: { needsSecretProxy: boolean; needsAllowlist: boolean; needsDevcontainer: boolean },
  ): Promise<Outcome<RuntimeSelection>> {
    const candidate = this.byBackend[backend];
    if (!candidate) {
      return fail("unavailable", `${backend} runtime driver is not configured`);
    }
    const probe = await candidate.probe();
    if (!probe.available) {
      return fail("unavailable", probe.reason ?? `${backend} runtime is unavailable`);
    }
    const desc = await candidate.runtime.describe();
    if (reqs.needsDevcontainer && !desc.capabilities.supportsDevcontainer) {
      return fail(
        "unsupported",
        `${backend} SandboxRuntimeV2 adapter does not execute grounds.devcontainer/v1; devcontainer environments run via legacy DevcontainerRuntime`,
      );
    }
    if (reqs.needsSecretProxy && !desc.capabilities.supportsSecretProxy) {
      return fail("unsupported", `${backend} runtime cannot protect secrets via a host TLS proxy`);
    }
    if (reqs.needsAllowlist && backend === "docker") {
      return fail("unsupported", "docker runtime cannot enforce domain-level network allowlists");
    }
    return succeed({
      backend,
      isolation: desc.capabilities.isolation,
      runtime: candidate.runtime,
    });
  }
}
