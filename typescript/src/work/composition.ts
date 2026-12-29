import {AgentGradingDriver} from "./driver/agent-grading.js";
import {ManagedEvaluators} from "./application/managed-evaluators.js";
// Composition root: reads configuration, creates adapters and injects them
// into the application services and drivers. The only place allowed to import
// every layer.
import { createHash } from "node:crypto";
import { dataLayout } from "../data-layout.js";
import { newUUIDv7 } from "../identity.js";
import { ensureManagedSubdir } from "../runtime-files.js";
import type { SQLStore } from "../sql-store.js";
import { DockerRuntimeV2Adapter, GitTagArchive, GitWorktrees, HostRuntimeAdapter, MicrosandboxAdapter, PiJudgeRunner, prepareContainerPiSetup, probeDocker, probeHostRuntime, probeMicrosandbox, SqlWorkUnitOfWork } from "./adapters/index.js";
import { QuickRunWorkflow } from "./driver/quick-run.js";
import { PiJudgeGateDriver } from "./driver/pi-judge-gate.js";
import { SandboxV2TaskRunner } from "./driver/sandbox-v2-task-runner.js";
import { ContainerIntervention } from "./application/container-intervention.js";
import { PiJudgeService } from "./application/pi-judge.js";
import { RuntimeRouter } from "./application/runtime-router.js";
import { WorkbenchQueries } from "./application/workbench-queries.js";
import { DurableSandboxLauncher } from "./adapters/devcontainer/launch.js";
import {DevcontainerBuilds} from "./adapters/devcontainer/build.js";
import { pinnedConfig } from "./adapters/devcontainer/config.js";
import { DevcontainerRuntime } from "./adapters/devcontainer/runtime.js";
import { ManagedWorkspaces } from "./adapters/devcontainer/workspace.js";
import { SandboxLifecycle } from "./application/sandbox-lifecycle.js";
import { SandboxRecovery } from "./application/sandbox-recovery.js";
import { SandboxProvisioning } from "./application/sandbox-provisioning.js";
import { EnvironmentDefinitions } from "./application/environment-definitions.js";
import { ProviderTraces } from "./application/provider-traces.js";
import { ProviderTraceCapture } from "./adapters/providers/trace-capture.js";
import { commandLineProviders } from "./adapters/providers/command-line.js";
import { ManagedWorkers } from "./application/managed-workers.js";
import { ManagedTaskDriver } from "./driver/managed-task.js";
import { TestExecution } from "./application/test-execution.js";
import { TestGradingDriver } from "./driver/test-grading.js";
import { ContainerTestProcess } from "./adapters/devcontainer/test-process.js";
import { EvaluatorWorkspaces } from "./adapters/devcontainer/evaluator-workspace.js";
import { ContainerAgentProcess } from "./adapters/devcontainer/managed-process.js";
import { RetainedSetup } from "./application/retained-setup.js";
import { AgentDefinitions } from "./application/agent-definitions.js";
import { RuleDefinitions } from "./application/rule-definitions.js";
import { ExperimentPlans } from "./application/experiment-plans.js";
import { ExperimentComparison } from "./application/experiment-comparison.js";
import { ExperimentResults } from "./application/experiment-results.js";
import { ExperimentGrading } from "./application/experiment-grading.js";
import { ExperimentMembers } from "./application/experiment-members.js";
import { EvaluationSuites } from "./application/evaluation-suites.js";
import {MaterialWorkspaces} from "./adapters/git/material-workspaces.js";
import { Artifacts } from "./application/artifacts.js";
import { ArchiveRepairs } from "./application/archive-repairs.js";
import { CodeDelivery, DeliveryProofService, Grading, TaskDefinitions, TaskExecution, type WorkApplication } from "./application/index.js";

