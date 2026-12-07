import {verifiedArtifact} from "./artifacts.js";
import {EvaluationFiles,type SelectedArchive} from "./evaluation-files.js";
// A case belongs to its immutable suite revision. Private material is captured
// from the selected delivery; the task revision remains the worker's only input.
import { createDefinition, createGrading, digestOf, finalMessageOutputs, defaultWorkingOutputs, isDigest, isId, isText, parseScale, publishRevision, refOf, sameRef, submitGrade, unique, type DeliveryItem, type GradingOrigin, type JsonValue, type OutputCaptureMode, type Revision, type RevisionRef, type TaskKind } from "../domain/index.js";
import { GRADING_REQUEST_COUNTER, type CodeArchivePort, type WorkRepositories } from "../ports/index.js";
import type { ArchiveRepairs } from "./archive-repairs.js";
import {workerTraceMaterials} from "./grading.js";
import {admitTestMeasurement, type AcceptedTest} from "./test-measurements.js";
import { agentGrader, builtinPiJudgeGrader, commandList, testGrader, fileRule, resolveRule, resolveSuiteGrader, type BuiltinPiJudgeGrader, type GraderSelection, type JudgeIsolationMode, type PiSourcePolicy, type Rule, type TestGrader, type TraceInclusion } from "./rule-definitions.js";
import { fail, fromRejection, succeed, type Outcome } from "./outcome.js";
import { once, type RequestContext } from "./requests.js";

type DeliverySelection = { runId: string; deliveryId: string };
type BindingSource = { key: string; answerPath?: string; grader?: GraderSelection; referencePath?: string; hiddenTestPaths: string[]; materialSource?: DeliverySelection };
type CaseSource = DeliverySelection & { key: string; bindings: BindingSource[] };
export type Source = DeliverySelection & { manifestDigest: string; receipt: string; archiveId: string; archiveReceipt: string; commit: string | null; artifactSlot?: string };
export type CaseOrigin =
  | { readonly type: "direct"; readonly materialOrigin: "inline" | "file"; readonly artifactSlot?: string }
  | ({ readonly type: "historical" } & Source);
export type Material = { role: "reference-answer" | "hidden-test" | "rubric-context"; visibility: "grader"; path: string; blob?: string; executable?: true; digest: string; base64: string };
export type Binding = { key: string; answerPath?: string; includeTrace?: TraceInclusion; graderRevision: RevisionRef; materialSource?: Source; materials: Material[] };
export type FrozenCase = { key: string; taskRevision: RevisionRef; origin?: CaseOrigin; source?: Source; bindings: Binding[] };
type Published = { suiteId: string; revisionId: string; seq: number; digest: string; caseCount: number };
export type ImportedMaterialInput = {
  readonly role: "reference-answer" | "hidden-test" | "rubric-context";
  readonly path: string;
  readonly digest: string;
  readonly base64: string;
  readonly executable?: true;
  readonly fromFile?: boolean;
};
export type ImportedGraderSpec =
  | { readonly type: "builtin-pi-judge"; readonly name?: string; readonly rubric: string; readonly scale: JsonValue; readonly isolation?: JudgeIsolationMode; readonly provider?: string; readonly model?: string; readonly includeTrace?: TraceInclusion; readonly piSource?: PiSourcePolicy; readonly environment?: string; readonly environmentRevisionId?: string }
  | { readonly type: "rule"; readonly name?: string; readonly operation: "equal-file-bytes" | "file-exists"; readonly pass: string; readonly fail: string }
  | { readonly type: "test"; readonly name?: string; readonly environment: string; readonly environmentRevisionId?: string; readonly commands: string[][]; readonly pass?: string; readonly fail?: string }
  | { readonly type: "ref"; readonly definitionId: string; readonly revisionId?: string };
export type ImportedBindingInput = {
  readonly key: string;
  readonly answerPath?: string;
  readonly includeTrace?: TraceInclusion;
  readonly grader: ImportedGraderSpec;
  readonly materials: readonly ImportedMaterialInput[];
};
export type ImportedCaseInput = {
  readonly key: string;
  readonly kind: TaskKind;
  readonly title: string;
  readonly prompt?: string;
  readonly criteria?: readonly { readonly id?: string; readonly statement: string }[];
  readonly capture?: OutputCaptureMode;
  readonly outputSlot?: string;
  readonly repository?: { readonly remote: string; readonly baseline: string };
  readonly environmentDefinitionId?: string;
  readonly bindings: readonly ImportedBindingInput[];
};
export type ImportSuiteInput = {
  readonly requestId: string;
  readonly format: "grounds.suite-import/v1";
  readonly name: string;
  readonly suiteId?: string;
  readonly expectedSeq: number;
  readonly cases: readonly ImportedCaseInput[];
};
export type ImportedSuite = Published & {
  format: "grounds.evaluation-suite/v2";
  cases: {
    key: string;
    kind: TaskKind;
    origin: "direct";
    taskId: string;
    taskRevisionId: string;
    bindings: { key: string; graderId: string; graderRevisionId: string }[];
  }[];
};
type Measurement = { gradingId: string; suiteId: string; revisionId: string; caseKey: string; runId: string; deliveryId: string; bindingKey: string; result: string; actualDigest: string | null; expectedDigest: string | null };
type SuiteDeps = RequestContext & { archive: CodeArchivePort; repairs: ArchiveRepairs; capture(bytes: Uint8Array): { digest: string; base64: string } };
const measurementArchive = (source: Source) => ({ archiveId: source.archiveId, archiveReceipt: source.archiveReceipt, originalReceipt: source.receipt });
const json = (value: unknown) => value as JsonValue;
const validPath = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\\]/.test(value) && value.split("/").every(part => part && part !== "." && part !== "..");

