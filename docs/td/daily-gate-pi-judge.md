# 技术方案：日常独立验收（`gate`）接入内置 Pi Agent Judge

- 状态：Slice 1–4 均已实现（Slice 1 内核 + CLI、Slice 2 `grounds ui` 闭环、Slice 3 确定性验证命令硬门禁、Slice 4 `grounds work proof` PR 交付证明导出）
- 日期：2026-12-18
- 范围：将 `PiJudgeService` 从评测批次（`Suite` / `ExperimentRun`）解耦为 `gate` 与 `measure` 共享内核，在零新增 SQL Schema 迁移的前提下补齐日常独立验收（`purpose: "gate"`）的内置 Pi Agent Judge 闭环、确定性验证命令硬门禁与只读 PR 交付证明导出。
- 关联文档：[项目愿景与核心原则](../vision.md)、[目标模型](../concepts/target-model.md)、[0004 独立上下文验收评分与诚实语义](../decisions/0004-independent-grading-and-honest-outcomes.md)、[0005 SandboxRuntime v2 与不静默降级](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md)、[0007 内置 Pi Judge 边界](../decisions/0007-builtin-pi-judge-boundary.md)、[0009 幂等受理、取消确认停止与崩溃核对](../decisions/0009-crash-reconciliation-and-idempotent-admission.md)、[0011 本地 Web 工作台安全边界](../decisions/0011-local-web-ui-boundary.md)、[通用评测与内置 Pi Judge 方案](universal-eval-and-pi-judge.md)、[本地 Web 工作台方案](local-web-workbench.md)。

## 1. 设计目标与复用策略

1. **内核共享与解耦**：将 [pi-judge.ts](../../typescript/src/work/application/pi-judge.ts)（`PiJudgeService`）中依赖 `Suite` / `TestPlan` / `ExperimentRun` 的逻辑抽离，沉淀为面向 `purpose: "gate"` 与 `purpose: "measure"` 的共享内置 Pi Agent Judge 编排内核，复用同一套两档隔离（`text-no-tools` / `container-readonly`）、三层 `pi` 供给（`override` / `image` / `bundled`）、`JudgeMetadata` 落盘与 `ExecutionMetrics` 采集。
2. **零新增 SQL Schema 迁移**：复用 Schema 3 既有的 `GradingRecord`、`AgentExecution`、`Sandbox`、`SavedArtifact` 与 `BlobStore` 表结构与端口契约，不引入新的迁移脚本或破坏现有 SQLite / PostgreSQL / MySQL 账本兼容性。
3. **严守核心约束**：遵循 [0004](../decisions/0004-independent-grading-and-honest-outcomes.md) 独立盲验与诚实语义、[0007](../decisions/0007-builtin-pi-judge-boundary.md) Judge 只读边界、[0009](../decisions/0009-crash-reconciliation-and-idempotent-admission.md) 幂等取消与崩溃只核对不重跑，以及 [0011](../decisions/0011-local-web-ui-boundary.md) `grounds ui` 薄壳边界。

## 2. 核心设计决策

### 2.1 内置零配置门禁评分器与 `requestGate` 权限边界

- **冻结内置评分器定义**：在 [builtin-grader.ts](../../typescript/src/work/application/builtin-grader.ts) 新增 `BUILTIN_PI_JUDGE_GATE_GRADER`（`definitionId: "builtin.pi-judge-gate"`、`revisionId: "builtin.pi-judge-gate.r1"`），首次使用时幂等注册并校验内容摘要不可被篡改：
  - `strategy: "agent"`、`builtin: "pi-judge"`、`isolation: "auto"`；
  - `includeTrace: "none"`（默认隐藏 worker 过程轨迹，仅看冻结交付与授权材料）；
  - `scale: { form: "criteria" }`（逐条核验任务验收标准）；
  - 冻结默认 `rubric`：要求严格依据冻结交付与授权材料逐条判分，仅在具备具体证据时判 `satisfied`，缺失或矛盾判 `unsatisfied`，证据不足以判定时诚实判 `indeterminate`。
- **`requestGate` 显式评分器与外部评价者隔离**：[grading.ts](../../typescript/src/work/application/grading.ts) 的 `requestGate` 显式支持传入 `grader`（默认仍兼容 `builtin.independent-verification.r1`，同时支持 `builtin.pi-judge-gate.r1` 与已发布的 Pi Judge `criteria` 评分器修订）。当某条 `gate` 绑定了内置 Pi Judge（或非外部评价者协议）时，外部评价者会话的认领/提交入口直接返回 `forbidden`，防止外部会话绕过受管评判边界。

### 2.2 严格 5 阶段协议与条件式二阶段

日常 `gate` 严守 `blind → freeze → reconcile → handoff → submit` 五阶段协议顺序，确保盲验结论一旦冻结即不可改写，同时避免无作者材料时的冗余模型调用：

