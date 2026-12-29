import { commandList, type JudgeIsolationMode, type PiSourcePolicy, type TraceInclusion } from "../application/rule-definitions.js";
import { PiJudgeGateDriver } from "../driver/pi-judge-gate.js";
import type { QuickRunWorkflow } from "../driver/quick-run.js";
import type { SandboxV2TaskRunner } from "../driver/sandbox-v2-task-runner.js";
import { runCliContainerShell, type CliTerminalIO } from "./cli-shell.js";
import { loadSuiteImportFile } from "./suite-import.js";
// The `task`, `work` and `grade` command groups. Each action maps to one use
// case; results are plain objects the outer envelope wraps. The operation id of
// a call is the request identity, so repeating a call with the same
// `--operation-id` is safe.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DomainError, validation } from "../../errors.js";
import type { ParsedArgs } from "../../cli.js";
import { interventionKinds, isId, parseVerificationCommands, type CriterionVerdict, type Grade, type InterventionKind, type NetworkPolicySpec, type ProtocolStage, type RuntimePolicy, type SecretSlotSpec, type VerificationCommand } from "../domain/index.js";
import { renderDeliveryProofMarkdown, type Outcome, type WorkApplication } from "../application/index.js";

export const WORK_GROUPS = ["task", "work", "grade", "suite", "experiment"] as const;
export const WORK_WRITE_ACTIONS = new Set([
  "experiment:define", "experiment:launch", "experiment:resume", "experiment:cancel", "experiment:regrade",
  "grade:start-managed","grade:define-agent","grade:define-pi-judge","grade:run-pi-judge","grade:gate","grade:reconcile-pi-judge","grade:measure", "grade:resume-test","grade:resume-evaluator", "grade:define-test", "grade:define-rule", "suite:publish", "suite:import", "suite:measure",
  "work:resume-managed", "work:define-agent", "work:import-trace", "work:prepare-sandbox", "work:pause-sandbox", "work:release-sandbox", "work:build-environment", "work:define-environment", "work:define-oci-environment", "work:define-host-environment", "work:run-v2", "work:quick-run", "work:intervene", "work:end-intervention", "work:steer", "work:shell", "task:create", "task:revise",
  "work:save-artifact", "work:submit-artifacts", "work:start", "work:start-run", "work:continue", "work:branch", "work:select", "work:close", "work:register", "work:transcript", "work:deliver", "work:repair", "work:stop", "work:cancel",
  "grade:request", "grade:register", "grade:stage", "grade:command", "grade:submit", "grade:record", "grade:stop", "grade:cancel",
]);

const CODES: Record<string, ConstructorParameters<typeof DomainError>[0]> = {
  invalid: "VALIDATION_ERROR", conflict: "STATE_CONFLICT", forbidden: "AUTH_FAILED", unsupported: "VALIDATION_ERROR", "not-found": "NOT_FOUND",
  stale: "VERSION_CONFLICT", "request-conflict": "IDEMPOTENCY_CONFLICT", unavailable: "STORAGE_TRANSIENT",
};
const unwrap = <T>(outcome: Outcome<T>): T => {
  if (outcome.ok) return outcome.value;
  throw new DomainError(CODES[outcome.error.code] ?? "VALIDATION_ERROR", outcome.error.message, outcome.error.code === "unavailable");
};

const raw = (args: ParsedArgs, name: string): string | boolean | string[] | undefined => args.values[name];
const text = (args: ParsedArgs, name: string): string | undefined => { const v = raw(args, name); return typeof v === "string" ? v : Array.isArray(v) ? v[v.length - 1] : undefined; };
const need = (args: ParsedArgs, name: string): string => { const v = text(args, name); if (v === undefined || v === "") throw validation(name, "is required"); return v; };
const many = (args: ParsedArgs, name: string): string[] => { const v = raw(args, name); return Array.isArray(v) ? v : typeof v === "string" ? [v] : []; };
const flag = (args: ParsedArgs, name: string): boolean => raw(args, name) === true || raw(args, name) === "true";
const integer = (args: ParsedArgs, name: string): number => { const n = Number(need(args, name)); if (!Number.isSafeInteger(n) || n < 0) throw validation(name, "must be a non-negative integer"); return n; };
const requestId = (args: ParsedArgs): string => need(args, "operation-id");
const parseProvider = (args: ParsedArgs, fallback?: "codex" | "claude-code" | "pi"): "codex" | "claude-code" | "pi" => {
  const provider = fallback === undefined ? need(args, "provider") : (text(args, "provider") ?? fallback);
  if (provider !== "codex" && provider !== "claude-code" && provider !== "pi") {
    throw validation("provider", "expected codex, claude-code or pi");
  }
  return provider;
};
const parseRuntimePolicy = (args: ParsedArgs, opts: { allowHost: boolean; fallback?: RuntimePolicy }): RuntimePolicy | undefined => {
  const value = text(args, "runtime") ?? opts.fallback;
  if (value === undefined) return undefined;
  const valid = opts.allowHost
    ? value === "auto" || value === "microsandbox" || value === "docker" || value === "host"
    : value === "auto" || value === "microsandbox" || value === "docker";
  if (!valid) {
    throw validation("runtime", opts.allowHost ? "must be auto, microsandbox, docker or host" : "must be auto, microsandbox or docker");
  }
  return value as RuntimePolicy;
};
const taskOutputs = (args:ParsedArgs) => {
  const options = ["required-output","optional-output"] as const;
  const captureRaw = text(args, "capture");
  let capture: "final-message" | "files" | undefined;
  if (captureRaw !== undefined) {
    if (captureRaw !== "final-message" && captureRaw !== "files") throw validation("capture", "must be final-message or files");
    capture = captureRaw;
  }
  if (options.every(key=>raw(args,key) === undefined)) {
    return capture === "final-message" ? { outputs: [{ key: "answer", required: true, capture: "final-message" as const }] } : {};
  }
  return {outputs:options.flatMap(key=>{
    if (raw(args,key) !== undefined) need(args,key);
    return many(args,key).map(slot=>({key:slot,required:key === "required-output", ...(capture ? { capture } : {})}));
  })};
};
const taskMaterials = (args:ParsedArgs,deps:WorkEntryDependencies) => {
  if (raw(args,"materials") === undefined) return {};
  let entries;
  try {entries = JSON.parse(deps.readFile(need(args,"materials")));} catch {throw validation("materials","expected a JSON list");}
  if (!Array.isArray(entries)) throw validation("materials","expected a list of pinned Git repositories");
  return {materialRepositories:entries.map(item=>{
    if (!item || typeof item.name !== "string" || typeof item.repository !== "string" || !item.repository.trim() || typeof item.commit !== "string") throw validation("materials","expected name, repository and commit");
    return {name:item.name,repository:resolve(deps.cwd,item.repository),commit:item.commit};
  })};
};
const taskVerificationCommands = (args: ParsedArgs, deps: WorkEntryDependencies): { verificationCommands?: VerificationCommand[] } => {
  if (raw(args, "checks-file") === undefined) return {};
  let entries: unknown;
  try { entries = JSON.parse(deps.readFile(need(args, "checks-file"))); } catch { throw validation("checks-file", "expected a readable JSON list of verification commands"); }
  if (!Array.isArray(entries)) throw validation("checks-file", "expected a JSON list of verification commands");
  if (entries.length === 0) return { verificationCommands: [] };
  const parsed = parseVerificationCommands(entries);
  if (!parsed.ok) throw validation("checks-file", parsed.error.message);
  return { verificationCommands: parsed.value ?? [] };
};
const taskKind = (args: ParsedArgs): {kind?: "coding" | "working"} => {
  if (raw(args,"kind") === undefined) return {};
  const kind = need(args,"kind");
  if (kind !== "coding" && kind !== "working") throw validation("kind","must be coding or working");
  return {kind};
};
const mode = (args: ParsedArgs): "external" | "none" | "managed" => { const m = need(args, "mode"); if (m !== "external" && m !== "none" && m !== "managed") throw validation("mode", "must be external, none or managed"); return m; };
const archiveProtection = (args: ParsedArgs) => {
  const level = text(args, "protection"), evidence = text(args, "protection-evidence");
  if (level === undefined && evidence === undefined) return undefined;
  if (level !== "protected" && level !== "unprotected") throw validation("protection", "must be protected or unprotected with a policy evidence reference");
  if (!evidence?.trim() || evidence.length > 256) throw validation("protection-evidence", "must identify the observed policy in at most 256 characters");
  return { level, evidence } as const;
};
const result = (group: string, action: string, data: object) => ({ result_type: `grounds.result.${group}.${action}/v1`, command: `${group}.${action}`, ...data });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** `--criterion "text"` is a new criterion; `--criterion "<id>: text"` keeps the identity of one from the previous revision. */
const criteria = (args: ParsedArgs) => many(args, "criterion").map(entry => {
  const head = /^(\S+): (.+)$/s.exec(entry);
  return head && UUID.test(head[1]!) ? { id: head[1]!, statement: head[2]! } : { statement: entry };
});
const repository = (args: ParsedArgs) => text(args, "repo-remote") || text(args, "baseline") ? { remote: need(args, "repo-remote"), baseline: need(args, "baseline") } : undefined;