export function parseSources(input: unknown): Outcome<CaseSource[]> {
  if (!Array.isArray(input) || !input.length) return fail("invalid", "supply at least one case");
  const sources: CaseSource[] = [];
  for (const entry of input) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return fail("invalid", "a case must be an object");
    const { key, runId, deliveryId, bindings } = entry;
    if (![key, runId, deliveryId].every(isId) || !Array.isArray(bindings) || !bindings.length ||
        Object.keys(entry).some(k => !["key","runId","deliveryId","bindings"].includes(k))) return fail("invalid", "a case needs a key, source and one or more bindings");
    const parsed: BindingSource[] = [];
    for (const binding of bindings) {
      if (!binding || typeof binding !== "object" || Object.keys(binding).some(k => !["key","answerPath","grader","referencePath","hiddenTestPaths","materialSource"].includes(k))) return fail("invalid", "unknown grading binding field");
      const { key, grader, referencePath, hiddenTestPaths = [], answerPath, materialSource } = binding;
      if (!isId(key) || (answerPath !== undefined && !validPath(answerPath)) || (referencePath !== undefined && !validPath(referencePath)) ||
          !Array.isArray(hiddenTestPaths) || !hiddenTestPaths.every(validPath) || !unique(hiddenTestPaths)) return fail("invalid", "invalid binding key or file paths");
      if (grader !== undefined && !(grader && isId(grader.definitionId) && isId(grader.revisionId) && Object.keys(grader).every(k => k === "definitionId" || k === "revisionId"))) return fail("invalid", "select an exact grader definition and revision");
      if (materialSource !== undefined && !(materialSource && isId(materialSource.runId) && isId(materialSource.deliveryId) && Object.keys(materialSource).every(k => k === "runId" || k === "deliveryId"))) return fail("invalid", "select a frozen material source run and delivery");
      parsed.push({ key, ...(answerPath ? {answerPath} : {}), hiddenTestPaths, ...(referencePath ? { referencePath } : {}), ...(grader ? { grader } : {}), ...(materialSource ? { materialSource } : {}) });
    }
    if (!unique(parsed, b => b.key)) return fail("invalid", "binding keys must be unique within a case");
    sources.push({ key, runId, deliveryId, bindings: parsed });
  }
  return unique(sources, c => c.key) ? succeed(sources) : fail("invalid", "case keys must be unique");
}

export function casesOf(revision: Revision): FrozenCase[] {
  const content = revision.content as { format?: string; cases?: FrozenCase[] };
  if ((content.format !== "grounds.evaluation-suite/v1" && content.format !== "grounds.evaluation-suite/v2") || !Array.isArray(content.cases)) {
    throw new Error("unsupported evaluation suite snapshot");
  }
  return content.cases;
}

export function caseArtifactSlot(item: FrozenCase): string | undefined {
  if (item.origin?.type === "direct") return item.origin.artifactSlot;
  if (item.origin?.type === "historical") return item.origin.artifactSlot;
  return item.source?.artifactSlot;
}

export function caseHistoricalSource(item: FrozenCase): Source | undefined {
  if (item.origin?.type === "direct") return undefined;
  if (item.origin?.type === "historical") {
    const { type: _type, ...source } = item.origin;
    return source;
  }
  return item.source;
}

export class EvaluationSuites {
  private readonly files:EvaluationFiles;
  constructor(private readonly deps:SuiteDeps) {this.files=new EvaluationFiles(deps.units,deps.archive,deps.hash);}

  private async delivery(runId: string, deliveryId: string, repo: string) {
    const run = await this.deps.units.run("read", r => r.taskRuns.get(runId));
    if (!run) return fail("not-found", "the source run does not exist");
    const item = run.manifest?.items.find(item => item.id === deliveryId);
    if (run.status !== "delivered" || !run.manifest || !item) return fail("conflict", "select a frozen delivery of this run");
    if (item.type==="artifact") {
      const saved=await this.deps.units.run("read",r=>verifiedArtifact(r,run.id,item.id,item.receipt,this.deps.hash));
      if (!saved) return fail("unavailable","the selected artifact cannot be reproduced");
      return succeed({taskRevision:run.taskRevision,item,archive:{id:item.id,receipt:item.receipt,artifactRunId:run.id},
        source:{runId,deliveryId,manifestDigest:run.manifest.digest,receipt:item.receipt,archiveId:item.id,archiveReceipt:item.receipt,commit:null,artifactSlot:saved.slot}});
    }
    const { observation, receipt } = await this.deps.repairs.current(runId, item, repo);
    if (observation.status === null) return fail("unavailable", "the archive endpoint could not confirm reproducibility");
    if (!observation.recordedCommit || (observation.status !== "intact" && observation.status !== "ref-changed")) return fail("unavailable", "the selected delivery cannot be reproduced");
    const archiveId = "activeArchiveId" in observation ? observation.activeArchiveId : item.id;
    return succeed({ taskRevision: run.taskRevision, item, archive: { id: archiveId, receipt }, source: {
      runId, deliveryId, manifestDigest: run.manifest.digest, receipt: item.receipt, archiveId, archiveReceipt: receipt, commit: observation.recordedCommit,
    } });
  }

