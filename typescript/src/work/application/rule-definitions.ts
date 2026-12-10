// Versioned, declarative file rules. Operators are implemented by Grounds;
// publishing a rule never runs user-provided code.
import { createDefinition, isId, isText, publishRevision, parseScale, refOf, type JsonValue, type Scale } from "../domain/index.js";
import type { WorkRepositories } from "../ports/index.js";
import { ensureFileMatchGrader } from "./builtin-grader.js";
import { fail, fromRejection, succeed } from "./outcome.js";
import { once, type RequestContext } from "./requests.js";

export type RuleOperation = "equal-file-bytes" | "file-exists";
export type Rule = { strategy: "rule"; operation: RuleOperation; scale: { form: "category"; categories: string[] } };
export type GraderSelection = { definitionId: string; revisionId: string };

export function fileRule(content: JsonValue): Rule | undefined {
  const rule = content as Partial<Rule> | null;
  if (rule?.strategy !== "rule" || !["equal-file-bytes", "file-exists"].includes(rule.operation ?? "") ||
      rule.scale?.form !== "category" || rule.scale.categories.length !== 2 || rule.scale.categories[0] === rule.scale.categories[1]) return undefined;
  return rule as Rule;
}

export async function resolveRule(r: WorkRepositories, ctx: RequestContext, selection?: GraderSelection) {
  if (selection) {
    const revision = await r.definitions.getRevision(selection.definitionId, selection.revisionId);
    if (!revision || revision.kind !== "grader") return fail("not-found", "selected grader revision does not exist");
    const ref = refOf(revision);
    const rule = fileRule(revision.content);
    return rule ? succeed({ ref, rule }) : fail("unsupported", "this grader does not implement a supported file rule");
  }
  const builtin = await ensureFileMatchGrader(r, ctx.hash, ctx.now());
  if (!builtin.ok) return builtin;
  const revision = await r.definitions.getRevision(builtin.value.definitionId, builtin.value.revisionId);
  return succeed({ ref: builtin.value, rule: fileRule(revision!.content)! });
}

type DefinitionInput = {requestId:string;name:string;graderId?:string;expectedSeq:number};
type GraderInput = DefinitionInput & {pass:string;fail:string};
export type TestGrader = {strategy:"test"; environmentRevisionId:string; environment: {[K in keyof ReturnType<typeof refOf>]: ReturnType<typeof refOf>[K]}; commands:string[][]; scale: Rule["scale"]};

export type AgentGrader = {
  strategy:"agent"; environmentRevisionId:string; environment:TestGrader["environment"]; agent:TestGrader["environment"];
  rubric:string; scale:Rule["scale"]|{form:"numeric";min:number;max:number};
};

export type JudgeIsolationMode = "auto" | "container-readonly" | "text-no-tools";
export type ResolvedJudgeIsolation = "container-readonly" | "text-no-tools";
export type TraceInclusion = "none" | "events" | "raw";
export type PiSourcePolicy = "auto" | "bundled" | "image" | "override";

export type BuiltinPiJudgeGrader = {
  strategy: "agent";
  builtin: "pi-judge";
  isolation: JudgeIsolationMode;
  rubric: string;
  scale: { form: "category"; categories: string[] } | { form: "numeric"; min: number; max: number } | { form: "criteria" };
  provider?: string;
  model?: string;
  includeTrace?: TraceInclusion;
  piSource?: PiSourcePolicy;
  environment?: TestGrader["environment"];
  environmentRevisionId?: string;
};

export function builtinPiJudgeGrader(content: JsonValue): BuiltinPiJudgeGrader | undefined {
  const grader = content as Partial<BuiltinPiJudgeGrader> | null;
  if (grader?.strategy !== "agent" || grader.builtin !== "pi-judge") return undefined;
  if (grader.isolation !== "auto" && grader.isolation !== "container-readonly" && grader.isolation !== "text-no-tools") return undefined;
  if (!isText(grader.rubric, 16384)) return undefined;
  if (grader.provider !== undefined && !isText(grader.provider, 128)) return undefined;
  if (grader.model !== undefined && !isText(grader.model, 256)) return undefined;
  if (grader.includeTrace !== undefined && grader.includeTrace !== "none" && grader.includeTrace !== "events" && grader.includeTrace !== "raw") return undefined;
  if (grader.piSource !== undefined && grader.piSource !== "auto" && grader.piSource !== "bundled" && grader.piSource !== "image" && grader.piSource !== "override") return undefined;
  if (grader.environmentRevisionId !== undefined) {
    if (grader.environment?.kind !== "environment" || grader.environment.revisionId !== grader.environmentRevisionId) return undefined;
  } else if (grader.environment !== undefined) {
    return undefined;
  }
  const scale = parseScale(grader.scale);
  if (!scale.ok) return undefined;
  return grader as BuiltinPiJudgeGrader;
}

