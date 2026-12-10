// Declarative JSON/YAML suite import loader for `grounds suite import <file>`.
// Reads and validates the external manifest and referenced files before entering
// the ledger transaction, producing a self-contained ImportSuiteInput.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { validation } from "../../errors.js";
import { safeYAMLToJS } from "../../yaml-safe.js";
import type { JsonValue, OutputCaptureMode, TaskKind } from "../domain/index.js";
import type {
  ImportedBindingInput,
  ImportedCaseInput,
  ImportedGraderSpec,
  ImportedMaterialInput,
  ImportSuiteInput,
} from "../application/evaluation-suites.js";
import type { JudgeIsolationMode, PiSourcePolicy, TraceInclusion } from "../application/rule-definitions.js";

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function sha256(bytes: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function captureBytes(bytes: Uint8Array): { digest: string; base64: string } {
  return { digest: sha256(bytes), base64: Buffer.from(bytes).toString("base64") };
}

function resolveContainedFile(baseDir: string, fileRef: string, field: string): { absolute: string; relPath: string; bytes: Buffer; executable?: true } {
  if (typeof fileRef !== "string" || !fileRef.trim()) throw validation(field, "expected a non-empty file path");
  const absolute = isAbsolute(fileRef) ? resolve(fileRef) : resolve(baseDir, fileRef);
  let stats;
  try { stats = statSync(absolute); } catch { throw validation(field, `file does not exist: ${fileRef}`); }
  if (!stats.isFile()) throw validation(field, `expected a regular file: ${fileRef}`);
  const bytes = readFileSync(absolute);
  const rel = relative(baseDir, absolute).replaceAll("\\", "/");
  const relPath = !rel || rel.startsWith("..") || isAbsolute(rel) ? basename(absolute) : rel;
  const executable = (stats.mode & 0o111) !== 0 ? true as const : undefined;
  return { absolute, relPath, bytes, ...(executable ? { executable } : {}) };
}

function parseGraderSpec(raw: unknown, baseDir: string, field: string): ImportedGraderSpec {
  if (typeof raw === "string" && raw.startsWith("ref:")) {
    const definitionId = raw.slice("ref:".length).trim();
    if (!definitionId) throw validation(field, "ref:<graderId> requires a grader identifier");
    return { type: "ref", definitionId };
  }
  if (!isObject(raw) || typeof raw.type !== "string") {
    throw validation(field, "grader must be an object with type builtin-pi-judge, rule, test, or ref");
  }
  if (raw.type.startsWith("ref:")) {
    const definitionId = raw.type.slice("ref:".length).trim();
    if (!definitionId) throw validation(field, "ref:<graderId> requires a grader identifier");
    return {
      type: "ref",
      definitionId,
      ...(typeof raw.revisionId === "string" ? { revisionId: raw.revisionId } : {}),
    };
  }
  switch (raw.type) {
    case "ref": {
      if (typeof raw.definitionId !== "string" || !raw.definitionId.trim()) {
        throw validation(field, "ref grader requires definitionId");
      }
      return {
        type: "ref",
        definitionId: raw.definitionId,
        ...(typeof raw.revisionId === "string" ? { revisionId: raw.revisionId } : {}),
      };
    }
    case "rule": {
      const operation = raw.operation;
      if (operation !== "equal-file-bytes" && operation !== "file-exists") {
        throw validation(field, "rule grader operation must be equal-file-bytes or file-exists");
      }
      const pass = typeof raw.pass === "string" ? raw.pass : "Pass";
      const fail = typeof raw.fail === "string" ? raw.fail : "Fail";
      return {
        type: "rule",
        ...(typeof raw.name === "string" ? { name: raw.name } : {}),
        operation,
        pass,
        fail,
      };
    }
    case "test": {
      if (typeof raw.environment !== "string" || !raw.environment.trim()) {
        throw validation(field, "test grader requires environment definition ID");
      }
      if (!Array.isArray(raw.commands) || !raw.commands.length) {
        throw validation(field, "test grader requires commands");
      }
      return {
        type: "test",
        ...(typeof raw.name === "string" ? { name: raw.name } : {}),
        environment: raw.environment,
        ...(typeof raw.environmentRevisionId === "string" ? { environmentRevisionId: raw.environmentRevisionId } : {}),
        commands: raw.commands as string[][],
        ...(typeof raw.pass === "string" ? { pass: raw.pass } : {}),
        ...(typeof raw.fail === "string" ? { fail: raw.fail } : {}),
      };
    }
    case "builtin-pi-judge": {
      let rubric = typeof raw.rubric === "string" ? raw.rubric : undefined;
      if (!rubric && typeof raw.rubricFile === "string") {
        rubric = resolveContainedFile(baseDir, raw.rubricFile, `${field}.rubricFile`).bytes.toString("utf8");
      }
      if (!rubric || !rubric.trim()) throw validation(field, "builtin-pi-judge requires rubric or rubricFile");
      if (!raw.scale) throw validation(field, "builtin-pi-judge requires scale");
      const isolation = raw.isolation as JudgeIsolationMode | undefined;
      if (isolation !== undefined && isolation !== "auto" && isolation !== "container-readonly" && isolation !== "text-no-tools") {
        throw validation(field, "builtin-pi-judge isolation must be auto, container-readonly or text-no-tools");
      }
      const includeTrace = raw.includeTrace as TraceInclusion | undefined;
      if (includeTrace !== undefined && includeTrace !== "none" && includeTrace !== "events" && includeTrace !== "raw") {
        throw validation(field, "builtin-pi-judge includeTrace must be none, events or raw");
      }
      const piSource = raw.piSource as PiSourcePolicy | undefined;
      if (piSource !== undefined && piSource !== "auto" && piSource !== "bundled" && piSource !== "image" && piSource !== "override") {
        throw validation(field, "builtin-pi-judge piSource must be auto, bundled, image or override");
      }
      return {
        type: "builtin-pi-judge",
        ...(typeof raw.name === "string" ? { name: raw.name } : {}),
        rubric,
        scale: raw.scale as JsonValue,
        ...(isolation ? { isolation } : {}),
        ...(includeTrace ? { includeTrace } : {}),
        ...(piSource ? { piSource } : {}),
        ...(typeof raw.provider === "string" ? { provider: raw.provider } : {}),
        ...(typeof raw.model === "string" ? { model: raw.model } : {}),
        ...(typeof raw.environment === "string" ? { environment: raw.environment } : {}),
        ...(typeof raw.environmentRevisionId === "string" ? { environmentRevisionId: raw.environmentRevisionId } : {}),
      };
    }
    default:
      throw validation(field, `unsupported grader type: ${raw.type}`);
  }
}

function collectMaterials(entry: Record<string, unknown>, baseDir: string, prefix: string): ImportedMaterialInput[] {
  const materials: ImportedMaterialInput[] = [];
  if (typeof entry.referenceAnswer === "string") {
    const bytes = Buffer.from(entry.referenceAnswer, "utf8");
    materials.push({
      role: "reference-answer",
      path: "reference-answer.md",
      ...captureBytes(bytes),
      fromFile: false,
    });
  } else if (typeof entry.referenceAnswerFile === "string") {
    const file = resolveContainedFile(baseDir, entry.referenceAnswerFile, `${prefix}.referenceAnswerFile`);
    materials.push({
      role: "reference-answer",
      path: file.relPath,
      ...captureBytes(file.bytes),
      ...(file.executable ? { executable: true } : {}),
      fromFile: true,
    });
  }
  if (entry.hiddenTests !== undefined) {
    if (!Array.isArray(entry.hiddenTests)) throw validation(`${prefix}.hiddenTests`, "expected a list of file paths");
    for (let i = 0; i < entry.hiddenTests.length; i++) {
      const file = resolveContainedFile(baseDir, String(entry.hiddenTests[i] ?? ""), `${prefix}.hiddenTests[${i}]`);
      materials.push({
        role: "hidden-test",
        path: file.relPath,
        ...captureBytes(file.bytes),
        ...(file.executable ? { executable: true } : {}),
        fromFile: true,
      });
    }
  }
  if (entry.rubricContextFiles !== undefined) {
    if (!Array.isArray(entry.rubricContextFiles)) throw validation(`${prefix}.rubricContextFiles`, "expected a list of file paths");
    for (let i = 0; i < entry.rubricContextFiles.length; i++) {
      const file = resolveContainedFile(baseDir, String(entry.rubricContextFiles[i] ?? ""), `${prefix}.rubricContextFiles[${i}]`);
      materials.push({
        role: "rubric-context",
        path: file.relPath,
        ...captureBytes(file.bytes),
        ...(file.executable ? { executable: true } : {}),
        fromFile: true,
      });
    }
  }
  return materials;
}

export function parseSuiteImportText(params: {
  text: string;
  formatHint?: "json" | "yaml";
  baseDir?: string;
  requestId: string;
  nameOverride?: string;
  suiteId?: string;
  expectedSeq: number;
}): ImportSuiteInput {
  const baseDir = params.baseDir ?? process.cwd();
  let doc: unknown;
  if (params.formatHint === "json" || params.text.trimStart().startsWith("{")) {
    try { doc = JSON.parse(params.text); } catch { throw validation("file", "invalid JSON suite import document"); }
  } else {
    doc = safeYAMLToJS<unknown>(Buffer.from(params.text, "utf8"), "file");
  }
  return buildSuiteImportInput(doc, baseDir, params);
}

export function loadSuiteImportFile(params: {
  filePath: string;
  requestId: string;
  nameOverride?: string;
  suiteId?: string;
  expectedSeq: number;
}): ImportSuiteInput {
  const absoluteFile = resolve(params.filePath);
  const baseDir = dirname(absoluteFile);
  let rawBytes: Buffer;
  try { rawBytes = readFileSync(absoluteFile); } catch { throw validation("file", `cannot read suite import file: ${params.filePath}`); }

  let doc: unknown;
  const lower = absoluteFile.toLowerCase();
  if (lower.endsWith(".json")) {
    try { doc = JSON.parse(rawBytes.toString("utf8")); } catch { throw validation("file", "invalid JSON suite import document"); }
  } else {
    doc = safeYAMLToJS<unknown>(rawBytes, "file");
  }
  return buildSuiteImportInput(doc, baseDir, params);
}

function buildSuiteImportInput(
  doc: unknown,
  baseDir: string,
  params: { requestId: string; nameOverride?: string; suiteId?: string; expectedSeq: number },
): ImportSuiteInput {

  if (!isObject(doc)) throw validation("file", "suite import document must be an object");
  if (doc.format !== "grounds.suite-import/v1") {
    throw validation(
      "format",
      'expected format: grounds.suite-import/v1 (minimal YAML: format: grounds.suite-import/v1, name: my-suite, cases: [{ key: c1, title: "...", prompt: "..." }])',
    );
  }
  const name = params.nameOverride ?? (typeof doc.name === "string" ? doc.name : "");
  if (!name.trim()) throw validation("name", "suite name is required");

  const defaults = isObject(doc.defaults) ? doc.defaults : {};
  const defaultKind = defaults.kind as TaskKind | undefined;
  const defaultCapture = defaults.capture as OutputCaptureMode | undefined;
  const defaultEnvironment = typeof defaults.environment === "string" ? defaults.environment : undefined;
  const defaultIncludeTrace = defaults.includeTrace as TraceInclusion | undefined;
  if (defaultIncludeTrace !== undefined && defaultIncludeTrace !== "none" && defaultIncludeTrace !== "events" && defaultIncludeTrace !== "raw") {
    throw validation("defaults.includeTrace", "must be none, events or raw");
  }
  const defaultGrader = defaults.grader !== undefined ? parseGraderSpec(defaults.grader, baseDir, "defaults.grader") : undefined;

  if (!Array.isArray(doc.cases) || !doc.cases.length) {
    throw validation("cases", "suite import must include at least one case");
  }

  const cases: ImportedCaseInput[] = [];
  for (let i = 0; i < doc.cases.length; i++) {
    const entry = doc.cases[i];
    const prefix = `cases[${i}]`;
    if (!isObject(entry)) throw validation(prefix, "each case must be an object");
    const key = typeof entry.key === "string" ? entry.key : "";
    const title = typeof entry.title === "string" ? entry.title : "";
    const kind = (entry.kind ?? defaultKind ?? "working") as TaskKind;
    if (kind !== "coding" && kind !== "working") throw validation(`${prefix}.kind`, "must be coding or working");
    const capture = (entry.capture ?? (kind === "working" ? (defaultCapture ?? "final-message") : undefined)) as OutputCaptureMode | undefined;
    const outputSlot = typeof entry.outputSlot === "string" ? entry.outputSlot : undefined;
    const environmentDefinitionId = typeof entry.environment === "string" ? entry.environment : defaultEnvironment;
    const prompt = typeof entry.prompt === "string" ? entry.prompt : undefined;

    let criteria: { id?: string; statement: string }[] | undefined;
    if (entry.criteria !== undefined) {
      if (!Array.isArray(entry.criteria)) throw validation(`${prefix}.criteria`, "criteria must be a list");
      criteria = entry.criteria.map((c, j) => {
        if (typeof c === "string") return { statement: c };
        if (isObject(c) && typeof c.statement === "string") {
          return { ...(typeof c.id === "string" ? { id: c.id } : {}), statement: c.statement };
        }
        throw validation(`${prefix}.criteria[${j}]`, "criterion must be a string or { id?, statement }");
      });
    }

    let repository: { remote: string; baseline: string } | undefined;
    if (kind === "coding") {
      if (isObject(entry.repository)) {
        const remote = typeof entry.repository.remote === "string" ? entry.repository.remote : "";
        const baseline = typeof entry.repository.baseline === "string" ? entry.repository.baseline : "";
        repository = { remote, baseline };
      } else {
        const remote = typeof entry.repository === "string" ? entry.repository : "";
        const baseline = typeof entry.baseline === "string" ? entry.baseline : "";
        repository = { remote, baseline };
      }
      if (!repository.remote || !repository.baseline) {
        throw validation(`${prefix}.repository`, "coding case requires repository and baseline commit");
      }
    }

    const caseMaterials = collectMaterials(entry, baseDir, prefix);
    const bindings: ImportedBindingInput[] = [];
    if (Array.isArray(entry.bindings) && entry.bindings.length > 0) {
      for (let b = 0; b < entry.bindings.length; b++) {
        const rawBinding = entry.bindings[b];
        const bPrefix = `${prefix}.bindings[${b}]`;
        if (!isObject(rawBinding) || typeof rawBinding.key !== "string") {
          throw validation(bPrefix, "each binding must be an object with a key");
        }
        const grader = rawBinding.grader !== undefined
          ? parseGraderSpec(rawBinding.grader, baseDir, `${bPrefix}.grader`)
          : defaultGrader;
        if (!grader) throw validation(`${bPrefix}.grader`, "binding requires a grader or defaults.grader");
        const bindingMaterials = [...caseMaterials, ...collectMaterials(rawBinding, baseDir, bPrefix)];
        const bindingTrace = (rawBinding.includeTrace ?? entry.includeTrace ?? defaultIncludeTrace) as TraceInclusion | undefined;
        if (bindingTrace !== undefined && bindingTrace !== "none" && bindingTrace !== "events" && bindingTrace !== "raw") {
          throw validation(`${bPrefix}.includeTrace`, "must be none, events or raw");
        }
        bindings.push({
          key: rawBinding.key,
          ...(typeof rawBinding.answerPath === "string" ? { answerPath: rawBinding.answerPath } : {}),
          ...(bindingTrace ? { includeTrace: bindingTrace } : {}),
          grader,
          materials: bindingMaterials,
        });
      }
    } else {
      const grader = entry.grader !== undefined
        ? parseGraderSpec(entry.grader, baseDir, `${prefix}.grader`)
        : defaultGrader;
      if (!grader) throw validation(`${prefix}.grader`, "case requires a grader or defaults.grader");
      const caseTrace = (entry.includeTrace ?? defaultIncludeTrace) as TraceInclusion | undefined;
      if (caseTrace !== undefined && caseTrace !== "none" && caseTrace !== "events" && caseTrace !== "raw") {
        throw validation(`${prefix}.includeTrace`, "must be none, events or raw");
      }
      bindings.push({
        key: typeof entry.bindingKey === "string" ? entry.bindingKey : "default",
        ...(typeof entry.answerPath === "string" ? { answerPath: entry.answerPath } : {}),
        ...(caseTrace ? { includeTrace: caseTrace } : {}),
        grader,
        materials: caseMaterials,
      });
    }

    cases.push({
      key,
      kind,
      title,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(criteria ? { criteria } : {}),
      ...(capture ? { capture } : {}),
      ...(outputSlot ? { outputSlot } : {}),
      ...(repository ? { repository } : {}),
      ...(environmentDefinitionId ? { environmentDefinitionId } : {}),
      bindings,
    });
  }

  return {
    requestId: params.requestId,
    format: "grounds.suite-import/v1",
    name,
    ...(params.suiteId ? { suiteId: params.suiteId } : {}),
    expectedSeq: params.expectedSeq,
    cases,
  };
}