  // Replay completed operations before any live Git lookup. A second writer
  // racing the first is handled by once() in the final transaction.
  private async replay<T>(requestId: string, kind: string, input: JsonValue): Promise<Outcome<T> | undefined> {
    const prior = await this.deps.units.run("read", r => r.intents.findByRequest(requestId));
    if (!prior) return undefined;
    const digest = digestOf({ kind, input }, this.deps.hash);
    return digest.ok && prior.state === "completed" && prior.requestHash === digest.value ? succeed(prior.result as T) : fail("request-conflict", "operation ID already used");
  }

  async publish(input: { requestId: string; name: string; suiteId?: string; expectedSeq: number; cases: unknown }, repo: string): Promise<Outcome<Published>> {
    if (!isId(input.requestId) || !isText(input.name, 256) || !Number.isSafeInteger(input.expectedSeq) || input.expectedSeq < 0 || (input.suiteId === undefined ? input.expectedSeq !== 0 : !isId(input.suiteId) || input.expectedSeq === 0)) return fail("invalid", "supply a name and a valid suite revision to replace");
    const sources = parseSources(input.cases);
    if (!sources.ok) return sources;
    const request = { requestId: input.requestId, input: json({ ...input, cases: sources.value }), kind: "publish-suite", subject: { type: "suite", id: input.suiteId ?? input.requestId } };
    const replay = await this.replay<Published>(request.requestId, request.kind, request.input);
    if (replay) return replay;
    const cases: (Omit<FrozenCase, "bindings"> & { bindings: (Omit<Binding,"graderRevision"> & { selection: GraderSelection | undefined })[] })[] = [];
    for (const entry of sources.value) {
      const delivery = await this.delivery(entry.runId, entry.deliveryId, repo);
      if (!delivery.ok) return delivery;
      if (entry.bindings.every(binding => binding.materialSource !== undefined)) {
        const sourceTree = await this.files.material(repo, delivery.value.archive, []);
        if (sourceTree.status !== "read") return fail("unavailable", sourceTree.reason);
      }
      const bindings = [];
      for (const binding of entry.bindings) {
        const source = binding.materialSource ? await this.delivery(binding.materialSource.runId, binding.materialSource.deliveryId, repo) : delivery;
        if (!source.ok) return source;
        const paths = [...(binding.referencePath ? [binding.referencePath] : []), ...binding.hiddenTestPaths];
        const files = await this.files.material(repo, source.value.archive, paths);
        if (files.status !== "read") return fail(files.status === "missing" ? "not-found" : files.status, files.reason);
        const materials: Material[] = paths.map((path, i) => {
          const file = files.files.get(path)!;
          return { role: i === 0 && binding.referencePath ? "reference-answer" : "hidden-test", visibility: "grader", path, blob: file.blob, ...(file.executable ? {executable:true as const} : {}), ...this.deps.capture(file.bytes) };
        });
        bindings.push({ key: binding.key, ...(binding.answerPath ? {answerPath:binding.answerPath} : {}), selection: binding.grader, materialSource: source.value.source, materials });
      }
      cases.push({ key: entry.key, taskRevision: delivery.value.taskRevision, source: delivery.value.source, bindings });
    }
    return once<Published>(this.deps, request, async r => {
      const at = this.deps.now();
      const frozen: FrozenCase[] = [];
      for (const entry of cases) {
        const bindings: Binding[] = [];
        for (const { selection, ...binding } of entry.bindings) {
          const resolved = await resolveSuiteGrader(r, this.deps, selection);
          if (!resolved.ok) return resolved;
          const grader = resolved.value.rule;
          if (grader.strategy === "rule" && !binding.answerPath) return fail("invalid", "a file rule needs the path to grade");
          if (grader.strategy !== "rule" && binding.answerPath) return fail("invalid", "a test binding takes its commands from its grader revision");
          const needsReference = grader.strategy === "rule" && grader.operation === "equal-file-bytes";
          if (grader.strategy!=="agent" && needsReference !== binding.materials.some(m => m.role === "reference-answer")) return fail("invalid", "reference answer does not match the grader's input contract");
          bindings.push({ ...binding, graderRevision: resolved.value.ref });
        }
        frozen.push({ ...entry, bindings });
      }
      const id = input.suiteId ?? this.deps.newId();
      let definition = await r.definitions.get(id, { lock: true });
      if (!input.suiteId) {
        const created = createDefinition({ id, name: input.name, kind: "suite", at });
        if (!created.ok) return fromRejection(created.error);
        definition = created.value.state;
        await r.definitions.create(definition);
      }
      if (!definition || definition.kind !== "suite") return fail("not-found", "suite does not exist");
      const content = json({ format: "grounds.evaluation-suite/v1", name: input.name, cases: frozen });
      const next = publishRevision(definition, { at, expectedSeq: input.expectedSeq, revisionId: this.deps.newId(), content }, this.deps.hash);
      if (!next.ok) return fromRejection(next.error);
      const revision = next.value.outcome;
      await r.definitions.save({ ...next.value.state, name: input.name }, definition.version);
      await r.definitions.addRevision(revision);
      return succeed({ suiteId: id, revisionId: revision.id, seq: revision.seq, digest: revision.digest, caseCount: cases.length });
    });
  }