const verdicts = ["satisfied", "unsatisfied", "indeterminate"] as const;
const relations = ["corroborated", "contradicted", "not_determined"] as const;
/** Snake-case verdicts as written in a grade file, turned into the domain's shape. */
export function parseGrade(json: unknown): Grade {
  const body = json as { criteria?: unknown };
  if (!body || typeof body !== "object" || !Array.isArray(body.criteria)) throw validation("grade", 'must be {"criteria": [...]}');
  const items: CriterionVerdict[] = body.criteria.map((entry: Record<string, unknown>) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw validation("grade", "each criterion must be an object");
    const { criterion_id, independent, reconciliation, final, rationale, evidence } = entry as { criterion_id?: string; independent?: string; reconciliation?: string; final?: string; rationale?: string; evidence?: unknown };
    if (typeof criterion_id !== "string" || typeof rationale !== "string") throw validation("grade", "each criterion needs a textual criterion_id and rationale");
    if (!verdicts.includes(independent as never) || !verdicts.includes(final as never)) throw validation("grade", `each criterion needs independent and final verdicts from: ${verdicts.join(", ")}`);
    if (!relations.includes(reconciliation as never)) throw validation("grade", `reconciliation must be one of: ${relations.join(", ")}`);
    if (evidence !== undefined && !(Array.isArray(evidence) && evidence.every(e => typeof e === "string"))) throw validation("grade", "evidence is a list of text");
    const reusedFrom = entry.reused_from;
    if (reusedFrom !== undefined && (!isId(reusedFrom) || final !== "satisfied")) throw validation("reused_from","requires a prior grading ID and a satisfied verdict");
    return { criterionId: criterion_id, ...(reusedFrom !== undefined ? {reusedFrom} : {}), independent: independent as CriterionVerdict["independent"], reconciliation: reconciliation as CriterionVerdict["reconciliation"], final: final as CriterionVerdict["final"], rationale, evidence: (evidence as string[] | undefined) ?? [] };
  });
  return { form: "criteria", items };
}

export interface WorkEntryDependencies { readonly app: WorkApplication & { readonly v2Driver?: SandboxV2TaskRunner; readonly quickRun?: QuickRunWorkflow; readonly gateDriver?: PiJudgeGateDriver }; readonly artifactFile:(path:string)=>Promise<{source:import("../application/artifacts.js").ArtifactSource;dispose():Promise<void>}>; readonly cwd: string; readonly readFile: (path: string) => string; readonly terminal?: CliTerminalIO }

export async function executeWorkCommand(args: ParsedArgs, deps: WorkEntryDependencies): Promise<unknown> {
  const [group, action] = [args.positionals[0] ?? "", args.positionals[1] ?? ""];
  const { app } = deps;
  const r = group === "experiment" ? await experiment(args,action,app,deps) : group === "suite" ? await suite(args, action, app, deps) : group === "task" ? await task(args, action, app, deps) : group === "work" ? await work(args, action, app, deps) : await grade(args, action, app, deps);
  return result(group, action, r);
}

