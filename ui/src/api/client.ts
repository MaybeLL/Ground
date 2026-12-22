import type {
  ApiResponse,
  ArtifactFileResponse,
  AssetsResponse,
  BatchInspectResponse,
  BatchOverviewItem,
  CancelGradingResponse,
  CheckOutputResponse,
  DeliveryProofResponse,
  ExperimentComparisonReport,
  ExperimentListResponse,
  HealthResponse,
  ImportSuiteResult,
  LaunchPiJudgeGateRequest,
  LaunchPiJudgeGateResponse,
  OverviewResponse,
  ReconcileGradingResponse,
  RunDetailView,
  RunGitDiffResponse,
  SuiteListResponse,
  SuiteRevisionResponse,
  WorkListItem,
  WorkViewResponse,
} from "./types";

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  let parsed: ApiResponse<T> | null = null;
  try {
    parsed = (await res.json()) as ApiResponse<T>;
  } catch {
    throw new ApiClientError(res.status, "invalid-response", `Server returned HTTP ${res.status}`);
  }

  if (!res.ok || !parsed || !parsed.ok) {
    const code = parsed && !parsed.ok ? parsed.error.code : "http-error";
    const message = parsed && !parsed.ok ? parsed.error.message : `Request failed with HTTP ${res.status}`;
    throw new ApiClientError(res.status, code, message);
  }

  return parsed.data;
}

