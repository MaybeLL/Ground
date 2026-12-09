# 0005 模块设计：SandboxRuntime v2 与容器自主/兜底介入架构

- 状态：已接受（`M1-a`–`M1-d` 与 CLI 交互式 PTY 入口 `grounds work shell` 已在 macOS 落地并验证通过；`SandboxV2TaskRunner` 已在 ADR 0007 接管 `grounds.oci/v1` 与 `grounds.host/v1` 主执行路径。未完项：Linux KVM 实机复测、`steer` 自动拉起续跑作业，以及旧 `grounds.devcontainer/v1` 从 legacy `DevcontainerRuntime` 的完全迁移）
- 日期：2026-12-06
- 范围：细化 [决策 0005：统一沙箱运行时与防静默降级](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md) 与 [决策 0006：容器可控介入与评测禁介入](../decisions/0006-controllable-intervention-and-eval-isolation.md) 的工程架构，定义 `grounds.oci/v1` 环境格式、`SandboxRuntimeV2` 深端口契约、两级兜底介入与账本留痕机制、双驱动路由策略与渐进迁移路径。
- 关联文档：[项目愿景第二版](../vision.md)、[软件设计原则](../software-design.md)、[运行时选型调研](../research/agent-container-runtime-selection.md)、[决策 0005](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md)、[决策 0006](../decisions/0006-controllable-intervention-and-eval-isolation.md)、[现有沙箱端口](../../typescript/src/work/ports/sandbox-runtime.ts)、[现有沙箱聚合](../../typescript/src/work/domain/sandbox.ts)、[现有执行聚合](../../typescript/src/work/domain/agent-execution.ts)。

## 1. 设计目标与解决的问题

按 [软件设计原则](../software-design.md)（深模块、信息隐藏、减少调用方心智负担），本模块需要解决现有 v0.3.0 沙箱层与 v2 愿景之间的 4 处结构性矛盾：

1. **接口碎片化且泄漏 Docker 细节**：调用方目前需跨 `SandboxRuntimePort`、`ManagedWorkspacePort`、`SandboxLauncher`、`ManagedProcessPort` 四个端口协调 `daemonId`、`configPath`、`launch-devcontainer` 意图与文件 spool，无法干净接纳无守护进程的 Microsandbox。
2. **环境定义锁死 `devcontainer.json`**：[environment-definitions.ts](../../typescript/src/work/application/environment-definitions.ts) 只接受 `grounds.devcontainer/v1`，迫使普通 OCI 容器开发与非 Git 通用评测也必须编写 devcontainer 配置。
3. **缺少合法的“兜底介入”模型**：领域层尚无人工介入记录与自治级别区分，也没有面向 CLI / 本地 Web UI 的统一只读日志流与交互式终端通道。
4. **原生二进制分发体积**：Microsandbox 单平台原生依赖约 103 MB，需要避免拖慢不兼容平台或纯宿主机降级用户的安装体验。

## 2. 环境定义扩展（双格式并存）

沿用现有不可变 `Definition / Revision`（`kind = "environment"`）机制，在 `environment-definitions.ts` 中扩展联合类型 `EnvironmentContent`，新增 `grounds.oci/v1` 并保留 `grounds.devcontainer/v1`：

```ts
export type SecretSlotSpec = {
  readonly name: string;            // 槽位逻辑名，如 "anthropic_api"
  readonly envVar: string;          // 容器内暴露占位符的环境变量名
  readonly allowedHosts: readonly string[]; // 仅允许发往这些 TLS 域名
  readonly headerFields?: readonly string[]; // 限制仅替换指定 Header（如 ["authorization"]）
};

export type NetworkPolicySpec =
  | { readonly mode: "default" }
  | { readonly mode: "disabled" }
  | { readonly mode: "allowlist"; readonly allowHosts: readonly string[] };

export type OciEnvironmentContent = {
  readonly format: "grounds.oci/v1";
  readonly image: string;           // OCI 引用，如 "node:22-alpine"
  readonly imageDigest?: string;    // 可选固定 sha256 摘要（评测场景强烈建议固定）
  readonly cpus?: number;
  readonly memoryMib?: number;
  readonly workdir?: string;
  readonly network: NetworkPolicySpec;
  readonly secretSlots?: readonly SecretSlotSpec[];
};

export type EnvironmentContent = DevcontainerEnvironmentContent | OciEnvironmentContent;
```