  /** Declarative direct suite import (grounds.suite-import/v1 -> grounds.evaluation-suite/v2).
   * Freezes inline/file-backed coding and working cases in a single idempotent transaction
   * without requiring historical TaskRuns or Git archives for non-Git working tasks. */
  async importSuite(input: ImportSuiteInput): Promise<Outcome<ImportedSuite>> {
    if (input.format !== "grounds.suite-import/v1") return fail("invalid", "unsupported suite import format; expected grounds.suite-import/v1");
    if (!isId(input.requestId) || !isText(input.name, 256) || !Number.isSafeInteger(input.expectedSeq) || input.expectedSeq < 0 ||
        (input.suiteId === undefined ? input.expectedSeq !== 0 : !isId(input.suiteId) || input.expectedSeq === 0)) {
      return fail("invalid", "supply a name and valid suite revision metadata");
    }
    if (!Array.isArray(input.cases) || !input.cases.length) return fail("invalid", "supply at least one case to import");
    if (!unique(input.cases, c => c.key)) return fail("invalid", "case keys must be unique");

    for (const c of input.cases) {
      if (!isId(c.key) || (c.kind !== "coding" && c.kind !== "working") || !isText(c.title, 1024)) {
        return fail("invalid", `invalid case header for ${String(c.key)}`);
      }
      if (c.prompt !== undefined && typeof c.prompt !== "string") return fail("invalid", `case ${c.key} prompt must be text`);
      if (c.capture !== undefined && c.capture !== "final-message" && c.capture !== "files") return fail("invalid", `case ${c.key} capture must be final-message or files`);
      if (c.capture === "final-message" && c.kind !== "working") return fail("invalid", `case ${c.key}: final-message capture is only valid for working tasks`);
      if (c.outputSlot !== undefined && !isId(c.outputSlot)) return fail("invalid", `case ${c.key}: invalid outputSlot`);
      if (c.environmentDefinitionId !== undefined && !isId(c.environmentDefinitionId)) return fail("invalid", `case ${c.key}: invalid environmentDefinitionId`);
      if (c.kind === "coding") {
        if (!c.repository || !isText(c.repository.remote, 2048) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(c.repository.baseline)) {
          return fail("invalid", `coding case ${c.key} requires repository remote and full Git commit baseline`);
        }
      } else if (c.repository !== undefined) {
        return fail("invalid", `working case ${c.key} must not declare a Git repository`);
      }
      if (!Array.isArray(c.bindings) || !c.bindings.length) return fail("invalid", `case ${c.key} requires at least one grading binding`);
      if (!unique(c.bindings, (b: ImportedBindingInput) => b.key)) return fail("invalid", `case ${c.key} binding keys must be unique`);
      for (const b of c.bindings) {
        if (!isId(b.key)) return fail("invalid", `case ${c.key}: invalid binding key`);
        if (b.answerPath !== undefined && !validPath(b.answerPath)) return fail("invalid", `case ${c.key}/${b.key}: invalid answerPath`);
        if (b.includeTrace !== undefined && b.includeTrace !== "none" && b.includeTrace !== "events" && b.includeTrace !== "raw") {
          return fail("invalid", `case ${c.key}/${b.key}: includeTrace must be none, events or raw`);
        }
        if (!Array.isArray(b.materials)) return fail("invalid", `case ${c.key}/${b.key}: materials must be a list`);
        if (!unique(b.materials, (m: ImportedMaterialInput) => `${m.role}:${m.path}`)) return fail("invalid", `case ${c.key}/${b.key}: duplicate material path`);
        for (const m of b.materials) {
          if (!["reference-answer", "hidden-test", "rubric-context"].includes(m.role) || !validPath(m.path) || !isDigest(m.digest) || typeof m.base64 !== "string") {
            return fail("invalid", `case ${c.key}/${b.key}: invalid frozen material metadata`);
          }
        }
      }
    }

    const request = {
      requestId: input.requestId,
      kind: "import-suite",
      input: json(input),
      subject: { type: "suite", id: input.suiteId ?? input.requestId },
    };

    return once<ImportedSuite>(this.deps, request, async r => {
      const at = this.deps.now();
      const graderCache = new Map<string, { ref: RevisionRef; content: Rule | TestGrader | ReturnType<typeof agentGrader> | BuiltinPiJudgeGrader }>();
      const resolveEnvRef = async (envId: string, revId?: string): Promise<Outcome<RevisionRef>> => {
        if (revId) {
          const rev = await r.definitions.getRevision(envId, revId);
          return rev?.kind === "environment" ? succeed(refOf(rev)) : fail("not-found", `environment revision ${envId}@${revId} not found`);
        }
        const def = await r.definitions.get(envId);
        if (!def || def.kind !== "environment" || !def.head.revisionId) return fail("not-found", `published environment ${envId} not found`);
        const rev = await r.definitions.getRevision(def.id, def.head.revisionId);
        return rev ? succeed(refOf(rev)) : fail("not-found", `environment head revision for ${envId} is missing`);
      };

      const resolveOrPublishGrader = async (spec: ImportedGraderSpec, fallbackName: string): Promise<Outcome<{ ref: RevisionRef; strategy: "rule" | "test" | "agent"; operation?: string }>> => {
        if (spec.type === "ref") {
          let rev: Revision | undefined;
          if (spec.revisionId) {
            rev = await r.definitions.getRevision(spec.definitionId, spec.revisionId);
          } else {
            const def = await r.definitions.get(spec.definitionId);
            if (def?.kind === "grader" && def.head.revisionId) rev = await r.definitions.getRevision(def.id, def.head.revisionId);
          }
          if (!rev || rev.kind !== "grader") return fail("not-found", `referenced grader ${spec.definitionId} does not exist`);
          const parsed = fileRule(rev.content) ?? testGrader(rev.content) ?? agentGrader(rev.content) ?? builtinPiJudgeGrader(rev.content);
          if (!parsed) return fail("unsupported", `referenced grader ${spec.definitionId} is not a supported suite grader`);
          return succeed({ ref: refOf(rev), strategy: parsed.strategy, ...(parsed.strategy === "rule" ? { operation: parsed.operation } : {}) });
        }

        let content: Rule | TestGrader | BuiltinPiJudgeGrader;
        let graderName: string;
        if (spec.type === "rule") {
          if (spec.operation !== "equal-file-bytes" && spec.operation !== "file-exists") return fail("invalid", "unsupported rule operation");
          if (!isText(spec.pass, 128) || !isText(spec.fail, 128) || spec.pass === spec.fail) return fail("invalid", "rule grader requires distinct pass/fail labels");
          content = { strategy: "rule", operation: spec.operation, scale: { form: "category", categories: [spec.pass, spec.fail] } };
          graderName = spec.name ?? `${fallbackName}-rule`;
        } else if (spec.type === "test") {
          if (!commandList(spec.commands)) return fail("invalid", "test grader requires ordered command arrays");
          const pass = spec.pass ?? "Pass";
          const failLabel = spec.fail ?? "Fail";
          if (!isText(pass, 128) || !isText(failLabel, 128) || pass === failLabel) return fail("invalid", "test grader requires distinct pass/fail labels");
          const env = await resolveEnvRef(spec.environment, spec.environmentRevisionId);
          if (!env.ok) return env;
          content = {
            strategy: "test",
            environment: env.value,
            environmentRevisionId: env.value.revisionId,
            commands: spec.commands,
            scale: { form: "category", categories: [pass, failLabel] },
          };
          graderName = spec.name ?? `${fallbackName}-test`;
        } else if (spec.type === "builtin-pi-judge") {
          const scale = parseScale(spec.scale);
          if (!scale.ok) return fromRejection(scale.error);
          if (!isText(spec.rubric, 16384)) return fail("invalid", "builtin-pi-judge requires a non-empty rubric");
          const isolation = spec.isolation ?? "auto";
          if (isolation !== "auto" && isolation !== "container-readonly" && isolation !== "text-no-tools") {
            return fail("invalid", "builtin-pi-judge isolation must be auto, container-readonly or text-no-tools");
          }
          if (spec.provider !== undefined && !isText(spec.provider, 128)) return fail("invalid", "invalid judge provider");
          if (spec.model !== undefined && !isText(spec.model, 256)) return fail("invalid", "invalid judge model");
          let envRef: RevisionRef | undefined;
          if (spec.environment) {
            const resolvedEnv = await resolveEnvRef(spec.environment, spec.environmentRevisionId);
            if (!resolvedEnv.ok) return resolvedEnv;
            envRef = resolvedEnv.value;
          }
          const normalizedScale: BuiltinPiJudgeGrader["scale"] =
            scale.value.form === "category"
              ? { form: "category", categories: [...scale.value.categories] }
              : scale.value.form === "numeric"
                ? { form: "numeric", min: scale.value.min, max: scale.value.max }
                : { form: "criteria" };
          content = {
            strategy: "agent",
            builtin: "pi-judge",
            isolation,
            rubric: spec.rubric,
            scale: normalizedScale,
            ...(spec.provider ? { provider: spec.provider } : {}),
            ...(spec.model ? { model: spec.model } : {}),
            ...(spec.includeTrace ? { includeTrace: spec.includeTrace } : {}),
            ...(spec.piSource ? { piSource: spec.piSource } : {}),
            ...(envRef ? { environment: envRef, environmentRevisionId: envRef.revisionId } : {}),
          };
          graderName = spec.name ?? `${input.name}-pi-judge`;
        } else {
          return fail("invalid", "unsupported grader spec type");
        }

        const cacheKey = digestOf({ graderName, content }, this.deps.hash);
        if (!cacheKey.ok) return fromRejection(cacheKey.error);
        const cached = graderCache.get(cacheKey.value);
        if (cached) {
          return succeed({ ref: cached.ref, strategy: content.strategy, ...(content.strategy === "rule" ? { operation: content.operation } : {}) });
        }

        const graderId = this.deps.newId();
        const created = createDefinition({ id: graderId, kind: "grader", name: graderName, at });
        if (!created.ok) return fromRejection(created.error);
        const published = publishRevision(created.value.state, { revisionId: this.deps.newId(), expectedSeq: 0, content: json(content), at }, this.deps.hash);
        if (!published.ok) return fromRejection(published.error);
        await r.definitions.create(created.value.state);
        await r.definitions.save(published.value.state, created.value.state.version);
        await r.definitions.addRevision(published.value.outcome);
        const ref = refOf(published.value.outcome);
        graderCache.set(cacheKey.value, { ref, content });
        return succeed({ ref, strategy: content.strategy, ...(content.strategy === "rule" ? { operation: content.operation } : {}) });
      };

      const frozenCases: FrozenCase[] = [];
      const importedCases: ImportedSuite["cases"][number][] = [];

      for (const entry of input.cases) {
        if (entry.environmentDefinitionId) {
          const envDef = await r.definitions.get(entry.environmentDefinitionId);
          if (!envDef || envDef.kind !== "environment" || !envDef.head.revisionId) {
            return fail("not-found", `case ${entry.key}: environment ${entry.environmentDefinitionId} is not published`);
          }
        }
        const capture = entry.capture ?? (entry.kind === "working" ? "final-message" : undefined);
        const outputs = entry.kind === "working"
          ? (capture === "final-message" ? finalMessageOutputs(entry.outputSlot ?? "answer") : (entry.outputSlot ? [{ key: entry.outputSlot, required: true, capture: "files" as const }] : defaultWorkingOutputs()))
          : undefined;
        const criteria = (entry.criteria ?? []).map(c => ({ id: c.id ?? this.deps.newId(), statement: c.statement }));
        const taskContent: Record<string, JsonValue> = {
          kind: entry.kind,
          schemaVersion: 1,
          summary: entry.title,
          criteria,
          ...(entry.prompt !== undefined ? { context: entry.prompt } : {}),
          ...(outputs ? { outputs } : {}),
          ...(entry.repository ? { repository: entry.repository } : {}),
          ...(entry.environmentDefinitionId ? { environmentDefinitionId: entry.environmentDefinitionId } : {}),
        };
        const taskId = this.deps.newId();
        const taskDef = createDefinition({ id: taskId, kind: "task", name: `${input.name}/${entry.key}`.slice(0, 256), at });
        if (!taskDef.ok) return fromRejection(taskDef.error);
        const taskRev = publishRevision(taskDef.value.state, { revisionId: this.deps.newId(), expectedSeq: 0, content: taskContent, at }, this.deps.hash);
        if (!taskRev.ok) return fromRejection(taskRev.error);
        await r.definitions.create(taskDef.value.state);
        await r.definitions.save(taskRev.value.state, taskDef.value.state.version);
        await r.definitions.addRevision(taskRev.value.outcome);
        const taskRevision = refOf(taskRev.value.outcome);

        const frozenBindings: Binding[] = [];
        const importedBindings: { key: string; graderId: string; graderRevisionId: string }[] = [];
        let hasFileMaterial = false;
        for (const b of entry.bindings) {
          const resolved = await resolveOrPublishGrader(b.grader, `${input.name}-${entry.key}-${b.key}`);
          if (!resolved.ok) return resolved;
          if (resolved.value.strategy === "rule" && !b.answerPath) {
            return fail("invalid", `case ${entry.key}/${b.key}: rule grader requires answerPath`);
          }
          if (resolved.value.strategy !== "rule" && b.answerPath) {
            return fail("invalid", `case ${entry.key}/${b.key}: non-rule grader must not set answerPath`);
          }
          const needsReference = resolved.value.strategy === "rule" && resolved.value.operation === "equal-file-bytes";
          if (resolved.value.strategy !== "agent" && needsReference !== b.materials.some(m => m.role === "reference-answer")) {
            return fail("invalid", `case ${entry.key}/${b.key}: reference answer does not match grader contract`);
          }
          const materials: Material[] = b.materials.map(m => {
            if (m.fromFile) hasFileMaterial = true;
            return {
              role: m.role,
              visibility: "grader" as const,
              path: m.path,
              ...(m.executable ? { executable: true as const } : {}),
              digest: m.digest,
              base64: m.base64,
            };
          });
          frozenBindings.push({
            key: b.key,
            ...(b.answerPath ? { answerPath: b.answerPath } : {}),
            ...(b.includeTrace ? { includeTrace: b.includeTrace } : {}),
            graderRevision: resolved.value.ref,
            materials,
          });
          importedBindings.push({
            key: b.key,
            graderId: resolved.value.ref.definitionId,
            graderRevisionId: resolved.value.ref.revisionId,
          });
        }

        const artifactSlot = entry.kind === "working" ? outputs?.[0]?.key : undefined;
        frozenCases.push({
          key: entry.key,
          taskRevision,
          origin: {
            type: "direct",
            materialOrigin: hasFileMaterial ? "file" : "inline",
            ...(artifactSlot ? { artifactSlot } : {}),
          },
          bindings: frozenBindings,
        });
        importedCases.push({
          key: entry.key,
          kind: entry.kind,
          origin: "direct",
          taskId,
          taskRevisionId: taskRevision.revisionId,
          bindings: importedBindings,
        });
      }

      const id = input.suiteId ?? this.deps.newId();
      let definition = await r.definitions.get(id, { lock: true });
      if (!input.suiteId) {
        const created = createDefinition({ id, name: input.name, kind: "suite", at });
        if (!created.ok) return fromRejection(created.error);
        definition = created.value.state;
        await r.definitions.create(definition);
      }
      if (!definition || definition.kind !== "suite") return fail("not-found", "suite does not exist");
      const content = json({ format: "grounds.evaluation-suite/v2", name: input.name, cases: frozenCases });
      const next = publishRevision(definition, { at, expectedSeq: input.expectedSeq, revisionId: this.deps.newId(), content }, this.deps.hash);
      if (!next.ok) return fromRejection(next.error);
      const revision = next.value.outcome;
      await r.definitions.save({ ...next.value.state, name: input.name }, definition.version);
      await r.definitions.addRevision(revision);
      return succeed({
        format: "grounds.evaluation-suite/v2" as const,
        suiteId: id,
        revisionId: revision.id,
        seq: revision.seq,
        digest: revision.digest,
        caseCount: frozenCases.length,
        cases: importedCases,
      });
    });
  }