export const api = {
  health: () => request<HealthResponse>("/api/health"),
  overview: (limit = 40) => request<OverviewResponse>(`/api/overview?limit=${limit}`),
  assets: () => request<AssetsResponse>("/api/assets"),

  // Runtime routing probe & asset publishers
  selectRuntime: (payload: {
    environmentId: string;
    revisionSeq: number;
    policy?: "auto" | "microsandbox" | "docker" | "host";
  }) =>
    request<{
      backend: string;
      isolation: string;
      fallbackFrom?: string;
      reason?: string;
    }>("/api/runtime/select", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  publishOciEnvironment: (payload: {
    name: string;
    image: string;
    cpus?: number;
    memoryMib?: number;
    workdir?: string;
    network?: { mode: "disabled" | "default" | "allowlist"; allowlist?: string[] };
  }) =>
    request<{ environmentId: string; revisionId: string; seq: number }>("/api/environments/oci", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  publishHostEnvironment: (payload: { name: string; workdir?: string; inheritEnv?: string[] }) =>
    request<{ environmentId: string; revisionId: string; seq: number }>("/api/environments/host", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  publishAgent: (payload: { name: string; provider: "pi" | "codex" | "claude-code"; model?: string }) =>
    request<{ agentId: string; revisionId: string; seq: number }>("/api/agents", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  publishPiJudge: (payload: {
    name: string;
    rubric: string;
    scale: { form: "category"; categories: string[] } | { form: "numeric"; min: number; max: number };
    isolation?: "text-no-tools" | "container" | "auto";
    includeTrace?: "none" | "events" | "raw";
    provider?: string;
    model?: string;
  }) =>
    request<{ graderId: string; revisionId: string; seq: number }>("/api/graders/pi-judge", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  quickRun: (payload: {
    title: string;
    kind: "working" | "coding";
    criteria?: string[];
    context?: string;
    policy?: "auto" | "microsandbox" | "docker" | "host";
    host?: boolean;
    environmentId?: string;
    image?: string;
    agentId?: string;
    provider?: "pi" | "codex" | "claude-code";
    model?: string;
    capture?: "final-message" | "files";
    repo?: string;
  }) =>
    request<{
      workId?: string;
      runId: string;
      status?: string;
      backend?: string;
      isolation?: string;
    }>("/api/quick-run", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Suites
  listSuites: () => request<SuiteListResponse>("/api/suites"),
  showSuiteRevision: (suiteId: string, seq: number) =>
    request<SuiteRevisionResponse>(`/api/suites/${encodeURIComponent(suiteId)}/revisions/${seq}`),
  importSuite: (payload: {
    content: string;
    formatHint?: "yaml" | "json";
    name?: string;
    suiteId?: string;
    expectedSeq?: number;
  }) =>
    request<ImportSuiteResult>("/api/suites/import", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Experiments & Batches
  listExperiments: () => request<ExperimentListResponse>("/api/experiments"),
  defineExperiment: (payload: {
    name: string;
    suiteId: string;
    seq: number;
    agentId: string;
    agentRevisionId: string;
    repositoryPath?: string;
  }) =>
    request<{ experimentId: string; digest: string; caseCount: number }>("/api/experiments", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  launchExperiment: (experimentId: string, payload: { repeatCount?: number; taskConcurrency?: number }) =>
    request<{ experimentId: string; batchId: string; memberCount: number }>(
      `/api/experiments/${encodeURIComponent(experimentId)}/launch`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  listBatches: () => request<readonly BatchOverviewItem[]>("/api/batches"),
  inspectBatch: (batchId: string) =>
    request<BatchInspectResponse>(`/api/batches/${encodeURIComponent(batchId)}`),
  cancelBatch: (batchId: string) =>
    request<unknown>(`/api/batches/${encodeURIComponent(batchId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  resumeBatch: (batchId: string) =>
    request<unknown>(`/api/batches/${encodeURIComponent(batchId)}/resume`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  regradeMember: (batchId: string, member: string, binding: string) =>
    request<unknown>(`/api/batches/${encodeURIComponent(batchId)}/regrade`, {
      method: "POST",
      body: JSON.stringify({ member, binding }),
    }),

  // Cross-Batch Comparison
  compareBatches: (batchIds: readonly string[]) => {
    const params = new URLSearchParams();
    params.set("batches", batchIds.join(","));
    return request<ExperimentComparisonReport>(`/api/compare?${params.toString()}`);
  },

  // Works, Runs, Diffs, Artifacts & Interventions
  listWorks: () => request<readonly WorkListItem[]>("/api/works"),
  getWork: (workId: string) => request<WorkViewResponse>(`/api/works/${encodeURIComponent(workId)}`),
  selectWorkHead: (workId: string, runId: string, expectedHead?: string) =>
    request<unknown>(`/api/works/${encodeURIComponent(workId)}/select-head`, {
      method: "POST",
      body: JSON.stringify({ runId, ...(expectedHead ? { expectedHead } : {}) }),
    }),
  closeWork: (workId: string) =>
    request<unknown>(`/api/works/${encodeURIComponent(workId)}/close`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  inspectRun: (runId: string) => request<RunDetailView>(`/api/runs/${encodeURIComponent(runId)}`),
  cancelRun: (runId: string, reason?: string) =>
    request<unknown>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  launchPiJudgeGate: (runId: string, body: LaunchPiJudgeGateRequest = {}) =>
    request<LaunchPiJudgeGateResponse>(`/api/runs/${encodeURIComponent(runId)}/gates/pi-judge`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  cancelGrading: (gradingId: string) =>
    request<CancelGradingResponse>(`/api/gradings/${encodeURIComponent(gradingId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  reconcileGrading: (gradingId: string) =>
    request<ReconcileGradingResponse>(`/api/gradings/${encodeURIComponent(gradingId)}/reconcile`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  getCheckOutput: (gradingId: string, checkId: string, stream: "stdout" | "stderr" = "stdout") => {
    const params = new URLSearchParams({ stream });
    return request<CheckOutputResponse>(
      `/api/gradings/${encodeURIComponent(gradingId)}/checks/${encodeURIComponent(checkId)}/output?${params.toString()}`,
    );
  },
  getRunProof: (runId: string, opts?: { format?: "json" | "md"; repo?: string }) => {
    const params = new URLSearchParams();
    if (opts?.format) params.set("format", opts.format);
    if (opts?.repo) params.set("repo", opts.repo);
    const qs = params.toString();
    return request<DeliveryProofResponse>(`/api/runs/${encodeURIComponent(runId)}/proof${qs ? `?${qs}` : ""}`);
  },
  getRunDiff: (runId: string) => request<RunGitDiffResponse>(`/api/runs/${encodeURIComponent(runId)}/diff`),
  readArtifactFile: (runId: string, artifactId: string, filePath: string) => {
    const params = new URLSearchParams({ path: filePath });
    return request<ArtifactFileResponse>(
      `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/file?${params.toString()}`,
    );
  },
  steerRun: (runId: string, payload: { instruction: string; actor?: string; jobId?: string }) =>
    request<{ interventionId: string; autonomy: string; stoppedJobId?: string }>(
      `/api/runs/${encodeURIComponent(runId)}/steer`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  logsStreamUrl: (runId: string, opts?: { jobId?: string; fromCursor?: string; follow?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.jobId) params.set("jobId", opts.jobId);
    if (opts?.fromCursor) params.set("fromCursor", opts.fromCursor);
    if (opts?.follow === false) params.set("follow", "false");
    const qs = params.toString();
    return `/api/runs/${encodeURIComponent(runId)}/logs/stream${qs ? `?${qs}` : ""}`;
  },

  shellWsUrl: (runId: string, opts?: { cols?: number; rows?: number; actor?: string }) => {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams();
    if (opts?.cols) params.set("cols", String(opts.cols));
    if (opts?.rows) params.set("rows", String(opts.rows));
    params.set("actor", opts?.actor ?? "web-ui");
    return `${proto}//${window.location.host}/ws/runs/${encodeURIComponent(runId)}/shell?${params.toString()}`;
  },
};
