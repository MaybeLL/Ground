import {selectCaseTarget,verifiedArtifact} from "./artifacts.js";
import {adoptGrading, digestOf, gradingNotStarted, isTerminal, materialsFingerprint, type Grade} from "../domain/index.js";
import {completionAt, readExperiment, type ExperimentPlan} from "./experiment-plans.js";
import {workerTraceMaterials} from "./grading.js";
import {fail, succeed} from "./outcome.js";
import type {RequestContext} from "./requests.js";

type Requirement = ExperimentPlan["cases"][number]["requirements"][number];
type Summary = {requirement:string;grader:Requirement["grader"];scale:Requirement["scale"];planned:number;adopted:number;valid:number;
  indeterminate:number;missing:number;errors:number;executionErrors:number;ungraded:number;numericMean:number|null;categories:Map<string,number>};

function add(summary:Summary, grade:Grade | undefined, fault:boolean, executionError:boolean) {
  summary.planned++;
  if (fault) summary.errors++;
  if (executionError) summary.executionErrors++;
  if (!grade) {
    summary.missing++;
    if (!executionError && !fault) summary.ungraded++;
    return;
  }
  summary.adopted++;
  if (grade.form === "indeterminate") { summary.indeterminate++; return; }
  summary.valid++;
  if (grade.form === "numeric") {
    const previous = summary.numericMean ?? 0;
    summary.numericMean = previous * ((summary.valid - 1) / summary.valid) + grade.value / summary.valid;
  } else if (grade.form === "category") {
    summary.categories.set(grade.category,(summary.categories.get(grade.category) ?? 0) + 1);
  }
}

export class ExperimentResults {
  constructor(private readonly ctx:RequestContext) {}

  async inspect(id:string, detailKey?:string) {
    return this.ctx.units.run("read",async r=>{
      const batch = await r.experiments.get(id);
      if (!batch) return fail("not-found","experiment batch does not exist");
      const plan = await readExperiment(r,batch.experimentId);
      if (!plan) return fail("conflict","the frozen experiment plan is missing");
      const definitions = new Map(plan.cases.map(item=>[item.key,item]));
      const progress = new Map((await r.experiments.memberProgress(id)).map(item=>[item.key,item]));
      if (detailKey !== undefined && !progress.has(detailKey)) return fail("not-found","batch member does not exist");
      const [drive] = await r.intents.listForSubject("drive-experiment","experiment_run",id);
      const saved = drive?.payload as {observation?:{state:string;detail?:string};firstTerminalAt?:string;firstTerminalState?:"completed"|"cancelled"} | undefined;
      const host = saved?.observation;
      const completion = saved?.firstTerminalAt && completionAt(saved.firstTerminalAt,saved.firstTerminalState,batch.cancelIntent);
      const groups = new Map<string,Summary>();
      const counts = {planned:batch.members.length, pending:0, active:0, delivered:0, executionErrors:0, failed:0, cancelled:0, fullyGraded:0};
      const members = [], readAt = this.ctx.now();
      for (const member of batch.members) {
        if (detailKey !== undefined && member.key !== detailKey) continue;
        const item = definitions.get(member.caseKey);
        if (!item) return fail("conflict","member is missing its frozen case");
        const runId = progress.get(member.key)?.runId;
        const run = runId ? await r.taskRuns.get(runId) : undefined;
        if (runId && !run) return fail("conflict","member's task run is missing");
        if (!run) counts.pending++;
        else if (!isTerminal(run)) counts.active++;
        else if (run.status === "delivered") counts.delivered++;
        else if (run.status === "cancelled") counts.cancelled++;
        else if (run.failure?.class === "infrastructure") counts.executionErrors++;
        else counts.failed++;
        const history = await r.gradings.listForMember(id,member.caseKey,member.repeatIndex);
        const selection=await selectCaseTarget(r,run,item.artifactSlot ?? item.source?.artifactSlot,this.ctx.hash);
        // A completed grading keeps its exact target even if the backing
        // archive later disappears. The member manifest still pins its receipt.
        const target=selection.item ?? (selection.unknown ? run?.manifest?.items.find(entry=>{
          const identity=digestOf({...entry},this.ctx.hash);
          return identity.ok && history.some(grade=>grade.targets.some(ref=>ref.type===entry.type && ref.id===entry.id && ref.digest===identity.value));
        }) : undefined);
        const identity = target && digestOf({...target},this.ctx.hash);
        const unavailable=selection.unknown || (run && target?.type==="artifact" && !(await verifiedArtifact(r,run.id,target.id,target.receipt,this.ctx.hash)));
        const targets = target && identity?.ok ? [target.type + ":" + target.id + ":" + identity.value] : [];
        const requirements = [];
        for (const required of item.requirements) {
          const traceMats = required.includeTrace && required.includeTrace !== "none" && run
            ? await workerTraceMaterials(r, run, required.includeTrace)
            : [];
          const effectiveMaterials = traceMats.length ? [...required.materials, ...traceMats] : required.materials;
          const digest = digestOf(effectiveMaterials,this.ctx.hash);
          if (!digest.ok) return fail("conflict","invalid frozen materials");
          const slot = {experimentRunId:id,caseKey:member.caseKey,repeatIndex:member.repeatIndex,requirementKey:required.key,
            graderRevisionId:required.grader.revisionId,targets,materialsDigest:digest.value};
          const adoption = adoptGrading(history,slot,materialsFingerprint(effectiveMaterials));
          const adopted = history.find(g=>g.id === adoption.adopted);
          requirements.push({key:required.key,...adoption,...(!adoption.attempts ? {notStarted:(unavailable ? "target-unavailable" : run?.status==="delivered" && !target ? "target-missing" : gradingNotStarted(batch,member,run)) ?? (batch.cancelIntent ? "batch-cancelled" : "not-scheduled")} : {}),...(adopted ? {grade:adopted.grade} : {})});
          const groupId = JSON.stringify([required.key,required.grader.revisionId,required.scale]);
          const group = groups.get(groupId) ?? {requirement:required.key,grader:required.grader,scale:required.scale,planned:0,
            adopted:0,valid:0,missing:0,indeterminate:0,errors:0,executionErrors:0,ungraded:0,numericMean:null,
            categories:new Map<string,number>(required.scale.form === "category" ? required.scale.categories.map(c=>[c,0]) : [])};
          add(group,adopted?.grade,!!adoption.latestFault,run?.failure?.class === "infrastructure");
          groups.set(groupId,group);
        }
        const complete = requirements.every(req=>req.adopted);
        if (complete) counts.fullyGraded++;
        const why = batch.cancelIntent && !history.length && run?.status === "delivered" ? "batch-cancelled" : gradingNotStarted(batch,member,run);
        members.push({key:member.key,caseKey:member.caseKey,repeatIndex:member.repeatIndex,runId:runId ?? null,status:run?.status ?? "not-started",complete,
          ...(unavailable ? {targetAvailability:"unavailable" as const} : {}),...(why && !history.length ? {gradingNotStarted:why} : {}),requirements,
          ...(detailKey === undefined ? {} : {run,gradings:history,executions:run ? await r.executions.listByOwner({type:"task_run",id:run.id}) : []})});
      }
      const dimensions = [...groups.values()].map(({categories,...dimension})=>({...dimension,categories:Object.fromEntries(categories)}));
      return detailKey === undefined ? succeed({readAt,batch,counts,dimensions,members,...(host ? {host} : {}),...(completion ? {completion} : {})}) : succeed({readAt,batchId:id,member:members[0]});
    });
  }
}