export function agentGrader(content:JsonValue):AgentGrader|undefined {
  const grader=content as Partial<AgentGrader>|null;
  if (grader?.strategy!=="agent" || grader.agent?.kind!=="agent" || grader.environment?.kind!=="environment" ||
      grader.environment.revisionId!==grader.environmentRevisionId || !isText(grader.rubric,16384)) return;
  const scale=parseScale(grader.scale);
  if (scale.ok && scale.value.form!=="criteria") return grader as AgentGrader;
}

export function commandList(value: unknown): value is string[][] {
  return Array.isArray(value) && value.length > 0 && value.every(argv =>
    Array.isArray(argv) && argv.length > 0 && isText(argv[0], 4096) &&
    argv.every(arg => typeof arg === "string" && !arg.includes("\0")));
}

export function testGrader(content: JsonValue): TestGrader | undefined {
  const grader = content as Partial<TestGrader> | null;
  return grader?.strategy === "test" && grader.environment?.kind === "environment" &&
    grader.environment.revisionId === grader.environmentRevisionId && commandList(grader.commands) &&
    grader.scale?.form === "category" && grader.scale.categories.length === 2 ? grader as TestGrader : undefined;
}

export async function resolveSuiteGrader(r: WorkRepositories, ctx: RequestContext, selection?: GraderSelection) {
  if (selection) {
    const revision = await r.definitions.getRevision(selection.definitionId, selection.revisionId);
    const grader = revision?.kind === "grader" && (testGrader(revision.content) ?? agentGrader(revision.content) ?? builtinPiJudgeGrader(revision.content));
    if (grader) return succeed({ref:refOf(revision!), rule:grader});
  }
  return resolveRule(r, ctx, selection);
}

export class RuleDefinitions {
  constructor(private readonly ctx: RequestContext) {}

  publish(input: GraderInput & {operation: string}) {
    return once(this.ctx, {requestId: input.requestId, kind: "publish-rule", subject: {type:"grader", id:input.graderId ?? input.requestId}, input}, async r => {
      if (input.operation !== "equal-file-bytes" && input.operation !== "file-exists") return fail("invalid", "choose a supported file operation");
      return this.store(r, input, {strategy: "rule", operation: input.operation, scale: {form:"category", categories:[input.pass, input.fail]}});
    });
  }

  publishTest(input: GraderInput & {environmentId:string; environmentRevisionId:string; commands:string[][]}) {
    return once(this.ctx, {requestId:input.requestId, kind:"publish-test-grader", subject:{type:"grader", id:input.graderId ?? input.requestId}, input}, async r => {
      if (!commandList(input.commands)) return fail("invalid", "supply ordered commands as arrays of arguments");
      const environment = await r.definitions.getRevision(input.environmentId, input.environmentRevisionId);
      if (environment?.kind !== "environment") return fail("not-found", "select a published evaluator environment revision");
      return this.store(r, input, {strategy:"test", environment:refOf(environment), environmentRevisionId:environment.id,
        commands:input.commands, scale:{form:"category", categories:[input.pass, input.fail]}});
    });
  }

  publishAgent(input:DefinitionInput & {agentId:string;agentRevisionId:string;environmentId:string;environmentRevisionId:string;rubric:string;scale:JsonValue}) {
    return once(this.ctx,{requestId:input.requestId,kind:"publish-agent-grader",subject:{type:"grader",id:input.graderId ?? input.requestId},input},async r=>{
      const scale=parseScale(input.scale);
      if (!scale.ok || scale.value.form==="criteria") return fail("invalid",'select a numeric range or a category scale (e.g. {"form":"category","categories":["Pass","Fail"]} or {"form":"numeric","min":0,"max":10})');
      if (!isText(input.rubric,16384)) return fail("invalid","an evaluator rubric is required");
      const agent=await r.definitions.getRevision(input.agentId,input.agentRevisionId);
      const environment=await r.definitions.getRevision(input.environmentId,input.environmentRevisionId);
      if (agent?.kind!=="agent" || environment?.kind!=="environment") return fail("not-found","select exact agent and evaluator environment revisions");
      return this.store(r,input,{strategy:"agent",agent:refOf(agent),environment:refOf(environment),environmentRevisionId:environment.id,rubric:input.rubric,
        scale:scale.value.form==="category" ? {form:"category",categories:[...scale.value.categories]} : {...scale.value}});
    });
  }