```mermaid
flowchart LR
  B["1. blind<br/>仅看冻结任务契约与交付树"] --> F["2. freeze<br/>落盘盲验摘要与 independent"]
  F --> C{"存在可读作者材料?<br/>(includeTrace=events|raw<br/>或 BlobStore 作者材料)"}
  C -->|否| D["3. reconcile (确定性折叠)<br/>reconciliation: not_determined<br/>final: independent"]
  C -->|是| R["3. reconcile (独立二阶段)<br/>传入冻结盲验摘要 + 作者材料<br/>gateVerdict(..., forbidReuse: true)"]
  D --> H["4. handoff → 5. submit<br/>校验 Grade 并提交 GradingRecord"]
  R --> H
```

- **无可读作者材料路径**：当 `includeTrace: "none"` 且 `BlobStore` 中不存在可读作者材料时，完成盲验并冻结摘要后，由系统确定性将每条结论折叠为 `reconciliation: "not_determined"`、`final: independent`，依次推进 `reconcile → handoff → submit` 写满 5 阶段协议，无需第二次模型调用。
- **有可读作者材料路径（条件式二阶段）**：当评分器显式启用 `includeTrace: "events" | "raw"`，或存在可读的作者材料对象时，在 `freeze` 冻结盲验摘要后发起第二轮独立对照，审视作者轨迹/自述材料并给出 `reconciliation` 与 `final`。第二轮输出经 [managed-gates.ts](../../typescript/src/work/application/managed-gates.ts) 的 `gateVerdict(..., { forbidReuse: true })` 严格校验：
  - 锁定每条目的 `independent` 必须与已冻结盲验结论逐项一致，任何改写即判无效；
  - 启用 `forbidReuse: true`，禁止模型在输出中伪造 `reusedFrom` 历史复用字段。

### 2.3 盲验安全树导出与多交付项隔离

- **无 `.git` 无提交信息纯文件树**：代码类交付导出复用 [tag-archive.ts](../../typescript/src/work/adapters/git/tag-archive.ts)（`GitTagArchive.withTree`）与 [archive-repairs.ts](../../typescript/src/work/application/archive-repairs.ts)（`ArchiveRepairs`），通过 `exportVerificationTree` 导出不含 `.git` 目录、不含 commit message 与历史作者元数据的纯净文件树，杜绝盲验阶段受提交日志诱导。
- **多交付项隔离与路径穿越校验**：当 Manifest 包含多个交付项时，导出根目录内按 `candidate-N` / `artifact-N` 独立子目录严格隔离；所有待写入与挂载的相对路径均执行规范化与路径穿越校验（拒绝 `..`、绝对路径逃逸及符号链接越界），并在 `container-readonly` 档以只读挂载 + `--tools read,grep,find,ls` 供 Pi Judge 检查。

### 2.4 领域诚实性修复

1. **真实评分器修订绑定**：允许 [agent-execution.ts](../../typescript/src/work/domain/agent-execution.ts) 中的 `AgentExecution` 在 `role === "evaluator"` 时绑定 `kind: "grader"` 的真实 `RevisionRef`，清理原有为迎合校验而伪造 `kind: "agent"` 引用的不诚实做法。
2. **完整回执与终态一致**：内置 Pi Judge 执行归档时补齐 `output` 归档回执（与 `trace` 回执一并满足领域层成功不变量），使评价者 `AgentExecution` 正常进入 `succeeded` 终态，消除假完成或悬空运行状态。
3. **原始字节哈希**：交付制品与材料的内容摘要统一直接对原始二进制字节（`Uint8Array` / `Buffer`）计算 SHA-256，避免经 UTF-8 字符串转换导致非文本字节流损毁或哈希漂移。

### 2.5 跨进程崩溃核对与实时取消（遵循 `0009`）

- **统一 `sandboxId` 标识**：评价者沙箱采用统一的确定性/可关联 `sandboxId`，使账本记录、宿主机进程锁与底层容器运行实例能够准确对齐。
- **跨进程活体锁（`flockSync`）**：[pi-judge-runner.ts](../../typescript/src/work/adapters/providers/pi-judge-runner.ts)（`PiJudgeRunner`）复用 `runtime-files.ts` 与 `flockSync`，按 `gradingId` 在运行期间持有操作系统级排他文件锁；进程异常退出或宿主崩溃时由内核自动释放锁。
- **崩溃核对（`reconcileStale`）**：核对入口检查未终结 Pi Judge `GradingRecord` 对应的活体锁与底层容器/进程状态——锁仍被活跃进程持有时跳过；确认锁已释放且执行已中断时，仅核对已有回执并诚实收口为故障或取消终态，回收评价者沙箱，**绝不自动重跑模型**。
- **实时中断（`AbortSignal`）**：取消路径向 `PiJudgeRunner` 透传 `AbortSignal`，收到取消信号后立即终止运行中的 `text-no-tools` 子进程或停止 `container-readonly` 容器作业，待确认停止并释放资源后再提交 `cancelled` 终态。