  private async snapshot(id: string, seq: number) {
    return this.deps.units.run("read", async r => {
      const revision = await r.definitions.getRevisionBySeq(id, seq);
      return revision?.kind === "suite" ? revision : undefined;
    });
  }

  async show(id: string, seq: number) {
    const revision = await this.snapshot(id, seq);
    if (!revision) return fail("not-found", "suite revision does not exist");
    const cases = casesOf(revision).map(c => ({ ...c, bindings: c.bindings.map(b => ({ ...b, materials: b.materials.map(({ base64, ...metadata }) => metadata) })) }));
    return succeed({ suite: refOf(revision), name: (revision.content as {name: string}).name, cases });
  }

  async list() {
    return this.deps.units.run("read", async r => succeed({ suites: (await r.definitions.list("suite")).map(d => ({ id: d.id, name: d.name, head: d.head })) }));
  }

  private async score(repo: string, archive:SelectedArchive, path: string, rule: Rule, expectedDigest: string | null) {
    const file = await this.files.digest(repo, archive, path);
    if (file.status !== "read" && file.status !== "missing") return fail(file.status, file.reason);
    const actualDigest = file.status === "read" ? file.digest : null;
    const passes = rule.operation === "file-exists" ? actualDigest !== null : actualDigest !== null && actualDigest === expectedDigest;
    return succeed({ result: rule.scale.categories[passes ? 0 : 1]!, actualDigest, expectedDigest });
  }