  publishBuiltinPiJudge(input: DefinitionInput & {
    rubric: string;
    scale: JsonValue;
    isolation?: JudgeIsolationMode;
    provider?: string;
    model?: string;
    includeTrace?: TraceInclusion;
    piSource?: PiSourcePolicy;
    environmentId?: string;
    environmentRevisionId?: string;
  }) {
    return once(this.ctx, { requestId: input.requestId, kind: "publish-pi-judge-grader", subject: { type: "grader", id: input.graderId ?? input.requestId }, input }, async r => {
      const scale = parseScale(input.scale);
      if (!scale.ok) return fail("invalid",'select a valid category, numeric or criteria scale (e.g. {"form":"category","categories":["Pass","Partial","Fail"]}, {"form":"numeric","min":0,"max":10}, or {"form":"criteria"})');
      if (!isText(input.rubric, 16384)) return fail("invalid", "a judge rubric is required");
      const isolation: JudgeIsolationMode = input.isolation ?? "auto";
      if (isolation !== "auto" && isolation !== "container-readonly" && isolation !== "text-no-tools") {
        return fail("invalid", "isolation must be auto, container-readonly or text-no-tools");
      }
      if (input.includeTrace !== undefined && input.includeTrace !== "none" && input.includeTrace !== "events" && input.includeTrace !== "raw") {
        return fail("invalid", "includeTrace must be none, events or raw");
      }
      if (input.piSource !== undefined && input.piSource !== "auto" && input.piSource !== "bundled" && input.piSource !== "image" && input.piSource !== "override") {
        return fail("invalid", "piSource must be auto, bundled, image or override");
      }
      if (input.provider !== undefined && !isText(input.provider, 128)) return fail("invalid", "invalid provider name");
      if (input.model !== undefined && !isText(input.model, 256)) return fail("invalid", "invalid model name");
      let envRef: TestGrader["environment"] | undefined;
      if (input.environmentId !== undefined || input.environmentRevisionId !== undefined) {
        if (!input.environmentId || !input.environmentRevisionId) return fail("invalid", "provide both environmentId and environmentRevisionId");
        const environment = await r.definitions.getRevision(input.environmentId, input.environmentRevisionId);
        if (environment?.kind !== "environment") return fail("not-found", "select a published evaluator environment revision");
        envRef = refOf(environment);
      }
      const normalizedScale: BuiltinPiJudgeGrader["scale"] =
        scale.value.form === "category"
          ? { form: "category", categories: [...scale.value.categories] }
          : scale.value.form === "numeric"
            ? { form: "numeric", min: scale.value.min, max: scale.value.max }
            : { form: "criteria" };
      const content: BuiltinPiJudgeGrader = {
        strategy: "agent",
        builtin: "pi-judge",
        isolation,
        rubric: input.rubric,
        scale: normalizedScale,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.includeTrace ? { includeTrace: input.includeTrace } : {}),
        ...(input.piSource ? { piSource: input.piSource } : {}),
        ...(envRef ? { environment: envRef, environmentRevisionId: envRef.revisionId } : {}),
      };
      return this.store(r, input, content);
    });
  }

  private async store(r:WorkRepositories, input:DefinitionInput, content:Rule | TestGrader | AgentGrader | BuiltinPiJudgeGrader) {
    if (!isText(input.name,256) || !parseScale(content.scale).ok) return fail("invalid","provide a name and a valid scale");
    if (input.graderId !== undefined && (!isId(input.graderId) || input.graderId.startsWith("builtin."))) return fail("invalid", "select a user-defined grader to revise");
    const at = this.ctx.now(), id = input.graderId ?? this.ctx.newId();
    let definition = await r.definitions.get(id, {lock:true});
    if (!input.graderId) {
      const created = createDefinition({kind:"grader", id, name:input.name, at});
      if (!created.ok) return fromRejection(created.error);
      definition = created.value.state;
      await r.definitions.create(definition);
    }
    if (definition?.kind !== "grader") return fail("not-found", "grader does not exist");
    const published = publishRevision(definition, {at, content, revisionId:this.ctx.newId(), expectedSeq:input.expectedSeq}, this.ctx.hash);
    if (!published.ok) return fromRejection(published.error);
    await r.definitions.save({...published.value.state, name:input.name}, definition.version);
    await r.definitions.addRevision(published.value.outcome);
    return succeed({graderId:id, revisionId:published.value.outcome.id, seq:published.value.outcome.seq, digest:published.value.outcome.digest});
  }
}