### 2.6 `grounds ui` 薄壳闭环（遵循 `0011`）

- **异步驱动与停机清理**：在驱动层新增 `typescript/src/work/driver/pi-judge-gate.ts`，封装日常 Pi Judge 门禁的后台异步执行、按 `gradingId` 追踪活跃 `AbortController`、以及 `grounds ui` 进程停机时的优雅中止与资源回收。
- **薄壳 HTTP 路由**：[api-routes.ts](../../typescript/src/work/entry/ui/api-routes.ts) 不编排领域状态机，仅新增 3 个窄路由委托驱动层与应用层（全部受 `127.0.0.1`、随机 Token 会话鉴权与幂等 `requestId` 保护）：

| 方法与路径 | 响应与语义 | 委托对象 |
| --- | --- | --- |
| `POST /api/runs/:runId/gates/pi-judge` | 幂等受理内置 Pi Judge 日常 `gate` 并异步启动，立即返回 `202 Accepted`（含 `gradingId`） | `driver/pi-judge-gate.ts` → `Grading` / `PiJudgeService` |
| `POST /api/gradings/:gradingId/cancel` | 登记取消意图并通过 `AbortSignal` 实时中断在途子进程/容器 | `driver/pi-judge-gate.ts` + `Grading.cancel()` |
| `POST /api/gradings/:gradingId/reconcile` | 执行跨进程崩溃核对（仅核对事实与回收资源，绝不重跑模型） | `PiJudgeService.reconcileStale()` |

### 2.7 确定性验证命令硬门禁（Slice 3）

在盲验前为日常 `gate` 引入声明式确定性验证命令（单测、类型检查、lint 等），其结论作为领域硬门禁生效，LLM Judge 不可推翻：

- **任务契约声明（`TaskContent.verificationCommands`）**：
  - 在 `TaskContent` 中支持声明有序的 `verificationCommands` 列表（最多 32 条），每条包含稳定 `id`、顺序 `argv` 字符串数组（避免壳注入）、相对 `workdir`（规范化并拒绝路径穿越）及单命令 `timeoutMs`。
  - CLI `task create --checks-file` 与 `task revise --checks-file` 从外部配置文件加载并校验该列表，随 `TaskRevision` 不可变冻结。
- **配对绑定与领域硬拒绝（遵循 `0004`）**：
  - `GateBinding` 成对绑定 `checksDigest` 与 `expectedChecks`，强制**同在同缺**不变量（任务未声明检查命令时两者同时省略，声明时两者必须同时存在且摘要一致）。
  - `validateCheckResults` 强制提交的检查结果与 `expectedChecks` 形成严格 1:1 覆盖，且满足 `status === "passed" ⇔ exitCode === 0`；缺漏、多余或退出码与状态矛盾均直接拒绝。
  - 领域层 `acceptanceOf` 硬拒绝任何未通过的确定性命令（只要存在未通过检查，整条 `gate` 不可判为 `accepted`，LLM 逐条裁决不得推翻），并在门禁受理/提交入口封堵外部 Gate 会话绕过确定性命令。
- **独立一次性检查容器与隔离边界（遵循 `0005`、`0007`、`0009`）**：
  - 确定性命令运行在独立的一次性可写 `SandboxRuntimeV2` 检查容器（与只读 Pi Judge 容器完全隔离，以 `-checks` 后缀标识），绝不复用 Pi Judge 凭据或回环代理；
  - `sanitizeCheckEnvironment` 剥离全部 `secretSlots` 并默认强制 `network: { mode: "disabled" }`，严守 `0005` 绝不静默降级为 `host`；
  - stdout / stderr 单流实施 **4 MiB 硬上限** 截断并持久化至 `BlobStore`；严格排除 `timedOut: true`（包含超时强杀触发的 Docker `137` 退出码）防止误判为普通命令失败，超时或容器/运行时故障直接使评分落入 `grader_fault`；
  - 检查容器执行完成后立即销毁，仅将不可篡改的只读检查报告挂载/提供给后续只读 Pi Judge 审阅；
  - `reconcileStale` 同时核对并清理主评价容器与 `-checks` 检查容器，防止宿主异常退出遗留孤儿容器。
- **UI 展示与有界只读日志（遵循 `0011`）**：
  - `grounds ui` 详情页展示确定性检查结果表，并通过有界只读路由 `GET /api/gradings/:gradingId/checks/:checkId/output` 按需返回截断后的标准输出/标准错误日志。

