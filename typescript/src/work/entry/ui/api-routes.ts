// REST JSON and SSE API router for `grounds ui` (ADR 0011).
// Pure thin entry shell: delegates every read and write exclusively to `WorkApplication`
// and `driver` workflows (`QuickRunWorkflow`, `SandboxV2TaskRunner`, `PiJudgeGateDriver`), never touching SQL.
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { DomainError } from "../../../errors.js";
import { newUUIDv7 } from "../../../identity.js";
import type { SQLStore } from "../../../sql-store.js";
import {
  interventionKinds,
  type InterventionKind,
  type JsonValue,
  type NetworkPolicySpec,
  type RuntimePolicy,
  type SecretSlotSpec,
} from "../../domain/index.js";
import type { Outcome, WorkApplication } from "../../application/index.js";
import { renderDeliveryProofMarkdown, type DeliveryProofService } from "../../application/delivery-proof.js";
import type { JudgeIsolationMode, PiSourcePolicy, TraceInclusion } from "../../application/rule-definitions.js";
import type { PiJudgeGateDriver } from "../../driver/pi-judge-gate.js";
import type { QuickRunWorkflow } from "../../driver/quick-run.js";
import type { SandboxV2TaskRunner } from "../../driver/sandbox-v2-task-runner.js";
import { parseSuiteImportText } from "../suite-import.js";
import { loadRunGitDiff } from "./git-diff.js";

export interface WorkbenchApp extends WorkApplication {
  readonly v2Driver: SandboxV2TaskRunner;
  readonly quickRun: QuickRunWorkflow;
  readonly gateDriver?: PiJudgeGateDriver;
  readonly proof?: DeliveryProofService;
}

export interface ApiRouterDeps {
  readonly app: WorkbenchApp;
  readonly store: SQLStore;
  readonly cwd: string;
}

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;

const OUTCOME_STATUS: Record<string, number> = {
  invalid: 400,
  unsupported: 400,
  forbidden: 403,
  "not-found": 404,
  conflict: 409,
  stale: 409,
  "request-conflict": 409,
  unavailable: 503,
};

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function sendOk(res: ServerResponse, data: unknown, status = 200): void {
  sendJson(res, status, { ok: true, data });
}

export function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { ok: false, error: { code, message } });
}