  private async record(r: WorkRepositories, item: DeliveryItem, origin: GradingOrigin, revision: RevisionRef, rule: Rule,
    result: string, materials: { id: string; digest: string }[]) {
    const digest = digestOf(json(item), this.deps.hash);
    if (!digest.ok) return fromRejection(digest.error);
    const at = this.deps.now(), gradingId = this.deps.newId();
    const created = createGrading({ id: gradingId, purpose: "measure", origin, graderRevision: revision, grader: rule,
      requestSeq: await r.sequences.next(GRADING_REQUEST_COUNTER), targets: [{ type: item.type, id: item.id, digest: digest.value }], materials, at });
    if (!created.ok) return fromRejection(created.error);
    const completed = submitGrade(created.value.state, { grade: { form: "category", category: result }, at });
    if (!completed.ok) return fromRejection(completed.error);
    await r.gradings.create(created.value.state);
    await r.gradings.save(completed.value.state, created.value.state.version);
    return succeed(gradingId);
  }

  async measureDirect(input: { requestId: string; runId: string; deliveryId: string; answerPath: string; grader: GraderSelection;
    reference?: DeliverySelection & { path: string } }, repo: string) {
    type DirectResult = { gradingId: string; runId: string; deliveryId: string; result: string; actualDigest: string | null; expectedDigest: string | null };
    if (!validPath(input.answerPath) || (input.reference && !validPath(input.reference.path))) return fail("invalid", "select a relative regular file path");
    const request = { requestId: input.requestId, input: json(input), kind: "measure-direct", subject: { type: "task_run", id: input.runId } };
    const replay = await this.replay<DirectResult>(request.requestId, request.kind, request.input);
    if (replay) return replay;
    const chosen = await this.deps.units.run("read", r => resolveRule(r, this.deps, input.grader));
    if (!chosen.ok) return chosen;
    if ((chosen.value.rule.operation === "equal-file-bytes") !== !!input.reference) return fail("invalid", "reference answer does not match the grader's input contract");
    const target = await this.delivery(input.runId, input.deliveryId, repo);
    if (!target.ok) return target;
    let reference;
    if (input.reference) {
      const source = await this.delivery(input.reference.runId, input.reference.deliveryId, repo);
      if (!source.ok) return source;
      const file = await this.files.digest(repo, source.value.archive, input.reference.path);
      if (file.status !== "read") return fail(file.status === "missing" ? "not-found" : file.status, file.reason);
      reference = { archive: measurementArchive(source.value.source), taskRunId: input.reference.runId, deliveryId: input.reference.deliveryId, path: input.reference.path, digest: file.digest };
    }
    const basis = reference;
    const scored = await this.score(repo, target.value.archive, input.answerPath, chosen.value.rule, basis?.digest ?? null);
    if (!scored.ok) return scored;
    return once<DirectResult>(this.deps, request, async r => {
      const origin: GradingOrigin = { type: "standalone", direct: { archive: measurementArchive(target.value.source), taskRunId: input.runId, answerPath: input.answerPath, actualDigest: scored.value.actualDigest, ...(basis ? { reference: basis } : {}) } };
      const recorded = await this.record(r, target.value.item, origin, chosen.value.ref, chosen.value.rule, scored.value.result, basis ? [{ id: "reference-answer", digest: basis.digest }] : []);
      return recorded.ok ? succeed({ gradingId: recorded.value, runId: input.runId, deliveryId: input.deliveryId, ...scored.value }) : recorded;
    });
  }