### 2.8 结构化交付证明导出（Slice 4：`grounds work proof`）

面向 PR 审查与审计归档，提供零副作用、白名单脱敏的结构化交付证明导出闭环：

- **纯只读聚合与白名单脱敏（`DeliveryProofService` + `renderDeliveryProofMarkdown`）**：
  - 纯只读聚合指定 `TaskRun` 的冻结 Manifest（`Candidate` / `SavedArtifact`）、最新完整 `gate` `GradingRecord`（含确定性检查结果、逐条裁决、`JudgeMetadata` 与 `ExecutionMetrics`）以及归档完整性观测；
  - 严格执行**白名单脱敏**：仅输出可公开审计的业务字段，绝不泄露宿主机绝对路径、`workspace.ref`、`hostId`、`file://` URI 或原始 receipt 内部细节；
  - `ArchiveObservation.ref` 与状态如实呈现，当 `status === null`（尚未观测或无法确认）时诚实映射为 `"unknown"`，绝不伪造 `"intact"`；
  - `working` 类非 Git 产物（`SavedArtifact`）经 `verifiedArtifact` 复核其 `BlobStore` 内容摘要与完整性后再写入交付证明。
- **CLI 与 `grounds ui` 入口（遵循 `0011`）**：
  - CLI 新增 `grounds work proof --run RUN [--format md|json] [--repo PATH]`：`--format md`（默认）直接向标准输出打印纯 Markdown 文本，便于直接管道或复制粘贴进 PR；`--json`（及 `--format json`）保持标准 JSON 信封格式；
  - `grounds ui` 新增薄壳只读路由 `GET /api/runs/:runId/proof`，并在 Work Detail 页面提供一键预览与复制 PR 交付证明操作。

## 3. 实施切片与交付总览

| 切片 | 状态 | 范围与交付边界 |
| --- | --- | --- |
| **Slice 1：日常 `gate` 内核与 CLI 闭环** | **已实现** | `BUILTIN_PI_JUDGE_GATE_GRADER`（`builtin.pi-judge-gate.r1`）、`requestGate` 显式 `grader` 与外部评价者 `forbidden` 守卫、`PiJudgeService` 解耦共享内核、5 阶段协议与条件式二阶段（`gateVerdict(..., { forbidReuse: true })`）、无 `.git` 安全树导出与多交付项 `candidate-N`/`artifact-N` 隔离、领域诚实性修复（`kind: "grader"` / `output` 回执 / 原始字节哈希）、`flockSync` 活体锁 + `reconcileStale` + `AbortSignal` 实时取消及 CLI 门禁命令与回归测试 |
| **Slice 2：`grounds ui` 异步门禁闭环** | **已实现** | `typescript/src/work/driver/pi-judge-gate.ts` 异步调度与停机清理、[api-routes.ts](../../typescript/src/work/entry/ui/api-routes.ts) 3 个门禁路由（`202` 触发 / 取消 / 核对）及前端 Work Detail 验收触发、进度与裁决展示 |
| **Slice 3：确定性验证命令硬门禁** | **已实现** | `TaskContent.verificationCommands`（顺序 `argv`、相对 `workdir`、`timeoutMs`、最多 32 条）、`GateBinding` 配对绑定 `checksDigest` + `expectedChecks`（同在同缺）、`validateCheckResults` 1:1 覆盖与 `status === "passed" ⇔ exitCode === 0`、领域层 `acceptanceOf` 硬拒绝且封堵外部 Gate 绕过；独立一次性可写 `SandboxRuntimeV2` 检查容器（`sanitizeCheckEnvironment` 剥离 `secretSlots` + 默认 `network: { mode: "disabled" }` + 不降级 `host` + 4 MiB/流硬上限 + 排除 `timedOut: true` / Docker 137 误判转 `grader_fault` + 销毁后只读报告挂给只读 Pi Judge + `reconcileStale` 同步清理 `-checks` 容器）；CLI `task create/revise --checks-file` 与 `grounds ui` 检查表及 `GET /api/gradings/:gradingId/checks/:checkId/output` |
| **Slice 4：结构化交付证明导出（`grounds work proof`）** | **已实现** | 纯只读 `DeliveryProofService` + `renderDeliveryProofMarkdown`（白名单脱敏不泄宿主机路径/`workspace.ref`/`hostId`/`file://`/原始 receipt、`ArchiveObservation.ref` 与 `status === null` 诚实映射 `"unknown"`、`working` 产物经 `verifiedArtifact` 复核）；CLI `grounds work proof --run RUN [--format md\|json] [--repo PATH]`（`--format md` 默认纯 Markdown 输出，`--json` 标准信封）；`grounds ui` `GET /api/runs/:runId/proof` 与详情页一键预览/复制 |