async function experiment(args:ParsedArgs,action:string,app:WorkApplication,deps:WorkEntryDependencies):Promise<object> {
  const batch = () => need(args,"batch");
  switch (action) {
    case "define": {
      const overrides:Record<string,{repositoryPath:string}> = Object.create(null);
      if (text(args,"overrides")) {
        let parsed;
        try { parsed = JSON.parse(deps.readFile(need(args,"overrides"))); } catch { throw validation("overrides","expected a JSON case map"); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw validation("overrides","expected a JSON case map");
        for (const [key,value] of Object.entries(parsed)) {
          if (!value || typeof value !== "object" || Array.isArray(value) || Object.entries(value).some(([k,v])=>
            k !== "repositoryPath" || typeof v !== "string" || !v.trim())) throw validation("overrides","invalid case override");
          const v = value as {repositoryPath?:string};
          if (!v.repositoryPath) throw validation("overrides","each case needs a repositoryPath");
          overrides[key] = {repositoryPath:resolve(deps.cwd,v.repositoryPath)};
        }
      }
      return unwrap(await app.experiments.define({requestId:requestId(args), name:need(args,"name"), suiteId:need(args,"suite"),seq:integer(args,"revision"),
        agentId:need(args,"agent"),agentRevisionId:need(args,"agent-revision"),repositoryPath:resolve(deps.cwd,text(args,"repo") ?? "."),overrides}));
    }
    case "launch": return unwrap(await app.experiments.launch({requestId:requestId(args),experimentId:need(args,"experiment"),
      ...(raw(args,"repeat") === undefined ? {} : {repeatCount:integer(args,"repeat")}),...(raw(args,"concurrency") === undefined ? {} : {taskConcurrency:integer(args,"concurrency")})}));
    case "show": return unwrap(await app.experiments.show(need(args,"experiment")));
    case "list": return unwrap(await app.experiments.list());
    case "results": return unwrap<object>(await app.experimentResults.inspect(batch()));
    case "compare": {
      const fromFlags = many(args, "batch");
      const fromCsv = text(args, "batches")?.split(",").map(s => s.trim()).filter(Boolean) ?? [];
      const fromPos = args.positionals.slice(2);
      const batchIds = [...fromFlags, ...fromCsv, ...fromPos];
      if (batchIds.length < 2) throw validation("batch", "provide at least two --batch IDs to compare");
      return unwrap<object>(await app.experimentComparison.compare(batchIds));
    }
    case "member": return unwrap<object>(await app.experimentResults.inspect(batch(),need(args,"member")));
    case "resume": return unwrap(await app.members.resume(batch(),requestId(args)));
    case "cancel": return unwrap(await app.members.cancel(batch(),requestId(args)));
    case "regrade": return unwrap<object>(await app.members.measure(batch(),need(args,"member"),need(args,"binding"),requestId(args)));
    default: throw validation("action","unknown experiment action: " + action);
  }
}

async function suite(args: ParsedArgs, action: string, app: WorkApplication, deps: WorkEntryDependencies): Promise<object> {
  const repo = resolve(deps.cwd, text(args,"repo") ?? ".");
  switch (action) {
    case "publish": {
      const path = need(args, "cases-file");
      let cases: unknown;
      try { cases = JSON.parse(deps.readFile(path)); } catch { throw validation("cases-file", "must be a readable JSON array"); }
      const suiteId = text(args, "suite");
      return unwrap(await app.suites.publish({ requestId: requestId(args), name: need(args, "name"), cases,
        ...(suiteId ? { suiteId } : {}), expectedSeq: text(args, "expected-seq") === undefined && !suiteId ? 0 : integer(args, "expected-seq") }, repo));
    }
    case "import": {
      const fileArg = text(args, "file") ?? args.positionals[2];
      if (!fileArg) throw validation("file", "provide a suite JSON/YAML file via positional path or --file");
      const suiteId = text(args, "suite");
      const expectedSeq = text(args, "expected-seq") === undefined && !suiteId ? 0 : integer(args, "expected-seq");
      const loaded = loadSuiteImportFile({
        filePath: resolve(deps.cwd, fileArg),
        requestId: requestId(args),
        ...(text(args, "name") ? { nameOverride: text(args, "name")! } : {}),
        ...(suiteId ? { suiteId } : {}),
        expectedSeq,
      });
      return unwrap(await app.suites.importSuite(loaded));
    }
    case "show": return unwrap(await app.suites.show(need(args, "suite"), integer(args, "revision")));
    case "list": return unwrap(await app.suites.list());
    case "measure": return unwrap(await app.suites.measure({ requestId: requestId(args), suiteId: need(args, "suite"), seq: integer(args, "revision"),
      caseKey: need(args, "case"), ...(text(args, "binding") ? {bindingKey: need(args,"binding")} : {}), runId: need(args, "run"), deliveryId: need(args, "delivery") }, repo));
    default: throw validation("action", `unknown suite action: ${action}`);
  }
}

async function task(args: ParsedArgs, action: string, app: WorkApplication, deps:WorkEntryDependencies): Promise<object> {
  switch (action) {
    case "create": return unwrap(await app.tasks.createTask({ ...taskKind(args), ...taskOutputs(args), ...taskMaterials(args,deps), ...taskVerificationCommands(args,deps), requestId: requestId(args), summary: need(args, "title"), ...(raw(args,"environment") !== undefined ? { environmentDefinitionId: need(args,"environment") } : {}), criteria: criteria(args), ...(text(args, "name") ? { name: text(args, "name")! } : {}), ...(text(args, "context") ? { context: text(args, "context")! } : {}), ...(repository(args) ? { repository: repository(args)! } : {}) }));
    case "revise": return unwrap(await app.tasks.reviseTask({ ...taskKind(args), ...taskOutputs(args), ...taskMaterials(args,deps), ...taskVerificationCommands(args,deps), requestId: requestId(args), taskId: need(args, "task"), expectedSeq: integer(args, "expected-seq"), summary: need(args, "title"), ...(raw(args,"environment") !== undefined ? { environmentDefinitionId: need(args,"environment") } : {}), criteria: criteria(args), ...(text(args, "context") ? { context: text(args, "context")! } : {}), ...(repository(args) ? { repository: repository(args)! } : {}) }));
    case "show": return unwrap(await app.tasks.getTask(need(args, "task"), text(args, "revision") !== undefined ? integer(args, "revision") : undefined));
    case "list": return { tasks: unwrap(await app.tasks.listTasks()) };
    default: throw validation("action", `unknown task action: ${action}`);
  }
}

async function work(args: ParsedArgs, action: string, app: WorkApplication, deps: WorkEntryDependencies): Promise<object> {
  const sandboxChoice = () => {
    if (raw(args, "sandbox") === undefined) return {};
    const sandbox = need(args, "sandbox");
    if (sandbox !== "fresh" && sandbox !== "inherit") throw validation("sandbox", "expected fresh or inherit");
    return {sandbox} as {sandbox: "fresh" | "inherit"};
  };
  const selection = () => raw(args,"agent")!==undefined || raw(args,"agent-revision")!==undefined ? {agent:{
    definitionId:need(args,"agent"),repositoryPath:resolve(deps.cwd,text(args,"repo")??"."),
    ...(raw(args,"agent-revision")!==undefined ? {revisionId:need(args,"agent-revision")} : {}),
  }} : {};
  switch (action) {
    case "resume-managed": return unwrap(await app.workers.resume(need(args, "run"), requestId(args)));
    case "managed-status": {
      const context=unwrap(await app.workers.context(need(args,"run")));
      return {runId:context.run.id,executionId:context.exec.id,stage:context.exec.stage,stop:context.exec.stop,
        status:context.run.status,agent:context.exec.agentRevision,receipts:context.exec.receipts,...(context.job.observation?{host:context.job.observation}:{}),...(context.job.trace?{trace:context.job.trace}:{})};
    }
    case "define-agent": {
      const provider = parseProvider(args);
      const definitionId=text(args,"agent");
      return unwrap(await app.agents.publish({requestId:requestId(args),name:need(args,"name"),provider,...(raw(args,"model")!==undefined?{model:need(args,"model")} : {}),
        ...(definitionId?{definitionId}:{}),expectedSeq:definitionId || raw(args,"expected-seq")!==undefined ? integer(args,"expected-seq") : 0}));
    }
    case "import-trace": {
      const provider = parseProvider(args);
      return unwrap(await app.traces.import({requestId:requestId(args),runId:need(args,"run"),sessionId:need(args,"session"),digest:need(args,"digest"),provider},resolve(deps.cwd,need(args,"file"))));
    }
    case "trace": {
      const {data,...metadata} = unwrap(await app.traces.read(need(args,"run"),need(args,"digest"),need(args,"stream"),integer(args,"chunk")));
      return {...metadata,base64:Buffer.from(data).toString("base64")};
    }
    case "sandbox-context": return unwrap(await app.sandboxes.externalContext(need(args,"run"),need(args,"session")));
    case "prepare-sandbox": return unwrap(await app.sandboxes.prepare(requestId(args), need(args,"run"), resolve(deps.cwd, text(args,"repo") ?? ".")));
    case "reconcile-sandbox": return unwrap(await app.sandboxes.reconcile(need(args,"run")));
    case "pause-sandbox": return unwrap(await app.lifecycle.lifecycle(requestId(args), need(args,"run"), "pause"));
    case "release-sandbox": return unwrap(await app.lifecycle.lifecycle(requestId(args), need(args,"run"), "release"));
    case "build-environment": {
      const definitionId=text(args,"environment");
      return unwrap(await app.environments.build({requestId:requestId(args),name:need(args,"name"),commit:need(args,"commit"),repository:resolve(deps.cwd,need(args,"repo")),
        path:raw(args,"devcontainer")===undefined ? ".devcontainer/devcontainer.json" : need(args,"devcontainer"),
        ...(definitionId ? {definitionId} : {}),expectedSeq:definitionId || raw(args,"expected-seq")!==undefined ? integer(args,"expected-seq") : 0}));
    }
    case "define-environment": {
      const id = text(args, "environment");
      const read = (name: string) => {
        const path = need(args, name);
        try { return deps.readFile(path); } catch { throw validation(name, "must be a readable file"); }
      };
      const config = read("devcontainer");
      return unwrap(await app.environments.publish({ requestId: requestId(args), name: need(args,"name"), config,
        imageDigest: need(args,"image-digest"), ...(raw(args,"lockfile") !== undefined ? { lockfile: read("lockfile") } : {}),
        ...(id ? { definitionId: id } : {}), expectedSeq: id || raw(args,"expected-seq") !== undefined ? integer(args,"expected-seq") : 0 }));
    }
    case "define-oci-environment": {
      const id = text(args, "environment");
      const netMode = text(args, "network") ?? "default";
      let network: NetworkPolicySpec;
      if (netMode === "default" || netMode === "disabled") network = { mode: netMode };
      else if (netMode === "allowlist") network = { mode: "allowlist", allowHosts: many(args, "allow-host") };
      else throw validation("network", "must be default, disabled or allowlist");
      let secretSlots: SecretSlotSpec[] | undefined;
      if (raw(args, "secret-slots") !== undefined) {
        try { secretSlots = JSON.parse(deps.readFile(need(args, "secret-slots"))) as SecretSlotSpec[]; }
        catch { throw validation("secret-slots", "expected a readable JSON list of secret slot specs"); }
      }
      return unwrap(await app.environments.publishOci({
        requestId: requestId(args),
        name: need(args, "name"),
        image: need(args, "image"),
        ...(raw(args, "image-digest") !== undefined ? { imageDigest: need(args, "image-digest") } : {}),
        ...(raw(args, "cpus") !== undefined ? { cpus: integer(args, "cpus") } : {}),
        ...(raw(args, "memory-mib") !== undefined ? { memoryMib: integer(args, "memory-mib") } : {}),
        ...(raw(args, "workdir") !== undefined ? { workdir: need(args, "workdir") } : {}),
        network,
        ...(secretSlots !== undefined ? { secretSlots } : {}),
        ...(id ? { definitionId: id } : {}),
        expectedSeq: id || raw(args, "expected-seq") !== undefined ? integer(args, "expected-seq") : 0,
      }));
    }
    case "define-host-environment": {
      const id = text(args, "environment");
      const inheritEnv = raw(args, "inherit-env") !== undefined ? many(args, "inherit-env") : undefined;
      return unwrap(await app.environments.publishHost({
        requestId: requestId(args),
        name: need(args, "name"),
        ...(raw(args, "workdir") !== undefined ? { workdir: resolve(deps.cwd, need(args, "workdir")) } : {}),
        ...(inheritEnv ? { inheritEnv } : {}),
        ...(id ? { definitionId: id } : {}),
        expectedSeq: id || raw(args, "expected-seq") !== undefined ? integer(args, "expected-seq") : 0,
      }));
    }
    case "run-v2": {
      const v2 = deps.app.v2Driver;
      if (!v2) throw validation("action", "SandboxRuntimeV2 driver is unavailable");
      const policy = parseRuntimePolicy(args, { allowHost: true, fallback: "auto" })!;
      const timeoutMs = raw(args, "timeout-ms") !== undefined ? integer(args, "timeout-ms") : undefined;
      const workspaceHostDir = text(args, "workspace") ? resolve(deps.cwd, need(args, "workspace")) : undefined;
      return unwrap(await v2.run({
        runId: need(args, "run"),
        policy,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(workspaceHostDir ? { workspaceHostDir } : {}),
      }));
    }
    case "quick-run": {
      const quickRun = deps.app.quickRun;
      if (!quickRun) throw validation("action", "QuickRun workflow is unavailable");
      const kind = (text(args, "kind") ?? "working") as "coding" | "working";
      if (kind !== "coding" && kind !== "working") throw validation("kind", "must be coding or working");
      const useHost = flag(args, "host") || text(args, "runtime") === "host";
      const policy = parseRuntimePolicy(args, { allowHost: true, fallback: useHost ? "host" : "auto" })!;
      const provider = text(args, "agent") ? undefined : parseProvider(args, "pi");
      const captureRaw = text(args, "capture");
      if (captureRaw !== undefined && captureRaw !== "final-message" && captureRaw !== "files") {
        throw validation("capture", "must be final-message or files");
      }
      const timeoutMs = raw(args, "timeout-ms") !== undefined ? integer(args, "timeout-ms") : undefined;
      const workspaceHostDir = text(args, "workspace") ? resolve(deps.cwd, need(args, "workspace")) : undefined;
      return unwrap(await quickRun.run({
        requestId: requestId(args),
        title: need(args, "title"),
        kind,
        criteria: criteria(args),
        ...(text(args, "context") ? { context: text(args, "context")! } : {}),
        ...(repository(args) ? { repository: repository(args)! } : {}),
        repositoryPath: resolve(deps.cwd, text(args, "repo") ?? "."),
        policy,
        useHost,
        ...(text(args, "environment") ? { environmentId: text(args, "environment")! } : {}),
        ...(text(args, "env-name") ? { envName: text(args, "env-name")! } : {}),
        ...(text(args, "image") ? { image: text(args, "image")! } : {}),
        ...(text(args, "agent") ? { agentId: text(args, "agent")! } : {}),
        ...(text(args, "agent-revision") ? { agentRevisionId: text(args, "agent-revision")! } : {}),
        ...(text(args, "agent-name") ? { agentName: text(args, "agent-name")! } : {}),
        ...(provider ? { provider } : {}),
        ...(text(args, "model") ? { model: text(args, "model")! } : {}),
        ...(captureRaw ? { capture: captureRaw } : {}),
        ...(text(args, "output-slot") ? { outputSlot: text(args, "output-slot")! } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(workspaceHostDir ? { workspaceHostDir } : {}),
        defaultHostWorkdir: resolve(deps.cwd, "."),
      }, deps.app.v2Driver ? { v2Driver: deps.app.v2Driver } : undefined));
    }
    case "runtime-select": {
      const policy = parseRuntimePolicy(args, { allowHost: true, fallback: "auto" })!;
      return unwrap(await app.environments.selectRuntime({ environmentId: need(args, "environment"), revisionSeq: integer(args, "revision"), policy }));
    }
    case "interventions": {
      return unwrap(await app.intervention.inspect(need(args, "run")));
    }
    case "intervene": {
      const kind = need(args, "kind") as InterventionKind;
      if (!interventionKinds.includes(kind)) throw validation("kind", `must be one of: ${interventionKinds.join(", ")}`);
      return unwrap(await app.intervention.begin({
        requestId: requestId(args),
        runId: need(args, "run"),
        kind,
        actor: text(args, "actor") ?? "cli",
        ...(text(args, "reason") !== undefined ? { reason: text(args, "reason")! } : {}),
      }));
    }
    case "end-intervention": {
      return unwrap(await app.intervention.end({
        requestId: requestId(args),
        runId: need(args, "run"),
        interventionId: need(args, "intervention"),
      }));
    }
    case "steer": {
      return unwrap(await app.intervention.steer({
        requestId: requestId(args),
        runId: need(args, "run"),
        actor: text(args, "actor") ?? "cli",
        instruction: need(args, "instruction"),
      }));
    }
    case "shell": {
      const cmd = many(args, "cmd");
      const workdir = text(args, "workdir");
      return unwrap(await runCliContainerShell({
        app,
        requestId: requestId(args),
        runId: need(args, "run"),
        actor: text(args, "actor") ?? "cli",
        reason: text(args, "reason") ?? "Interactive shell via Grounds CLI",
        ...(workdir ? { cwd: workdir } : {}),
        ...(cmd.length > 0 ? { argv: cmd } : {}),
        ...(deps.terminal ? { terminal: deps.terminal } : {}),
      }));
    }
    case "environment": return unwrap(await app.environments.show(need(args,"environment"), integer(args,"revision")));
    case "start-run": {
      const options=["task","mode","agent","agent-revision","repo","environment-revision","revision-id","refines","sandbox","retention","operation-id","cwd","json","config","data-home"];
      for (const key of Object.keys(args.values)) if (!options.includes(key)) throw validation(key,"unknown option for work start-run");
      if (args.positionals.length!==2) throw validation("arguments","unexpected positional argument for work start-run");
      const retention=raw(args,"retention")===undefined ? "keep" : need(args,"retention");
      if (retention!=="release" && retention!=="keep") throw validation("retention","expected keep or release");
      return unwrap(await app.exec.startRun({requestId:requestId(args),taskDefinitionId:need(args,"task"),workerMode:mode(args),retention,...selection(),...sandboxChoice(),
        ...(raw(args,"refines")!==undefined ? {refines:need(args,"refines")} : {}),
        ...(raw(args,"environment-revision")!==undefined ? {environmentRevisionId:need(args,"environment-revision")} : {}),
        ...(raw(args,"revision-id")!==undefined ? {taskRevisionId:need(args,"revision-id")} : {})}));
    }
    case "start": return unwrap(await app.exec.startWork({ requestId: requestId(args), taskDefinitionId: need(args, "task"), workerMode: mode(args), ...selection(), ...(raw(args,"environment-revision") !== undefined ? { environmentRevisionId: need(args,"environment-revision") } : {}), ...(text(args, "revision-id") ? { taskRevisionId: text(args, "revision-id")! } : {}) }));
    case "continue": return unwrap(await app.exec.continueWork({ ...sandboxChoice(), requestId: requestId(args), workId: need(args, "work"), expectedHead: need(args, "expected-head"), workerMode: mode(args), ...selection(), ...(raw(args,"environment-revision") !== undefined ? { environmentRevisionId: need(args,"environment-revision") } : {}), ...(text(args, "revision-id") ? { taskRevisionId: text(args, "revision-id")! } : {}) }));
    case "branch": return unwrap(await app.exec.addBranch({ ...sandboxChoice(), requestId: requestId(args), workId: need(args, "work"), refines: need(args, "refines"), workerMode: mode(args), ...selection(), ...(raw(args,"environment-revision") !== undefined ? { environmentRevisionId: need(args,"environment-revision") } : {}), ...(text(args, "revision-id") ? { taskRevisionId: text(args, "revision-id")! } : {}) }));
    case "select": return unwrap(await app.exec.selectHead({ requestId: requestId(args), workId: need(args, "work"), runId: need(args, "run"), ...(text(args, "expected-head") ? { expectedHead: text(args, "expected-head")! } : {}) }));
    case "close": return unwrap(await app.exec.closeWork({ requestId: requestId(args), workId: need(args, "work") }));
    case "list": {
      const status = text(args, "status");
      if (status !== undefined && status !== "active" && status !== "closing" && status !== "closed") {
        throw validation("status", "must be active, closing or closed");
      }
      const taskId = text(args, "task");
      const limit = raw(args, "limit") !== undefined ? integer(args, "limit") : 100;
      const all = unwrap(await app.workbench.listWorks(limit));
      const works = all.filter(item =>
        (status === undefined || item.work.status === status) &&
        (taskId === undefined || item.work.taskDefinitionId === taskId),
      );
      return { works };
    }
    case "output": {
      const artifactId = text(args, "artifact");
      const filePath = text(args, "path");
      return unwrap(await app.artifacts.readText(need(args, "run"), {
        ...(artifactId ? { artifactId } : {}),
        ...(filePath ? { path: filePath } : {}),
      }));
    }
    case "show": {
      const view = unwrap(await app.exec.getWork(need(args, "work")));
      const head = view.runs.find(run => run.id === view.work.head);
      return { ...view, archiveIntegrity: head ? await app.repairs.inspectRun(head, text(args, "repo") ?? deps.cwd) : [] };
    }
    case "run": {
      const view = unwrap(await app.exec.getRun(need(args, "run")));
      return { ...view, archiveIntegrity: await app.repairs.inspectRun(view.run, text(args, "repo") ?? deps.cwd) };
    }
    case "register": return unwrap(await app.exec.registerExternalWorker({ requestId: requestId(args), runId: need(args, "run"), agent: { id: need(args, "agent"), ...(text(args, "agent-name") ? { name: text(args, "agent-name")! } : {}), ...(text(args, "model") ? { model: text(args, "model")! } : {}) } }));
    case "transcript": {
      const input={requestId:requestId(args),runId:need(args,"run"),sessionId:need(args,"session"),digest:need(args,"digest"),coverage:need(args,"coverage") as "full"|"partial"|"unknown"};
      if (raw(args,"file")===undefined) return unwrap(await app.exec.importTranscript({...input,ref:need(args,"ref")}));
      if (raw(args,"ref")!==undefined) throw validation("ref","select a file or a reported reference");
      const path=need(args,"file");
      return unwrap(await app.traces.importRaw(input,()=>deps.artifactFile(path)));
    }
    case "workspace": return unwrap<object>(await app.delivery.workspace({ runId: need(args, "run"), repositoryPath: text(args, "repo") ?? deps.cwd }));
    case "reconcile": {
      const runId=need(args,"run"), submission=unwrap(await app.exec.reconcileSubmission(runId));
      return {...unwrap(await app.repairs.reconcile(runId)),...(submission ? {submission} : {})};
    }
    case "repair": return { repair: unwrap(await app.repairs.repair({ requestId: requestId(args), runId: need(args, "run"), deliveryId: need(args, "delivery"), repositoryPath: text(args, "repo") ?? deps.cwd })) };
    case "save-artifact": {
      const names = many(args,"file");
      const files = [], cleanups:(()=>Promise<void>)[] = [];
      try {
        for (const name of names) {
          const sep = name.indexOf("=");
          if (sep < 1 || sep === name.length-1) throw validation("file","expected archived/path=local-file");
          const captured = await deps.artifactFile(name.slice(sep+1));
          cleanups.push(captured.dispose);
          files.push({path:name.slice(0,sep),source:captured.source});
        }
        return {artifact:unwrap(await app.artifacts.save({requestId:requestId(args),runId:need(args,"run"),slot:need(args,"slot"),
          ...(text(args,"session") ? {sessionId:text(args,"session")} : {})},files))};
      } finally {await Promise.all(cleanups.map(dispose=>dispose()));}
    }
    case "artifact": return {artifact:unwrap(await app.artifacts.get(need(args,"run"),need(args,"artifact")))};
    case "artifacts": return unwrap(await app.artifacts.list(need(args, "run")));
    case "artifact-file": {
      const {data,...metadata} = unwrap(await app.artifacts.chunk(need(args,"run"),need(args,"artifact"),need(args,"path"),integer(args,"chunk")));
      return {...metadata,base64:Buffer.from(data).toString("base64")};
    }
    case "submit-artifacts": {
      const runId = need(args,"run");
      const items = await Promise.all(many(args,"artifact").map(async id=>{
        const saved = unwrap(await app.artifacts.get(runId,id));
        return {type:"artifact" as const,id,receipt:saved.receipt};
      }));
      return {submitted:unwrap(await app.exec.submit({requestId:requestId(args),runId,items,...(text(args,"session") ? {sessionId:text(args,"session")} : {})}))};
    }
    case "proof": {
      if (!app.proof) throw new DomainError("STORAGE_TRANSIENT", "delivery proof service is unavailable", true);
      const format = text(args, "format") ?? "md";
      if (format !== "md" && format !== "json") throw validation("format", "must be md or json");
      const repoArg = text(args, "repo");
      const proof = unwrap(await app.proof.build({
        runId: need(args, "run"),
        ...(repoArg ? { repositoryPath: resolve(deps.cwd, repoArg) } : {}),
      }));
      return { format, proof, markdown: renderDeliveryProofMarkdown(proof) };
    }
    case "deliver": return unwrap(await app.delivery.deliver({ artifactIds:many(args,"artifact"), protection: archiveProtection(args), requestId: requestId(args), runId: need(args, "run"), repositoryPath: text(args, "repo") ?? deps.cwd, commit: text(args, "commit") ?? "HEAD",
      ...(text(args, "session") ? { sessionId: text(args, "session")! } : {}), ...(text(args, "remote") ? { remote: text(args, "remote")! } : {}), ...(flag(args, "declare-stop") ? { declaresStop: true } : {}) }));
    case "stop": return unwrap(await app.exec.declareStop({ requestId: requestId(args), runId: need(args, "run"), reason: need(args, "reason") as "human" | "abandoned", ...(text(args, "session") ? { sessionId: text(args, "session")! } : {}) }));
    case "cancel": return unwrap(await app.exec.cancel({ requestId: requestId(args), runId: need(args, "run"), ...(text(args, "reason") ? { reason: text(args, "reason")! } : {}) }));
    default: throw validation("action", `unknown work action: ${action}`);
  }
}

async function grade(args: ParsedArgs, action: string, app: WorkApplication, deps: WorkEntryDependencies): Promise<object> {
  const grading = need.bind(null, args, "grading");
  switch (action) {
    case "start-managed": return unwrap(await app.grading.selectManaged({requestId:requestId(args),gradingId:grading(),
      agentId:need(args,"agent"),agentRevisionId:need(args,"agent-revision"),environmentId:need(args,"environment"),
      environmentRevisionId:need(args,"environment-revision"),repository:resolve(deps.cwd,text(args,"repo") ?? ".")}));
    case "measure": {
      const reference = ["reference-path", "reference-run", "reference-delivery"].some(key => raw(args, key) !== undefined) ? {
        path: need(args, "reference-path"), runId: need(args, "reference-run"), deliveryId: need(args, "reference-delivery"),
      } : undefined;
      return unwrap(await app.suites.measureDirect({ requestId: requestId(args), runId: need(args, "run"), deliveryId: need(args, "delivery"),
        grader: { definitionId: need(args, "grader"), revisionId: need(args, "grader-revision") }, answerPath: need(args, "answer-path"),
        ...(reference ? { reference } : {}) }, text(args, "repo") ?? deps.cwd));
    }
    case "resume-evaluator":
    case "resume-test": return unwrap(await app.tests.resume(grading(),requestId(args)));
    case "test-output": {
      const {bytes,...ref} = unwrap(await app.tests.readOutput(grading(),integer(args,"step"),need(args,"stream"),integer(args,"chunk")));
      return {...ref,base64:Buffer.from(bytes).toString("base64")};
    }
    case "evaluator-evidence": {
      const {bytes,...metadata}=unwrap(await app.evaluators.evidence(grading(),need(args,"stream"),integer(args,"chunk")));
      return {...metadata,base64:Buffer.from(bytes).toString("base64")};
    }
    case "evaluator-status":
    case "test-status": {
      const ctx = unwrap(await app.tests.context(grading()));
      return {gradingId:ctx.grading.id, status:ctx.grading.status,...("protocol" in ctx.grader ? {protocol:ctx.protocol,agentRevision:ctx.grader.agent,environmentRevision:ctx.grader.environment,
          ...(ctx.grading.evaluator?.kind==="agent" ? {executionId:ctx.grading.evaluator.executionId} : {})} : {}), ...(ctx.sandbox ? {sandboxPhase:ctx.sandbox.phase} : {}),
        ...(ctx.observation ? {host:ctx.observation} : {})};
    }
    case "define-agent": {
      let scale:import("../domain/index.js").JsonValue;
      try {scale=JSON.parse(deps.readFile(need(args,"scale")));} catch {throw validation("scale","expected a JSON scale file");}
      const graderId=text(args,"grader");
      return unwrap(await app.rules.publishAgent({requestId:requestId(args),name:need(args,"name"),rubric:need(args,"rubric"),scale,
        agentId:need(args,"agent"),agentRevisionId:need(args,"agent-revision"),environmentId:need(args,"environment"),environmentRevisionId:need(args,"environment-revision"),
        ...(graderId ? {graderId} : {}),expectedSeq:graderId || raw(args,"expected-seq")!==undefined ? integer(args,"expected-seq") : 0}));
    }
    case "run-pi-judge": {
      const policy = parseRuntimePolicy(args, { allowHost: false });
      const timeoutMs = raw(args, "timeout-ms") !== undefined ? integer(args, "timeout-ms") : undefined;
      const repoArg = text(args, "repo");
      return unwrap(await app.piJudge.run({
        gradingId: grading(),
        ...(policy ? { runtimePolicy: policy } : {}),
        ...(repoArg ? { repositoryPath: resolve(deps.cwd, repoArg) } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }));
    }
    case "gate": {
      const policy = parseRuntimePolicy(args, { allowHost: false });
      const timeoutMs = raw(args, "timeout-ms") !== undefined ? integer(args, "timeout-ms") : undefined;
      const repoArg = text(args, "repo");
      const graderArg = text(args, "grader");
      const graderRevArg = text(args, "grader-revision");
      if (graderRevArg && !graderArg) throw validation("grader", "is required when --grader-revision is supplied");
      const grader = !graderArg || graderArg === "builtin-pi-judge"
        ? "builtin-pi-judge" as const
        : { definitionId: graderArg, revisionId: need(args, "grader-revision") };
      const materials = many(args, "material").map(entry => {
        const at = entry.indexOf("=");
        if (at <= 0 || at === entry.length - 1) throw validation("material", "is id=digest");
        return { id: entry.slice(0, at), digest: entry.slice(at + 1) };
      });
      const gateDriver = (app as WorkApplication & { gateDriver?: PiJudgeGateDriver }).gateDriver
        ?? new PiJudgeGateDriver({ grading: app.grading, piJudge: app.piJudge });
      return unwrap(await gateDriver.runSync({
        requestId: requestId(args),
        taskRunId: need(args, "run"),
        grader,
        ...(materials.length ? { materials } : {}),
        ...(policy ? { runtimePolicy: policy } : {}),
        ...(repoArg ? { repositoryPath: resolve(deps.cwd, repoArg) } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }));
    }
    case "reconcile-pi-judge": {
      const gateDriver = (app as WorkApplication & { gateDriver?: PiJudgeGateDriver }).gateDriver;
      return unwrap(await (gateDriver
        ? gateDriver.reconcile({ gradingId: grading() })
        : app.piJudge.reconcileStale({ gradingId: grading() })));
    }
    case "define-pi-judge": {
      let scale: import("../domain/index.js").JsonValue;
      try { scale = JSON.parse(deps.readFile(need(args, "scale"))); } catch { throw validation("scale", "expected a JSON scale file"); }
      const graderId = text(args, "grader");
      const isolation = text(args, "isolation") as JudgeIsolationMode | undefined;
      if (isolation !== undefined && isolation !== "auto" && isolation !== "container-readonly" && isolation !== "text-no-tools") {
        throw validation("isolation", "must be auto, container-readonly or text-no-tools");
      }
      const includeTrace = text(args, "include-trace") as TraceInclusion | undefined;
      if (includeTrace !== undefined && includeTrace !== "none" && includeTrace !== "events" && includeTrace !== "raw") {
        throw validation("include-trace", "must be none, events or raw");
      }
      const piSource = text(args, "pi-source") as PiSourcePolicy | undefined;
      if (piSource !== undefined && piSource !== "auto" && piSource !== "bundled" && piSource !== "image" && piSource !== "override") {
        throw validation("pi-source", "must be auto, bundled, image or override");
      }
      return unwrap(await app.rules.publishBuiltinPiJudge({
        requestId: requestId(args),
        name: need(args, "name"),
        rubric: need(args, "rubric"),
        scale,
        ...(isolation ? { isolation } : {}),
        ...(includeTrace ? { includeTrace } : {}),
        ...(piSource ? { piSource } : {}),
        ...(text(args, "provider") ? { provider: text(args, "provider")! } : {}),
        ...(text(args, "model") ? { model: text(args, "model")! } : {}),
        ...(text(args, "environment") ? { environmentId: text(args, "environment")! } : {}),
        ...(text(args, "environment-revision") ? { environmentRevisionId: text(args, "environment-revision")! } : {}),
        ...(graderId ? { graderId } : {}),
        expectedSeq: graderId || raw(args, "expected-seq") !== undefined ? integer(args, "expected-seq") : 0,
      }));
    }
    case "define-test": {
      let commands: unknown;
      try { commands = JSON.parse(deps.readFile(need(args, "commands"))); }
      catch { throw validation("commands", "supply a readable JSON command list"); }
      if (!commandList(commands)) throw validation("commands", "expected a nonempty list of argument arrays");
      const graderId = text(args,"grader");
      return unwrap(await app.rules.publishTest({requestId:requestId(args), name:need(args,"name"), commands,
        environmentId:need(args,"environment"), environmentRevisionId:need(args,"environment-revision"),
        pass:need(args,"pass"), fail:need(args,"fail"), ...(graderId ? {graderId} : {}),
        expectedSeq:graderId || text(args,"expected-seq") !== undefined ? integer(args,"expected-seq") : 0}));
    }
    case "define-rule": {
      const graderId = text(args, "grader");
      return unwrap(await app.rules.publish({ requestId: requestId(args), name: need(args, "name"), operation: need(args, "rule"),
        pass: need(args, "pass"), fail: need(args, "fail"), ...(graderId ? { graderId } : {}),
        expectedSeq: graderId || text(args,"expected-seq") !== undefined ? integer(args, "expected-seq") : 0 }));
    }
    case "request": {
      const graderArg = text(args, "grader");
      const graderRevArg = text(args, "grader-revision");
      if (graderRevArg && !graderArg) throw validation("grader", "is required when --grader-revision is supplied");
      const grader = graderArg === undefined
        ? undefined
        : graderArg === "builtin-pi-judge"
          ? "builtin-pi-judge" as const
          : { definitionId: graderArg, revisionId: need(args, "grader-revision") };
      const materials = many(args, "material").map(entry => {
        const at = entry.indexOf("=");
        if (at <= 0 || at === entry.length - 1) throw validation("material", "is id=digest");
        return { id: entry.slice(0, at), digest: entry.slice(at + 1) };
      });
      return unwrap(await app.grading.requestGate({ requestId: requestId(args), taskRunId: need(args, "run"), ...(grader ? { grader } : {}), materials }));
    }
    case "register": return unwrap(await app.grading.registerExternalEvaluator({ requestId: requestId(args), gradingId: grading(), agent: { id: need(args, "agent") } }));
    case "stage": return unwrap(await app.grading.recordStage({ requestId: requestId(args), gradingId: grading(), sessionId: need(args, "session"), stage: need(args, "stage") as ProtocolStage, ...(text(args, "blind-digest") ? { blindDigest: text(args, "blind-digest")! } : {}) }));
    case "command": return unwrap(await app.grading.recordCommand({ requestId: requestId(args), gradingId: grading(), sessionId: need(args, "session"), observation: {
      stage: need(args, "stage") as ProtocolStage, entry: need(args, "entry"), argvDigest: need(args, "argv-digest"), state: need(args, "state") as "succeeded" | "failed" | "unknown", ...(text(args, "exit-code") !== undefined ? { exitCode: integer(args, "exit-code") } : {}), at: new Date().toISOString() } }));
    case "submit": {
      let json: unknown;
      try { json = JSON.parse(deps.readFile(need(args, "grade-file"))); } catch (error) { if (error instanceof DomainError) throw error; throw validation("grade-file", "must be a readable JSON file"); }
      return unwrap(await app.grading.submitGrade({ requestId: requestId(args), gradingId: grading(), sessionId: need(args, "session"), grade: parseGrade(json) }));
    }
    case "record": {
      const op = requestId(args);
      const runId = need(args, "run");
      const agentId = need(args, "agent");
      let json: unknown;
      try { json = JSON.parse(deps.readFile(need(args, "grade-file"))); } catch (error) { if (error instanceof DomainError) throw error; throw validation("grade-file", "must be a readable JSON file"); }
      const parsedGrade = parseGrade(json);
      const explicitDigest = text(args, "blind-digest");
      const blindFile = text(args, "blind-file");
      if (!explicitDigest && !blindFile) throw validation("blind-digest", "provide --blind-digest sha256:... or --blind-file FILE");
      if (explicitDigest && blindFile) throw validation("blind-digest", "provide either --blind-digest or --blind-file, not both");
      const blindDigest = explicitDigest ?? `sha256:${createHash("sha256").update(deps.readFile(blindFile!)).digest("hex")}`;
      const materials = many(args, "material").map(entry => {
        const at = entry.indexOf("=");
        if (at <= 0 || at === entry.length - 1) throw validation("material", "is id=digest");
        return { id: entry.slice(0, at), digest: entry.slice(at + 1) };
      });
      const req = unwrap(await app.grading.requestGate({ requestId: `${op}-req`, taskRunId: runId, materials }));
      const reg = unwrap(await app.grading.registerExternalEvaluator({ requestId: `${op}-reg`, gradingId: req.gradingId, agent: { id: agentId } }));
      unwrap(await app.grading.recordStage({ requestId: `${op}-blind`, gradingId: req.gradingId, sessionId: reg.sessionId, stage: "blind" }));
      unwrap(await app.grading.recordStage({ requestId: `${op}-freeze`, gradingId: req.gradingId, sessionId: reg.sessionId, stage: "freeze", blindDigest }));
      unwrap(await app.grading.recordStage({ requestId: `${op}-reconcile`, gradingId: req.gradingId, sessionId: reg.sessionId, stage: "reconcile" }));
      unwrap(await app.grading.recordStage({ requestId: `${op}-handoff`, gradingId: req.gradingId, sessionId: reg.sessionId, stage: "handoff" }));
      unwrap(await app.grading.recordStage({ requestId: `${op}-stage-submit`, gradingId: req.gradingId, sessionId: reg.sessionId, stage: "submit" }));
      const submitted = unwrap(await app.grading.submitGrade({ requestId: `${op}-submit`, gradingId: req.gradingId, sessionId: reg.sessionId, grade: parsedGrade }));
      return { ...submitted, sessionId: reg.sessionId, blindDigest };
    }
    case "stop": return unwrap(await app.grading.declareEvaluatorStop({ requestId: requestId(args), gradingId: grading(), ...(text(args, "session") ? { sessionId: text(args, "session")! } : {}) }));
    case "cancel": return unwrap(await app.grading.cancel({ requestId: requestId(args), gradingId: grading() }));
    case "show": {
      const record = unwrap(await app.grading.getGrading(grading()));
      const runId = record.origin.type === "gate" ? record.origin.taskRunId : record.origin.type === "standalone" ? record.origin.historical?.taskRunId ?? record.origin.direct?.taskRunId : undefined;
      if (!runId) return record;
      const { run } = unwrap(await app.exec.getRun(runId));
      return { ...record, archiveIntegrity: await app.repairs.inspectRun(run, text(args, "repo") ?? deps.cwd) };
    }
    case "list": {
      const runId = need(args, "run");
      const gates = unwrap(await app.grading.listGates(runId));
      const archiveIntegrity = gates.length ? await app.repairs.inspectRun(unwrap(await app.exec.getRun(runId)).run, text(args, "repo") ?? deps.cwd) : [];
      return { gates, archiveIntegrity };
    }
    default: throw validation("action", `unknown grade action: ${action}`);
  }
}

export const workHelp = (): string => [
  "grounds experiment define --name NAME --suite ID --revision N --agent ID --agent-revision REV [--repo PATH --overrides FILE]",
  "grounds experiment launch --experiment ID [--repeat N --concurrency N] | experiment show --experiment ID | experiment list",
  "grounds experiment results|resume|cancel --batch ID | experiment compare --batch B1 --batch B2 [--batch B3...] | experiment member --batch ID --member KEY | experiment regrade --batch ID --member KEY --binding KEY",
  "grounds grade measure --run RUN --delivery ID --grader ID --grader-revision ID --answer-path PATH [--reference-run RUN --reference-delivery ID --reference-path PATH]",
  "grounds grade test-status|resume-test --grading ID | grade test-output --grading ID --step N --stream stdout|stderr --chunk N",
  "grounds grade define-agent --name NAME --agent ID --agent-revision REV --environment ID --environment-revision REV --rubric TEXT --scale FILE",
  "grounds grade define-pi-judge --name NAME --rubric TEXT --scale FILE [--isolation auto|container-readonly|text-no-tools --include-trace none|events|raw --pi-source auto|bundled|image|override --provider P --model M --environment ID --environment-revision REV] | grade run-pi-judge --grading ID [--repo PATH --runtime auto|microsandbox|docker --timeout-ms N]",
  "grounds grade gate --run RUN [--grader builtin-pi-judge|ID --grader-revision REV --material ID=DIGEST... --repo PATH --runtime auto|microsandbox|docker --timeout-ms N] | grade reconcile-pi-judge --grading ID",
  '  --scale FILE JSON: {"form":"category","categories":["Pass","Partial","Fail"]} | {"form":"numeric","min":0,"max":10} | {"form":"criteria"}',
  "grounds grade start-managed --grading ID --agent ID --agent-revision REV --environment ID --environment-revision REV [--repo PATH]",
  "grounds grade evaluator-status|resume-evaluator --grading ID | grade evaluator-evidence --grading ID --stream raw|events|output|stderr|blind-raw|blind-events|blind-output|blind-stderr --chunk N",
  "grounds grade define-test --name NAME --commands FILE --environment ID --environment-revision REV --pass LABEL --fail LABEL",
  "grounds grade define-rule --name NAME --rule equal-file-bytes|file-exists --pass LABEL --fail LABEL [--grader ID --expected-seq N]",
  "grounds suite publish --name NAME --cases-file FILE [--suite ID --expected-seq N] [--repo PATH]",
  "grounds suite import <FILE> [--name NAME --suite ID --expected-seq N]   (YAML/JSON with format: grounds.suite-import/v1, name, defaults?, cases:[{key,title,prompt,...}])",
  "grounds suite show --suite ID --revision N | suite list | suite measure --suite ID --revision N --case KEY [--binding KEY] --run RUN --delivery ID [--repo PATH]",
  "grounds task create [--kind coding|working] [--capture final-message|files] [--materials FILE] [--checks-file FILE] [--required-output KEY... --optional-output KEY...] --title TEXT --criterion TEXT... [--context TEXT] [--environment ID] [--repo-remote URL --baseline REF]",
  "grounds task revise --task ID --expected-seq N --title TEXT --criterion [ID: ]TEXT... [--checks-file FILE] | task show --task ID [--revision N] | task list",
  "grounds work define-agent --name NAME --provider codex|claude-code|pi [--model MODEL] [--agent ID --expected-seq N]",
  "grounds work start --task ID --mode managed --agent ID [--agent-revision REV --repo PATH] | work managed-status|resume-managed --run RUN",
  "grounds work import-trace --run RUN --session SESSION --provider codex|claude-code|pi --file FILE --digest SHA256 | work trace --run RUN --digest SHA256 --stream raw|events --chunk N",
  "grounds work prepare-sandbox --run RUN [--repo PATH] | work reconcile-sandbox --run RUN | work pause-sandbox|release-sandbox --run RUN",
  "grounds work define-environment --name NAME --devcontainer FILE --image-digest SHA256 [--lockfile FILE] [--environment ID --expected-seq N] | work environment --environment ID --revision N",
  "grounds work define-oci-environment --name NAME --image REF [--image-digest SHA256 --cpus N --memory-mib N --workdir PATH --network default|disabled|allowlist --allow-host HOST... --secret-slots FILE] | work define-host-environment --name NAME [--workdir PATH --inherit-env VAR...] | work runtime-select --environment ID --revision N [--runtime auto|microsandbox|docker|host]",
  "grounds work run-v2 --run RUN [--runtime auto|microsandbox|docker|host --timeout-ms N --workspace PATH] | work quick-run --title TEXT [--criterion TEXT... --kind working|coding --capture final-message|files --provider pi|claude-code|codex --model M --image REF|--host --runtime auto|microsandbox|docker|host]",
  "grounds work interventions --run RUN | work intervene --run RUN --kind container-shell|stop-and-steer|agent-takeover [--actor cli|web-ui --reason TEXT] | work end-intervention --run RUN --intervention ID | work steer --run RUN --instruction TEXT | work shell --run RUN [--workdir PATH --cmd ARG... --actor cli --reason TEXT]",
  "grounds work sandbox-context --run RUN --session SESSION (resolve the host workspace and devcontainer exec argv prefix)",
  "grounds work host-capacity [--slots N] (shared local worker and evaluator Agent slots; default 20)",
  "grounds work build-environment --name NAME --repo PATH --commit FULL_OID [--devcontainer REPO_RELATIVE_PATH] [--environment ID --expected-seq N]",
  "grounds work start-run --task ID --mode external|none|managed [--revision-id REV --environment-revision REV --refines RUN --retention release|keep --sandbox fresh|inherit]; managed requires --agent ID [--agent-revision REV --repo PATH]",
  "grounds work start --task ID --mode external|none [--environment-revision ID] | work continue --work ID --expected-head RUN --mode M [--sandbox inherit|fresh] | work branch --work ID --refines RUN --mode M [--sandbox fresh|inherit]",
  "grounds work select --work ID --run RUN [--expected-head RUN] | work close --work ID | work list [--status active|closing|closed --task ID --limit N] | work show --work ID [--repo PATH] | work run --run RUN [--repo PATH]",
  "grounds work output --run RUN [--artifact ID --path PATH]   (read an archived artifact file as UTF-8 text)",
  "grounds work proof --run RUN [--format md|json] [--repo PATH]   (export a sanitized PR-ready delivery proof with integrity, checks and gate evidence)",
  "grounds work save-artifact --run RUN [--session S] --slot KEY --file ARCHIVED_PATH=LOCAL_FILE... | work submit-artifacts --run RUN [--session S] --artifact ID...",
  "grounds work artifact --run RUN --artifact ID | work artifact-file --run RUN --artifact ID --path PATH --chunk N",
  "grounds work register --run RUN --agent NAME   (prints the session to present when delivering)",
  "grounds work workspace --run RUN [--repo PATH]   (a private worktree: the baseline, or what the refined run delivered)",
  "grounds work deliver --run RUN [--session S] [--repo PATH] [--commit REF] [--remote URL] [--declare-stop] [--protection protected|unprotected --protection-evidence REF]",
  "grounds work reconcile --run RUN  (recheck the pending submission and outstanding repair tags)",
  "grounds work repair --run RUN --delivery ID [--repo PATH]  (record another verified archive tag for the same frozen commit)",
  "grounds work stop --run RUN --reason human|abandoned [--session S] | work cancel --run RUN [--reason TEXT] | work transcript --run RUN --session S (--file FILE | --ref REF) --digest D --coverage full|partial|unknown",
  "grounds grade request --run RUN [--material ID=DIGEST...] | grade register --grading ID --agent NAME | grade stage --grading ID --session S --stage blind|freeze|reconcile|handoff|submit [--blind-digest D]",
  "grounds grade command --grading ID --session S --stage STAGE --entry NAME --argv-digest D --state succeeded|failed|unknown [--exit-code N]",
  "grounds grade submit --grading ID --session S --grade-file FILE   ({\"criteria\":[{criterion_id,independent,reconciliation,final,rationale,evidence}]})",
  "grounds grade record --run RUN --agent NAME (--blind-digest D | --blind-file FILE) --grade-file FILE [--material ID=DIGEST...]   (runs request -> register -> 5-stage blind/freeze/reconcile/handoff/submit -> submit atomically per operation-id)",
  `  independent and final: ${verdicts.join(" | ")}; reconciliation: ${relations.join(" | ")}; evidence: list of strings`,
  "grounds grade stop|cancel --grading ID | grade show --grading ID | grade list --run RUN",
  "Every write prints an operation_id; repeat the call with --operation-id to retry it safely. Use --data-home DIR (or GROUNDS_DATA_HOME) to isolate worktrees and runtime cache.",
].join("\n");