  async measure(input: { requestId: string; suiteId: string; seq: number; caseKey: string; bindingKey?: string; runId: string; deliveryId: string }, repo: string): Promise<Outcome<Measurement | AcceptedTest>> {
    const request = { requestId: input.requestId, input: json(input), kind: "measure-file-match", subject: {type: "task_run", id: input.runId} };
    const replay = await this.replay<Measurement | AcceptedTest>(request.requestId, request.kind, request.input);
    if (replay) return replay;
    const revision = await this.snapshot(input.suiteId, input.seq);
    if (!revision) return fail("not-found", "suite revision does not exist");
    const selected = casesOf(revision).find(c => c.key === input.caseKey);
    if (!selected) return fail("not-found", "case is absent from the suite revision");
    const binding = input.bindingKey ? selected.bindings.find(b => b.key === input.bindingKey) : selected.bindings.length === 1 ? selected.bindings[0] : undefined;
    if (!binding) return fail("invalid", "select one of this case's grading bindings");
    const graderRevision = await this.deps.units.run("read", r => r.definitions.getRevision(binding.graderRevision.definitionId, binding.graderRevision.revisionId));
    const rule = graderRevision && fileRule(graderRevision.content);
    const test = graderRevision && (testGrader(graderRevision.content) ?? agentGrader(graderRevision.content) ?? builtinPiJudgeGrader(graderRevision.content));
    if (!graderRevision || !sameRef(refOf(graderRevision), binding.graderRevision) || (!rule && !test)) return fail("unsupported", "the frozen grader revision cannot be loaded");
    const delivery = await this.delivery(input.runId, input.deliveryId, repo);
    if (!delivery.ok) return delivery;
    if (!sameRef(delivery.value.taskRevision, selected.taskRevision)) return fail("conflict", "delivery uses a different task revision");
    const expectedSlot = caseArtifactSlot(selected), currentSource: Source = delivery.value.source;
    if (expectedSlot !== currentSource.artifactSlot) return fail("conflict", "delivery does not match the frozen output slot");
    if (test) {
      const source = delivery.value.source;
      const plan = {suite:refOf(revision), caseKey:selected.key, bindingKey:binding.key, runId:input.runId,
        deliveryId:input.deliveryId, commit:source.commit, archiveId:source.archiveId, receipt:source.archiveReceipt, repository:repo};
      const baseMaterials = binding.materials.map((m, ordinal) => ({id:"suite-material-" + ordinal, digest:m.digest}));
      const effectiveTrace: TraceInclusion = binding.includeTrace ?? ("builtin" in test ? (test.includeTrace ?? "none") : "none");
      return once(this.deps, request, async r => {
        const run = effectiveTrace !== "none" ? await r.taskRuns.get(input.runId) : undefined;
        const traceMats = run && effectiveTrace !== "none" ? await workerTraceMaterials(r, run, effectiveTrace) : [];
        return admitTestMeasurement(this.deps, r, plan, delivery.value.item, test, binding.graderRevision, [...baseMaterials, ...traceMats]);
      });
    }
    if (!rule) return fail("unsupported", "the selected rule is unavailable");
    const expected = binding.materials.find(m => m.role === "reference-answer");
    if (!binding.answerPath) return fail("invalid", "the file rule has no target path");
    const scored = await this.score(repo, delivery.value.archive, binding.answerPath, rule, expected?.digest ?? null);
    if (!scored.ok) return scored;
    return once<Measurement>(this.deps, request, async r => {
      const origin: GradingOrigin = { type: "standalone", historical: { taskRunId: input.runId, caseKey: input.caseKey, bindingKey: binding.key, suite: refOf(revision) } };
      const materials = [...(expected ? [{ id: "reference-answer", digest: expected.digest }] : []), { id: "suite-snapshot", digest: revision.digest }];
      const recorded = await this.record(r, delivery.value.item, origin, binding.graderRevision, rule, scored.value.result, materials);
      return recorded.ok ? succeed({ gradingId: recorded.value, suiteId: input.suiteId, revisionId: revision.id, caseKey: selected.key,
        runId: input.runId, deliveryId: delivery.value.item.id, bindingKey: binding.key, ...scored.value }) : recorded;
    });
  }
}