**硬不变量**：
- **密钥值永不入账本**：`EnvironmentRevision` 只声明 `SecretSlotSpec`（需要什么槽位、允许发给哪些域名），真实密钥值只在容器启动瞬间从宿主机环境变量或本地密钥源解析并注入到运行时 TLS 代理边界。
- **不破坏既有修订**：历史 `grounds.devcontainer/v1` 修订继续可读可用，不做破坏性迁移。

## 3. 深端口设计：`SandboxRuntimeV2`

将“如何起沙箱、如何做路径规范化、如何管 PID/锁/spool、如何跑持久作业、如何桥接 PTY”全部下沉到各自驱动适配器内部，向上层应用暴露单一、深而稳定的端口契约：

```ts
export type RuntimeBackend = "microsandbox" | "docker";
export type IsolationLevel = "microvm" | "shared-kernel";

export interface RuntimeCapabilities {
  readonly isolation: IsolationLevel;
  readonly supportsLiveFork: boolean;
  readonly supportsSecretProxy: boolean;
  readonly supportsDevcontainer: boolean;
  readonly supportsDetachedJobAttach: boolean;
}

export interface RuntimeDescriptor {
  readonly backend: RuntimeBackend;
  readonly location: { readonly hostId: string; readonly runtimeId: string };
  readonly capabilities: RuntimeCapabilities;
}

export interface MountSpec {
  readonly hostPath: string;
  readonly guestPath: string;
  readonly mode: "rw" | "ro";
}

export interface ResolvedSecret {
  readonly slot: SecretSlotSpec;
  readonly value: string; // 仅存内存，严禁写入日志、账本或 guest 环境变量明文
}

export interface SandboxLaunchSpec {
  readonly environment: EnvironmentContent;
  readonly mounts: readonly MountSpec[];
  readonly env?: Readonly<Record<string, string>>;
  readonly secrets?: readonly ResolvedSecret[];
  readonly detached: boolean;
}

export interface RuntimeInstance {
  readonly instanceId: string;
  readonly state: "running" | "paused" | "stopped" | "crashed";
  readonly runtimeBootId?: string;
  readonly isolation: IsolationLevel;
}

export interface JobLaunchSpec {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly mode: "headless" | "interactive";
  readonly timeoutMs?: number;
}

export type JobState = "starting" | "running" | "exited" | "failed" | "lost";

export interface JobObservation {
  readonly jobId: string;
  readonly state: JobState;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly runtimeBootId?: string;
  readonly detail?: string;
}

export interface LogChunk {
  readonly cursor: string;
  readonly timestamp: number;
  readonly source: "stdout" | "stderr" | "output";
  readonly data: Uint8Array;
}

export interface TerminalSession {
  readonly access: "readonly" | "interactive";
  readonly events: AsyncIterable<
    | { readonly type: "output"; readonly chunk: LogChunk }
    | { readonly type: "gap"; readonly cursor: string }
    | { readonly type: "completed"; readonly observation: JobObservation }
  >;
  /** 仅当 access === "interactive" 时存在 */
  writeStdin?(data: Uint8Array): Promise<void>;
  resize?(rows: number, cols: number): Promise<void>;
  /** 脱离会话；硬保证：detach 绝不终止底层作业或沙箱 */
  detach(): Promise<void>;
}

export interface SandboxRuntimeV2 {
  describe(): Promise<RuntimeDescriptor>;
  exclusive<T>(owner: RuntimeOwner, fn: () => Promise<T>): Promise<T>;

  // 1. 沙箱生命周期
  ensureUp(owner: RuntimeOwner, spec: SandboxLaunchSpec): Promise<RuntimeInstance>;
  observe(owner: RuntimeOwner): Promise<RuntimeInstance | null>;
  pause(owner: RuntimeOwner, instanceId: string): Promise<void>;
  resume(owner: RuntimeOwner, instanceId: string): Promise<void>;
  stop(owner: RuntimeOwner, instanceId: string): Promise<void>;
  destroy(owner: RuntimeOwner, instanceId: string): Promise<void>;
  forkMany?(sourceOwner: RuntimeOwner, sourceInstanceId: string, targets: readonly { owner: RuntimeOwner; name: string }[]): Promise<readonly { owner: RuntimeOwner; instance?: RuntimeInstance; error?: string }[]>;

  // 2. 通用非 Git 文件原语
  writeFiles(owner: RuntimeOwner, instanceId: string, files: readonly { guestPath: string; content: Uint8Array }[]): Promise<void>;
  readFiles(owner: RuntimeOwner, instanceId: string, guestPaths: readonly string[]): Promise<readonly { guestPath: string; content: Uint8Array }[]>;

  // 3. 持久作业与兜底介入
  startJob(owner: RuntimeOwner, instanceId: string, spec: JobLaunchSpec): Promise<{ readonly jobId: string; readonly runtimeBootId?: string }>;
  inspectJob(owner: RuntimeOwner, instanceId: string, jobId: string): Promise<JobObservation>;
  killJob(owner: RuntimeOwner, instanceId: string, jobId: string, force?: boolean): Promise<void>;
  streamLogs(owner: RuntimeOwner, instanceId: string, jobId: string, opts?: { fromCursor?: string; follow?: boolean }): AsyncIterable<LogChunk>;
  attachJob(owner: RuntimeOwner, instanceId: string, jobId: string, opts: { access: "readonly" | "interactive"; replayBytes?: number }): Promise<TerminalSession>;
  openInteractiveShell(owner: RuntimeOwner, instanceId: string, opts?: { cwd?: string; argv?: readonly string[] }): Promise<TerminalSession>;
}
```