/** The work model over a ledger, with the real clock, identifiers, hash and git. */
export function composeWork(store: SQLStore): WorkApplication & {driver:ManagedTaskDriver;testDriver:TestGradingDriver;v2Driver:SandboxV2TaskRunner;quickRun:QuickRunWorkflow;gateDriver:PiJudgeGateDriver} {
  const units = new SqlWorkUnitOfWork(store);
  const archive = new GitTagArchive();
  const shared = { units, clock: { now: () => new Date().toISOString() }, ids: { next: newUUIDv7 }, hash: (text: string) => createHash("sha256").update(text).digest("hex") };
  const context = { units, hash: shared.hash, hashBytes: (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"), now: shared.clock.now, newId: newUUIDv7 };
  const runtime = new DevcontainerRuntime(), ledgerId = async () => (await store.inspect()).database_id;
  const workspaces = new ManagedWorkspaces(), launcher = new DurableSandboxLauncher(workspaces);
  const runtimeRouter = new RuntimeRouter([
    { backend: "microsandbox", runtime: new MicrosandboxAdapter(), probe: probeMicrosandbox },
    { backend: "docker", runtime: new DockerRuntimeV2Adapter(), probe: () => probeDocker() },
    { backend: "host", runtime: new HostRuntimeAdapter(), probe: probeHostRuntime },
  ]);
  const setup = new RetainedSetup({units, runtime, workspaces, launcher});
  const lifecycle = new SandboxLifecycle({ ...context, runtime, router: runtimeRouter, ledgerId, setup });
  const managed = { ...context, lifecycle, runtime, ledgerId, workspaces, launcher };
  const recovery = new SandboxRecovery(managed);
  const agents = new AgentDefinitions(context,commandLineProviders,archive);
  const artifacts = new Artifacts(context);
  const exec = new TaskExecution({ ...shared, agents, lifecycle, recovery, receipts: {
    async check(items) {
      const files = items.filter(item=>item.type === "artifact");
      if (files.length && await artifacts.check(files) !== "accepted") return "rejected";
      return archive.check(items.filter(item=>item.type === "candidate"));
    },
  }});
  const repairs = new ArchiveRepairs({ ...shared, archive });
  const suites = new EvaluationSuites({ units, repairs, archive, hash: shared.hash, now: shared.clock.now, newId: newUUIDv7,
    capture: bytes => ({ digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), base64: Buffer.from(bytes).toString("base64") }) });
  const rules = new RuleDefinitions(context);
  const builds=new DevcontainerBuilds(ledgerId);
  const environments = new EnvironmentDefinitions(context,pinnedConfig,builds.build.bind(builds),runtimeRouter);
  const delivery = new CodeDelivery({ context,units, exec, archive, repairs, ledgerId, materials:new MaterialWorkspaces(), worktrees: new GitWorktrees() });
  const sandboxes = new SandboxProvisioning({ ...managed, delivery }, recovery);
  const workers=new ManagedWorkers({...context,lifecycle});
  const agentProcess=new ContainerAgentProcess(runtime,workspaces,archive);
  const driver=new ManagedTaskDriver({repairs,workers,sandboxes,lifecycle,ledgerId,process:agentProcess});
  const tests = new TestExecution(context);
  const evaluators=new ManagedEvaluators(context,commandLineProviders);
  const testDriver = new TestGradingDriver({tests,agents:new AgentGradingDriver(evaluators,agentProcess),repairs,runtime,launcher,workspaces,ledgerId,
    process:new ContainerTestProcess(runtime,workspaces,new EvaluatorWorkspaces(workspaces,archive,artifacts.streams.bind(artifacts)))});
  const experiments = new ExperimentPlans({...context,repairs,source:archive});
  const members = new ExperimentMembers(context,agents,new ExperimentGrading(context,archive,repairs));
  const intervention = new ContainerIntervention({ ctx: context, router: runtimeRouter, ledgerId });
  const piJudgeRunner = new PiJudgeRunner({
    archive,
    selectRuntime: async (env, policy) => {
      const selected = await runtimeRouter.select({ environment: env, policy: policy ?? "auto" });
      if (!selected.ok) throw new Error(selected.error.message);
      return { backend: selected.value.backend, isolation: selected.value.isolation, runtime: selected.value.runtime };
    },
    cleanupSandbox: async (owner, runtimeBackend) => {
      const backends = runtimeBackend ? [runtimeBackend] : (["microsandbox", "docker"] as const);
      let cleaned = false;
      for (const backend of backends) {
        if (backend === "host") continue;
        const rt = await runtimeRouter.getRuntime(backend);
        if (!rt.ok) continue;
        const observed = await rt.value.observe(owner).catch(() => null);
        if (observed) {
          await rt.value.destroy(owner, observed.instanceId).catch(() => {});
          cleaned = true;
        }
      }
      return cleaned;
    },
  });
  const grading = new Grading(shared);
  const piJudge = new PiJudgeService({ ctx: context, executor: piJudgeRunner, ledgerId, repairs });
  const gateDriver = new PiJudgeGateDriver({ grading, piJudge });
  const v2Driver = new SandboxV2TaskRunner({
    units,
    workers,
    router: runtimeRouter,
    providers: commandLineProviders,
    archive,
    ledgerId,
    now: shared.clock.now,
    newId: newUUIDv7,
    workspaceStagingRoot: () => ensureManagedSubdir(dataLayout().root, "workspaces", "v2"),
    prepareContainerPi: prepareContainerPiSetup,
  });
  const workbench = new WorkbenchQueries({ ctx: context, router: runtimeRouter, ledgerId });
  const proof = new DeliveryProofService({ ctx: context, repairs });
  const tasks = new TaskDefinitions(shared);
  const quickRun = new QuickRunWorkflow({ environments, agents, tasks, exec, v2Driver, artifacts });
  return { evaluators,artifacts,experiments,members,experimentResults:new ExperimentResults(context),experimentComparison:new ExperimentComparison(context),tests,testDriver,workers,driver,v2Driver,quickRun,gateDriver,agents, traces:new ProviderTraces(context,new ProviderTraceCapture()), lifecycle, sandboxes, environments, runtimeRouter, intervention, piJudge, proof, workbench, rules, suites, repairs, tasks, exec, grading, delivery };
}