function sendOutcome<T>(res: ServerResponse, outcome: Outcome<T>, successStatus = 200): void {
  if (outcome.ok) {
    sendOk(res, outcome.value, successStatus);
    return;
  }
  const status = OUTCOME_STATUS[outcome.error.code] ?? 400;
  sendError(res, status, outcome.error.code, outcome.error.message);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new DomainError("VALIDATION_ERROR", `request body exceeds ${MAX_JSON_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError("VALIDATION_ERROR", "request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DomainError("VALIDATION_ERROR", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);
const reqId = (body: Record<string, unknown>): string => str(body.requestId) ?? newUUIDv7();

function matchPath(pathname: string, pattern: string): Record<string, string> | null {
  const pParts = pathname.split("/").filter(Boolean);
  const tParts = pattern.split("/").filter(Boolean);
  if (pParts.length !== tParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < tParts.length; i++) {
    const t = tParts[i]!;
    const p = pParts[i]!;
    if (t.startsWith(":")) {
      params[t.slice(1)] = decodeURIComponent(p);
    } else if (t !== p) {
      return null;
    }
  }
  return params;
}

/**
 * Handle an authenticated `/api/*` request. Returns `true` if the path was matched.
 */
export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ApiRouterDeps,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/")) return false;

  try {
    // ---- Health & Diagnostics ---------------------------------------------
    if (method === "GET" && pathname === "/api/health") {
      const [inspected, runtimes] = await Promise.all([
        deps.store.inspectIntegrity(),
        deps.app.workbench.runtimeStatus(),
      ]);
      sendOk(res, {
        ledger: inspected.metadata,
        integrity: inspected.report,
        runtimes,
        cwd: deps.cwd,
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/overview") {
      const limit = Number(url.searchParams.get("limit") ?? "40");
      sendOutcome(res, await deps.app.workbench.overview(Number.isFinite(limit) && limit > 0 ? limit : 40));
      return true;
    }

    if (method === "GET" && pathname === "/api/assets") {
      sendOutcome(res, await deps.app.workbench.listAssets());
      return true;
    }

    if (method === "POST" && pathname === "/api/runtime/select") {
      const body = await readJsonBody(req);
      const environmentId = str(body.environmentId);
      const revisionSeq = num(body.revisionSeq);
      const policy = (str(body.policy) ?? "auto") as RuntimePolicy;
      if (!environmentId || !revisionSeq) {
        sendError(res, 400, "invalid", "environmentId and positive revisionSeq are required");
        return true;
      }
      sendOutcome(res, await deps.app.environments.selectRuntime({ environmentId, revisionSeq, policy }));
      return true;
    }

    // ---- Assets Publishing (Environments / Agents / Graders) --------------
    if (method === "POST" && pathname === "/api/environments/oci") {
      const body = await readJsonBody(req);
      const name = str(body.name);
      const image = str(body.image);
      if (!name || !image) {
        sendError(res, 400, "invalid", "name and image are required");
        return true;
      }
      sendOutcome(res, await deps.app.environments.publishOci({
        requestId: reqId(body),
        name,
        image,
        ...(str(body.imageDigest) ? { imageDigest: str(body.imageDigest)! } : {}),
        ...(num(body.cpus) !== undefined ? { cpus: num(body.cpus)! } : {}),
        ...(num(body.memoryMib) !== undefined ? { memoryMib: num(body.memoryMib)! } : {}),
        ...(str(body.workdir) ? { workdir: str(body.workdir)! } : {}),
        ...(body.network ? { network: body.network as NetworkPolicySpec } : {}),
        ...(Array.isArray(body.secretSlots) ? { secretSlots: body.secretSlots as SecretSlotSpec[] } : {}),
        ...(str(body.definitionId) ? { definitionId: str(body.definitionId)! } : {}),
        expectedSeq: num(body.expectedSeq) ?? 0,
      }), 201);
      return true;
    }

    if (method === "POST" && pathname === "/api/environments/host") {
      const body = await readJsonBody(req);
      const name = str(body.name);
      if (!name) {
        sendError(res, 400, "invalid", "name is required");
        return true;
      }
      sendOutcome(res, await deps.app.environments.publishHost({
        requestId: reqId(body),
        name,
        ...(str(body.workdir) ? { workdir: resolve(deps.cwd, str(body.workdir)!) } : {}),
        ...(Array.isArray(body.inheritEnv) ? { inheritEnv: body.inheritEnv.map(String) } : {}),
        ...(str(body.definitionId) ? { definitionId: str(body.definitionId)! } : {}),
        expectedSeq: num(body.expectedSeq) ?? 0,
      }), 201);
      return true;
    }

    if (method === "POST" && pathname === "/api/agents") {
      const body = await readJsonBody(req);
      const name = str(body.name);
      const provider = str(body.provider);
      if (!name || (provider !== "codex" && provider !== "claude-code" && provider !== "pi")) {
        sendError(res, 400, "invalid", "name and provider (codex | claude-code | pi) are required");
        return true;
      }
      sendOutcome(res, await deps.app.agents.publish({
        requestId: reqId(body),
        name,
        provider,
        ...(str(body.model) ? { model: str(body.model)! } : {}),
        ...(str(body.definitionId) ? { definitionId: str(body.definitionId)! } : {}),
        expectedSeq: num(body.expectedSeq) ?? 0,
      }), 201);
      return true;
    }

    if (method === "POST" && pathname === "/api/graders/pi-judge") {
      const body = await readJsonBody(req);
      const name = str(body.name);
      const rubric = str(body.rubric);
      if (!name || !rubric || !body.scale) {
        sendError(res, 400, "invalid", "name, rubric, and scale are required");
        return true;
      }
      sendOutcome(res, await deps.app.rules.publishBuiltinPiJudge({
        requestId: reqId(body),
        name,
        rubric,
        scale: body.scale as JsonValue,
        ...(str(body.isolation) ? { isolation: str(body.isolation) as JudgeIsolationMode } : {}),
        ...(str(body.includeTrace) ? { includeTrace: str(body.includeTrace) as TraceInclusion } : {}),
        ...(str(body.piSource) ? { piSource: str(body.piSource) as PiSourcePolicy } : {}),
        ...(str(body.provider) ? { provider: str(body.provider)! } : {}),
        ...(str(body.model) ? { model: str(body.model)! } : {}),
        ...(str(body.environmentId) ? { environmentId: str(body.environmentId)! } : {}),
        ...(str(body.environmentRevisionId) ? { environmentRevisionId: str(body.environmentRevisionId)! } : {}),
        ...(str(body.graderId) ? { graderId: str(body.graderId)! } : {}),
        expectedSeq: num(body.expectedSeq) ?? 0,
      }), 201);
      return true;
    }

    // ---- Tasks & Works ----------------------------------------------------
    if (method === "GET" && pathname === "/api/tasks") {
      sendOutcome(res, await deps.app.tasks.listTasks());
      return true;
    }

    if (method === "POST" && pathname === "/api/tasks") {
      const body = await readJsonBody(req);
      const summary = str(body.title) ?? str(body.summary);
      const rawCriteria = Array.isArray(body.criteria) ? body.criteria : [];
      if (!summary) {
        sendError(res, 400, "invalid", "title is required");
        return true;
      }
      const criteria = rawCriteria.map(c =>
        typeof c === "string"
          ? { statement: c }
          : { ...(str((c as Record<string, unknown>)?.id) ? { id: str((c as Record<string, unknown>).id)! } : {}), statement: String((c as Record<string, unknown>)?.statement ?? "") },
      );
      sendOutcome(res, await deps.app.tasks.createTask({
        requestId: reqId(body),
        ...(str(body.name) ? { name: str(body.name)! } : {}),
        ...(body.kind === "coding" || body.kind === "working" ? { kind: body.kind } : {}),
        summary,
        criteria,
        ...(str(body.context) ? { context: str(body.context)! } : {}),
        ...(str(body.environmentDefinitionId) ? { environmentDefinitionId: str(body.environmentDefinitionId)! } : {}),
        ...(Array.isArray(body.outputs) ? { outputs: body.outputs as { key: string; required: boolean; capture?: "final-message" | "files" }[] } : {}),
        ...(body.repository && typeof body.repository === "object"
          ? { repository: body.repository as { remote: string; baseline: string } }
          : {}),
      }), 201);
      return true;
    }

    if (method === "GET" && pathname === "/api/works") {
      sendOutcome(res, await deps.app.workbench.listWorks());
      return true;
    }

    let params: Record<string, string> | null;
    if (method === "GET" && (params = matchPath(pathname, "/api/works/:workId"))) {
      sendOutcome(res, await deps.app.exec.getWork(params.workId!));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/works/:workId/select-head"))) {
      const body = await readJsonBody(req);
      const runId = str(body.runId);
      if (!runId) {
        sendError(res, 400, "invalid", "runId is required");
        return true;
      }
      sendOutcome(res, await deps.app.exec.selectHead({
        requestId: reqId(body),
        workId: params.workId!,
        runId,
        ...(str(body.expectedHead) ? { expectedHead: str(body.expectedHead)! } : {}),
      }));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/works/:workId/close"))) {
      const body = await readJsonBody(req);
      sendOutcome(res, await deps.app.exec.closeWork({
        requestId: reqId(body),
        workId: params.workId!,
      }));
      return true;
    }

    // ---- Quick Run --------------------------------------------------------
    if (method === "POST" && pathname === "/api/quick-run") {
      const body = await readJsonBody(req);
      const title = str(body.title);
      if (!title) {
        sendError(res, 400, "invalid", "title is required");
        return true;
      }
      const kind = body.kind === "coding" ? "coding" : "working";
      const useHost = body.host === true || body.policy === "host";
      const policy = (str(body.policy) ?? (useHost ? "host" : "auto")) as RuntimePolicy;
      if (!["auto", "microsandbox", "docker", "host"].includes(policy)) {
        sendError(res, 400, "invalid", "policy must be auto, microsandbox, docker or host");
        return true;
      }
      const provider = str(body.provider) as "pi" | "claude-code" | "codex" | undefined;
      if (provider && !["pi", "claude-code", "codex"].includes(provider)) {
        sendError(res, 400, "invalid", "provider must be pi, claude-code or codex");
        return true;
      }
      const criteria = Array.isArray(body.criteria)
        ? body.criteria.map(c => (typeof c === "string" ? { statement: c } : { statement: String((c as { statement?: unknown })?.statement ?? "") }))
        : undefined;
      sendOutcome(res, await deps.app.quickRun.run({
        requestId: reqId(body),
        title,
        kind,
        ...(criteria ? { criteria } : {}),
        ...(str(body.context) ? { context: str(body.context)! } : {}),
        ...(body.repository && typeof body.repository === "object"
          ? { repository: body.repository as { remote: string; baseline: string } }
          : {}),
        repositoryPath: resolve(deps.cwd, str(body.repo) ?? "."),
        policy,
        useHost,
        ...(str(body.environmentId) ? { environmentId: str(body.environmentId)! } : {}),
        ...(str(body.image) ? { image: str(body.image)! } : {}),
        ...(str(body.agentId) ? { agentId: str(body.agentId)! } : {}),
        ...(str(body.agentRevisionId) ? { agentRevisionId: str(body.agentRevisionId)! } : {}),
        ...(provider ? { provider } : {}),
        ...(str(body.model) ? { model: str(body.model)! } : {}),
        ...(body.capture === "files" || body.capture === "final-message" ? { capture: body.capture } : {}),
        ...(num(body.timeoutMs) !== undefined ? { timeoutMs: num(body.timeoutMs)! } : {}),
        ...(str(body.workspaceHostDir) ? { workspaceHostDir: resolve(deps.cwd, str(body.workspaceHostDir)!) } : {}),
        defaultHostWorkdir: deps.cwd,
      }), 201);
      return true;
    }

    // ---- Runs, Artifacts, Interventions & Read-only Log SSE ---------------
    if (method === "GET" && (params = matchPath(pathname, "/api/runs/:runId"))) {
      sendOutcome(res, await deps.app.workbench.inspectRunDetail(params.runId!));
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/runs/:runId/proof"))) {
      if (!deps.app.proof) {
        sendError(res, 503, "unavailable", "delivery proof service is not configured");
        return true;
      }
      const format = url.searchParams.get("format") ?? "json";
      if (format !== "json" && format !== "md") {
        sendError(res, 400, "invalid", "format must be json or md");
        return true;
      }
      const repoParam = url.searchParams.get("repo");
      const repositoryPath = repoParam ? resolve(deps.cwd, repoParam) : undefined;
      const built = await deps.app.proof.build({
        runId: params.runId!,
        ...(repositoryPath ? { repositoryPath } : {}),
      });
      if (!built.ok) {
        sendOutcome(res, built);
        return true;
      }
      const markdown = renderDeliveryProofMarkdown(built.value);
      if (format === "md") {
        sendOk(res, { format: "md", markdown, proof: built.value });
      } else {
        sendOk(res, { proof: built.value, markdown });
      }
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/runs/:runId/cancel"))) {
      const body = await readJsonBody(req);
      sendOutcome(res, await deps.app.exec.cancel({
        requestId: reqId(body),
        runId: params.runId!,
        ...(str(body.reason) ? { reason: str(body.reason)! } : {}),
      }));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/runs/:runId/gates/pi-judge"))) {
      if (!deps.app.gateDriver) {
        sendError(res, 503, "unavailable", "pi-judge gate driver is not configured");
        return true;
      }
      const body = await readJsonBody(req);
      const graderId = str(body.graderId);
      const graderRevisionId = str(body.graderRevisionId);
      if ((graderId && !graderRevisionId) || (!graderId && graderRevisionId)) {
        sendError(res, 400, "invalid", "graderId and graderRevisionId must both be provided");
        return true;
      }
      const runtimePolicy = str(body.runtimePolicy);
      if (runtimePolicy && !["auto", "microsandbox", "docker"].includes(runtimePolicy)) {
        sendError(res, 400, "invalid", "runtimePolicy must be auto, microsandbox, or docker");
        return true;
      }
      const timeoutMs = num(body.timeoutMs);
      if (body.timeoutMs !== undefined && (timeoutMs === undefined || timeoutMs <= 0)) {
        sendError(res, 400, "invalid", "timeoutMs must be a positive integer");
        return true;
      }
      const repositoryPath = str(body.repositoryPath) ? resolve(deps.cwd, str(body.repositoryPath)!) : undefined;
      const grader = graderId && graderRevisionId
        ? { definitionId: graderId, revisionId: graderRevisionId }
        : ("builtin-pi-judge" as const);
      const outcome = await deps.app.gateDriver.launchAsync({
        requestId: reqId(body),
        taskRunId: params.runId!,
        grader,
        ...(runtimePolicy ? { runtimePolicy: runtimePolicy as RuntimePolicy } : {}),
        ...(repositoryPath ? { repositoryPath } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      sendOutcome(res, outcome, 202);
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/gradings/:gradingId/cancel"))) {
      const body = await readJsonBody(req);
      const input = { requestId: reqId(body), gradingId: params.gradingId! };
      sendOutcome(
        res,
        deps.app.gateDriver ? await deps.app.gateDriver.cancel(input) : await deps.app.grading.cancel(input),
      );
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/gradings/:gradingId/reconcile"))) {
      await readJsonBody(req);
      const input = { gradingId: params.gradingId! };
      sendOutcome(
        res,
        deps.app.gateDriver ? await deps.app.gateDriver.reconcile(input) : await deps.app.piJudge.reconcileStale(input),
      );
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/gradings/:gradingId/checks/:checkId/output"))) {
      const streamParam = url.searchParams.get("stream") ?? "stdout";
      if (streamParam !== "stdout" && streamParam !== "stderr") {
        sendError(res, 400, "invalid", "stream must be stdout or stderr");
        return true;
      }
      const maxBytesParam = url.searchParams.get("maxBytes");
      let maxBytes: number | undefined;
      if (maxBytesParam !== null && maxBytesParam !== "") {
        const parsed = Number(maxBytesParam);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          sendError(res, 400, "invalid", "maxBytes must be a non-negative integer");
          return true;
        }
        maxBytes = parsed;
      }
      sendOutcome(
        res,
        await deps.app.workbench.readCheckOutput({
          gradingId: params.gradingId!,
          checkId: params.checkId!,
          stream: streamParam,
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        }),
      );
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/runs/:runId/artifacts/:artifactId/file"))) {
      const filePath = url.searchParams.get("path");
      if (!filePath) {
        sendError(res, 400, "invalid", "query parameter ?path= is required");
        return true;
      }
      const fileRes = await deps.app.workbench.readArtifactFile(params.runId!, params.artifactId!, filePath);
      if (!fileRes.ok) {
        sendOutcome(res, fileRes);
        return true;
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(fileRes.value.bytes);
      sendOk(res, {
        artifactId: fileRes.value.artifactId,
        path: fileRes.value.path,
        digest: fileRes.value.digest,
        byteLength: fileRes.value.byteLength,
        text,
      });
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/runs/:runId/diff"))) {
      const detail = await deps.app.workbench.inspectRunDetail(params.runId!);
      if (!detail.ok) {
        sendOutcome(res, detail);
        return true;
      }
      const repoParam = url.searchParams.get("repo") ?? undefined;
      sendOutcome(res, await loadRunGitDiff(detail.value, deps.cwd, repoParam));
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/runs/:runId/interventions"))) {
      sendOutcome(res, await deps.app.intervention.inspect(params.runId!));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/runs/:runId/interventions"))) {
      const body = await readJsonBody(req);
      const kind = str(body.kind) as InterventionKind | undefined;
      if (!kind || !interventionKinds.includes(kind)) {
        sendError(res, 400, "invalid", `kind must be one of: ${interventionKinds.join(", ")}`);
        return true;
      }
      sendOutcome(res, await deps.app.intervention.begin({
        requestId: reqId(body),
        runId: params.runId!,
        kind,
        actor: str(body.actor) ?? "web-ui",
        ...(str(body.reason) ? { reason: str(body.reason)! } : {}),
      }), 201);
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/runs/:runId/interventions/:interventionId/end"))) {
      const body = await readJsonBody(req);
      sendOutcome(res, await deps.app.intervention.end({
        requestId: reqId(body),
        runId: params.runId!,
        interventionId: params.interventionId!,
      }));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/runs/:runId/steer"))) {
      const body = await readJsonBody(req);
      const instruction = str(body.instruction);
      if (!instruction) {
        sendError(res, 400, "invalid", "instruction is required");
        return true;
      }
      const jobId = str(body.jobId);
      const target = jobId ? await deps.app.workbench.resolveRuntimeTarget(params.runId!) : undefined;
      sendOutcome(res, await deps.app.intervention.steer({
        requestId: reqId(body),
        runId: params.runId!,
        actor: str(body.actor) ?? "web-ui",
        instruction,
        ...(jobId && target?.ok ? { activeJob: { runtime: target.value.runtime, jobId } } : {}),
      }));
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/runs/:runId/logs/stream"))) {
      const targetRes = await deps.app.workbench.resolveRuntimeTarget(params.runId!);
      if (!targetRes.ok) {
        sendOutcome(res, targetRes);
        return true;
      }
      const jobId = url.searchParams.get("jobId") ?? targetRes.value.jobId;
      if (!jobId) {
        sendError(res, 409, "conflict", "task run has no active or recorded jobId to stream");
        return true;
      }
      const fromCursor = url.searchParams.get("fromCursor") ?? undefined;
      const follow = url.searchParams.get("follow") !== "false";

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ runId: params.runId, jobId, readonly: true })}\n\n`);

      let closed = false;
      req.on("close", () => { closed = true; });
      const decoder = new TextDecoder();
      try {
        for await (const chunk of targetRes.value.runtime.streamLogs(
          targetRes.value.owner,
          targetRes.value.instanceId,
          jobId,
          { ...(fromCursor ? { fromCursor } : {}), follow },
        )) {
          if (closed) break;
          const payload = {
            cursor: chunk.cursor,
            timestamp: chunk.timestamp,
            source: chunk.source,
            text: decoder.decode(chunk.data),
          };
          res.write(`id: ${chunk.cursor}\nevent: log\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        if (!closed) {
          res.write(`event: end\ndata: ${JSON.stringify({ runId: params.runId, jobId })}\n\n`);
          res.end();
        }
      } catch (err) {
        if (!closed) {
          res.write(`event: error\ndata: ${JSON.stringify({ message: err instanceof Error ? err.message : String(err) })}\n\n`);
          res.end();
        }
      }
      return true;
    }

    // ---- Suites, Experiments, Batches & Comparison ------------------------
    if (method === "GET" && pathname === "/api/suites") {
      sendOutcome(res, await deps.app.suites.list());
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/suites/:suiteId/revisions/:seq"))) {
      const seq = Number(params.seq);
      if (!Number.isSafeInteger(seq) || seq < 1) {
        sendError(res, 400, "invalid", "seq must be a positive integer");
        return true;
      }
      sendOutcome(res, await deps.app.suites.show(params.suiteId!, seq));
      return true;
    }

    if (method === "POST" && pathname === "/api/suites/import") {
      const body = await readJsonBody(req);
      const text = str(body.content) ?? str(body.text);
      if (!text) {
        sendError(res, 400, "invalid", "content (YAML or JSON suite text) is required");
        return true;
      }
      const parsed = parseSuiteImportText({
        text,
        ...(body.formatHint === "json" || body.formatHint === "yaml" ? { formatHint: body.formatHint } : {}),
        baseDir: deps.cwd,
        requestId: reqId(body),
        ...(str(body.name) ? { nameOverride: str(body.name)! } : {}),
        ...(str(body.suiteId) ? { suiteId: str(body.suiteId)! } : {}),
        expectedSeq: num(body.expectedSeq) ?? 0,
      });
      sendOutcome(res, await deps.app.suites.importSuite(parsed), 201);
      return true;
    }

    if (method === "GET" && pathname === "/api/experiments") {
      sendOutcome(res, await deps.app.experiments.list());
      return true;
    }

    if (method === "POST" && pathname === "/api/experiments") {
      const body = await readJsonBody(req);
      const name = str(body.name);
      const suiteId = str(body.suiteId);
      const seq = num(body.seq);
      const agentId = str(body.agentId);
      const agentRevisionId = str(body.agentRevisionId);
      if (!name || !suiteId || !seq || !agentId || !agentRevisionId) {
        sendError(res, 400, "invalid", "name, suiteId, seq, agentId, and agentRevisionId are required");
        return true;
      }
      sendOutcome(res, await deps.app.experiments.define({
        requestId: reqId(body),
        name,
        suiteId,
        seq,
        agentId,
        agentRevisionId,
        repositoryPath: resolve(deps.cwd, str(body.repositoryPath) ?? "."),
      }), 201);
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/experiments/:experimentId/launch"))) {
      const body = await readJsonBody(req);
      sendOutcome(res, await deps.app.experiments.launch({
        requestId: reqId(body),
        experimentId: params.experimentId!,
        ...(num(body.repeatCount) !== undefined ? { repeatCount: num(body.repeatCount)! } : {}),
        ...(num(body.taskConcurrency) !== undefined ? { taskConcurrency: num(body.taskConcurrency)! } : {}),
      }), 201);
      return true;
    }

    if (method === "GET" && pathname === "/api/batches") {
      sendOutcome(res, await deps.app.workbench.listBatches());
      return true;
    }

    if (method === "GET" && (params = matchPath(pathname, "/api/batches/:batchId"))) {
      const member = url.searchParams.get("member") ?? undefined;
      sendOutcome<unknown>(res, await deps.app.experimentResults.inspect(params.batchId!, member));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/batches/:batchId/cancel"))) {
      const body = await readJsonBody(req);
      sendOutcome(res, await deps.app.members.cancel(params.batchId!, reqId(body)));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/batches/:batchId/resume"))) {
      const body = await readJsonBody(req);
      sendOutcome(res, await deps.app.members.resume(params.batchId!, reqId(body)));
      return true;
    }

    if (method === "POST" && (params = matchPath(pathname, "/api/batches/:batchId/regrade"))) {
      const body = await readJsonBody(req);
      const member = str(body.member);
      const binding = str(body.binding);
      if (!member || !binding) {
        sendError(res, 400, "invalid", "member and binding are required");
        return true;
      }
      sendOutcome<unknown>(res, await deps.app.members.measure(params.batchId!, member, binding, reqId(body)));
      return true;
    }

    if (method === "GET" && pathname === "/api/compare") {
      const rawBatches = [
        ...url.searchParams.getAll("batch"),
        ...(url.searchParams.get("batches")?.split(",").map(s => s.trim()).filter(Boolean) ?? []),
      ];
      if (rawBatches.length < 2) {
        sendError(res, 400, "invalid", "provide at least two batch IDs via ?batches=b1,b2");
        return true;
      }
      sendOutcome(res, await deps.app.experimentComparison.compare(rawBatches));
      return true;
    }

    sendError(res, 404, "not-found", `unknown API endpoint: ${method} ${pathname}`);
    return true;
  } catch (err) {
    if (err instanceof DomainError) {
      const status = err.code === "VALIDATION_ERROR" ? 400 : err.code === "NOT_FOUND" ? 404 : err.code === "AUTH_FAILED" ? 403 : 409;
      sendError(res, status, err.code, err.details?.reason ? String(err.details.reason) : err.message);
      return true;
    }
    sendError(res, 500, "internal", err instanceof Error ? err.message : String(err));
    return true;
  }
}