### 3.1 端口级硬契约与错误语义
1. **归属核对**：所有生命周期、文件和作业操作必须先核对 `owner`（`ledgerId` + `sandboxId` 标签或映射），禁止操作非归属资源。
2. **无界面作业不挂起**：`startJob` 在 `mode === "headless"` 时，Microsandbox 驱动必须显式配置 `.stdinNull()`（依据 2026-12-06 `pi --print` 实测教训）。
3. **路径规范化**：Microsandbox 驱动在构建 bind mount 前必须对宿主机路径统一做 `realpathSync` 规范化，满足其反符号链接穿越检查。
4. **失败不伪装**：VM 崩溃或进程失联必须返回 `state: "crashed"` / `JobObservation.state: "lost"`，严禁转为 `exited(0)` 或空结果。
5. **凭据代理能力校验**：若 `spec.secrets` 非空而目标驱动的 `capabilities.supportsSecretProxy === false`（例如回退到普通 Docker 且未配置外部代理），必须明确拒绝启动或由用户显式授权降级，**绝不静默将明文密钥塞入 guest 环境变量却对外宣称受代理保护**。

## 4. 两级兜底介入与领域留痕模型

基于 [愿景第二版](../vision.md#5-衍生设计原则与硬约束) 原则 3（两端参与为主、可介入是兜底控制权、不得因设计缺陷迫使用户频繁介入）以及实测确认的无界面结构化 Agent 约束，定义清晰的运行与介入边界：

### 4.1 正常自主路径 vs. 两级兜底介入
- **常态（`autonomous`）**：任务以 `mode: "headless"` 持久作业自主跑完结构化流（JSONL 轨迹 + Token 用量 + 退出码）→ 自动采集交付物并冻结 → 进入独立验收。
  - 人随时可通过 `streamLogs` 或 `attachJob({ access: "readonly" })` 实时查看日志与状态；**只读观测不构成介入**，不改变 `autonomy` 标记。
- **两级兜底介入（仅允许在日常开发 `TaskRun` 上触发）**：
  1. **一级：容器调试壳（`container-shell`）** — 通过 CLI（如 `grounds work shell <run>`）或 `grounds ui` 终端调用 `openInteractiveShell`，进入当前任务容器排查环境、查看或修改文件、手动跑命令。关闭终端仅 `detach()`，不破坏沙箱与既有记录。
  2. **二级：中止并纠偏续跑 / 人工接管（`stop-and-steer` / `agent-takeover`）** — 当自主作业跑偏或卡顿：
     - **`stop-and-steer`（优先推荐，尽量不进壳）**：中止当前自主作业，人提交一条纠偏指令，在同一容器内启动新的自主续跑作业（支持续会话的 Agent 可带 `--continue`/`--resume`，否则带上下文续跑）；
     - **`agent-takeover`**：中止当前自主作业，由用户在容器交互终端中手动操作或交互运行 Agent，完成后再显式触发交付冻结与独立验收。

### 4.2 领域层变更与防污染硬规则
在 [agent-execution.ts](../../typescript/src/work/domain/agent-execution.ts) 与 [sandbox.ts](../../typescript/src/work/domain/sandbox.ts) 增量补充（保持向后兼容，不推倒现有状态机）：
- **`Sandbox.location` 与 `Sandbox.runtime`**：保留 `hostId`，将 `daemonId` 泛化为 `runtimeId`（读取旧记录时兼容 `daemonId` 别名），并在 `runtime` 上显式记录 `backend: RuntimeBackend` 与 `isolation: IsolationLevel`。
- **`AgentExecution.interventions`（追加式只读数组）**：
  ```ts
  export type InterventionKind = "container-shell" | "stop-and-steer" | "agent-takeover";
  export interface InterventionRecord {
    readonly id: Id;
    readonly kind: InterventionKind;
    readonly actor: string;      // 如 "cli" | "web-ui"
    readonly reason?: string;
    readonly startedAt: Timestamp;
    readonly endedAt?: Timestamp;
  }
  ```
- **派生的 `autonomy` 属性**：`interventions.length === 0 ? "autonomous" : "human-assisted"`（读时派生，不冗余存储）。
- **硬拒绝规则（应用层 + 端口调用入口双重校验）**：
  1. 任何归属于 `ExperimentRun`（评测批次）的 `TaskRun`，**一律禁止所有写入式介入**（返回 `forbidden`）；
  2. 任何 `role === "evaluator"`（独立验收器 / Agent Judge）的执行或沙箱，**一律禁止任何写入式介入**（返回 `forbidden`），只允许只读观测日志与取消；
  3. 即便开发轮次发生了 `human-assisted` 介入，提交交付后的**冻结机制与独立上下文验收隔离规则丝毫不降级**。

## 5. 双驱动路由策略与分发方式

### 5.1 运行时路由（默认 `runtime = "auto"`）
1. 当环境格式为 **`grounds.devcontainer/v1`**：固定路由到 **`docker`** 驱动（Microsandbox 不解析 devcontainer features）。
2. 当环境格式为 **`grounds.oci/v1`**：
   - `--runtime microsandbox`：强制要求 Microsandbox（硬件隔离 microVM）；宿主机不支持硬件虚拟化或未安装原生包时直接返回 `unsupported` 并给出明确原因，绝不降级。
   - `--runtime docker`：强制走 Docker 驱动。
   - `--runtime auto`（默认）：探测 Microsandbox 原生驱动与宿主机硬件虚拟化可用性 → 可用则走 **`microsandbox`**（记录 `isolation: "microvm"`）；不可用且 Docker 可用时，**显式回退到 `docker`**，同时在 `Sandbox.runtime`、CLI 输出和 `grounds ui` 看板中明确标注 **`isolation: "shared-kernel"`** 及回退原因（绝不静默伪装成 microVM）。
   - 若存在 `secretSlots` 但回退到了不支持 `supportsSecretProxy` 的 Docker 驱动，拒绝静默注入明文密钥，要求明确选择或改用 Microsandbox。

### 5.2 原生包分发策略（`optionalDependencies`）
- `microsandbox` 及其平台预编译二进制包（~103 MB / 平台）通过 **`optionalDependencies` / 按平台可选驱动包** 引入，不作为主 CLI 阻塞安装的硬依赖。
- 在 macOS Apple Silicon 与 Linux x64/arm64 上标准安装即自动就绪；在不支持平台或显式跳过可选依赖的轻量环境中，主 CLI 与宿主机/Docker 路径仍可正常安装与运行。
- 依赖版本锁定精确小版本（如 `0.8.4`），升级前须通过全套双驱动端口契约测试。

## 6. 备选方案对比

| 决策点 | 备选方案 | 最终选择与理由 |
| --- | --- | --- |
| **自主执行与介入交互方式** | 默认把自主 Agent 也跑在 PTY 里，方便中途直接敲字 | **选两级兜底介入（自主默认 JSON 流 + `.stdinNull()`，兜底提供容器壳 + 中止纠偏/接管）**。PTY 混杂 ANSI 控制符会破坏结构化轨迹与退出码解析，也违背“常态不盯盘”；两级兜底既保证了自主闭环高可靠，又保留了完整控制权。 |
| **无 KVM 时的默认路由** | `auto` 模式下直接报错不回退 | **选 `auto` 允许显式回退到 Docker + 账本/UI 显式标注 `shared-kernel`**，并提供 `--runtime microsandbox` 强制模式。兼顾个人/CI 开箱体验与安全透明度。 |
| **迁移策略** | 一次性推倒重写 `adapters/devcontainer/` | **选 Strangler 渐进适配**：先落地 `SandboxRuntimeV2` 端口与 `MicrosandboxAdapter`，同时把现有 Docker/devcontainer 包装进同一端口共跑契约测试，确认稳定后再逐步退役旧分散端口。 |
| **Microsandbox 依赖分发** | 作为主 CLI 强制 `dependencies` | **选 `optionalDependencies` / 按平台可选驱动包**，兼顾主流平台开箱即用与轻量/跨平台安装体验。 |

## 7. 分步实施切片与验证计划

后续实现按 4 个可独立评审与回退的 PR 切片推进：

| 切片 | 内容 | 必过验证 |
| --- | --- | --- |
| **M1-a：领域与端口契约（已实现）** | 扩展 `EnvironmentContent`（支持 `grounds.oci/v1`）、扩展 `AgentExecution.interventions` 与 `Sandbox` 后端/隔离字段、定义 `SandboxRuntimeV2` 端口与伪内存驱动（见 [environment.ts](../../typescript/src/work/domain/environment.ts)、[sandbox-runtime-v2.ts](../../typescript/src/work/ports/sandbox-runtime-v2.ts)、[work-sandbox-v2-m1a.test.ts](../../typescript/test/work-sandbox-v2-m1a.test.ts)） | 领域不变量单测（介入留痕、`autonomy` 派生、评测与验收 `forbidden` 硬拒绝）；`work-architecture.test.ts` 依赖方向检查；双能力档案共享端口契约测试（20/20 通过） |
| **M1-b：Microsandbox 驱动（已实现，macOS 验证通过）** | 实现 `adapters/microsandbox/`（[runtime.ts](../../typescript/src/work/adapters/microsandbox/runtime.ts)）：`ensureUp`/`realpathSync`/`fs()`/`startJob(.stdinNull())`/`inspectJob`/`streamLogs`/`attachJob`/`openInteractiveShell`/`forkMany` 与 `probeMicrosandbox`，按 `optionalDependencies`（`0.8.4`）接入 | 共享 `SandboxRuntimeV2` 端口契约测试（[work-microsandbox-runtime.test.ts](../../typescript/test/work-microsandbox-runtime.test.ts)）：macOS Apple Silicon 7/7 通过（含 RW/RO 挂载、非 Git 读写、Secret 防泄漏、`.stdinNull()` 无挂起、`forkMany` 隔离、真实 `SIGKILL` 崩溃回报 `crashed`/`lost`）；**Linux KVM 复测待补** |
| **M1-c：Docker 驱动对齐与路由器（已实现，验证通过）** | 实现 [DockerRuntimeV2Adapter](../../typescript/src/work/adapters/docker/runtime-v2.ts)（`shared-kernel`、`supportsSecretProxy: false`、非 Git 读写、持久作业与 `openInteractiveShell`、容器强杀回报 `crashed`/`lost`）与纯应用层 [RuntimeRouter](../../typescript/src/work/application/runtime-router.ts)（`auto` / `microsandbox` / `docker` 路由与防静默降级守卫） | 真实 Microsandbox + 真实 Docker + 双内存档案共跑同一套 `SandboxRuntimeV2` 端口契约测试与路由器单测（[work-runtime-router-and-docker.test.ts](../../typescript/test/work-runtime-router-and-docker.test.ts)，36/36 全通、0 skip） |
| **M1-d：应用层编排与 CLI 入口（已实现，验证通过）** | 实现 [ContainerIntervention](../../typescript/src/work/application/container-intervention.ts)（只读游标日志流不触发介入、一级 `openShell` 自动留痕并在 `detach()` 关闭、二级 `steer` 中止作业并记纠偏指令、评测批次硬拒绝），接入 [composition.ts](../../typescript/src/work/composition.ts) 与 CLI `work define-oci-environment` / `runtime-select` / `interventions` / `intervene` / `end-intervention` / `steer` | 端到端应用与 CLI 回归测试（[work-intervention-m1d.test.ts](../../typescript/test/work-intervention-m1d.test.ts)），连同 `M1-a`–`M1-c` 全套 41/41 通过、0 skip |
