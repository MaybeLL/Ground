# 0006 模块设计：通用评测与内置 Pi Agent Judge 闭环

- 状态：已接受并落地（`M2-a`–`M2-d` 评测主链路已实现并通过回归及 Apple Silicon Microsandbox 实测验证；日常开发验收门禁 `purpose: "gate"` 接入内置 Pi Judge 留待后续扩展，当前 `PiJudgeService` 专注 `purpose: "measure"` 评测闭环）
- 日期：2026-12-06
- 范围：解决 [愿景第二版](../vision.md) 中“通用 Agent 评测与 Coding 开发并重、直接建集/导入、内置轻量 Pi Agent Judge、质量与耗时/Token 统一对照”的设计缺口，在复用 v0.3.0 既有评测与制品骨架的前提下补齐闭环。
- 关联文档：[项目愿景第二版](../vision.md)、[软件设计原则](../software-design.md)、[决策 0007：内置 Pi Judge 边界](../decisions/0007-builtin-pi-judge-boundary.md)、[决策 0008：双源评测集与诚实对照](../decisions/0008-dual-source-suites-and-honest-comparison.md)、[SandboxRuntime v2 方案](sandbox-runtime-v2.md)、[现有任务与标尺定义](../../typescript/src/work/domain/definitions.ts)、[现有评测集用例](../../typescript/src/work/application/evaluation-suites.ts)、[现有评分器定义](../../typescript/src/work/application/rule-definitions.ts)、[现有实验汇总](../../typescript/src/work/application/experiment-results.ts)、[现有 Provider 端口](../../typescript/src/work/ports/agent-provider.ts)。

## 1. 现状盘点与核心缺口

v0.3.0 已在领域层和应用层具备非 Git `working` 任务、`SavedArtifact` 内容寻址存证、`strategy: "agent"` 评分器定义、托管 Evaluator 盲验冻结协议以及单批次按标尺汇总的基础骨架，但存在 4 处实质缺口：

1. **评测集强依赖历史 `Work / TaskRun`**：[evaluation-suites.ts](../../typescript/src/work/application/evaluation-suites.ts) 要求每道题必须指向历史 `runId + deliveryId`，无法直接定义或导入一份问答、知识检索、文档或代码题集开跑评测。
2. **非 Git 通用任务强迫 JSON 文件清单包装**：[managed-delivery.ts](../../typescript/src/work/domain/managed-delivery.ts) 要求 `working` 任务的 Agent 最终消息必须是声明工作区文件路径的特定 JSON，对纯问答/知识检索类任务会扭曲被测 Agent 的自然输出。
3. **缺少 `pi` Provider 与开箱可用的内置 Pi Agent Judge**：[agent-provider.ts](../../typescript/src/work/ports/agent-provider.ts) 仅有 `claude-code` 与 `codex`；且配置 Agent 评分器需要手工分别发布 Agent 修订与环境修订，缺少面向纯文本问答的高效无工具评判路径。
4. **缺少耗时与 Token 成本采集及跨批次可比性对比**：`ProviderEvent` 未定义 `usage` 事件，[experiment-results.ts](../../typescript/src/work/application/experiment-results.ts) 仅汇总单批次质量指标，无耗时/Token 统计，也无多批次可比性校验与对照输出。

## 2. 双源评测集与声明式导入

### 2.1 统一不可变案例模型（`grounds.evaluation-suite/v2`）
保持不可变 `Definition / Revision`（`kind = "suite"`）与内容寻址存证（`r.evidence`），将案例来源显式区分为两种 `origin`（同时保持对 `v1` 历史快照的只读兼容）：

```ts
export type CaseOrigin =
  | {
      readonly type: "direct";
      /** 直接导入时内联或引用的题目修订；非代码任务无需任何 Git 仓库或提交 */
      readonly materialOrigin: "inline" | "file";
    }
  | {
      readonly type: "historical";
      readonly runId: Id;
      readonly deliveryId: Id;
      readonly manifestDigest: Digest;
      readonly archiveId: Id;
      readonly archiveReceipt: string;
      readonly commit: string | null;
      readonly artifactSlot?: string;
    };
```

- **直接来源（`direct`）**：每道题直接绑定一个冻结的 `TaskRevision`（`coding` 或 `working`）；其评分参考材料（`reference-answer`、`hidden-test`、`rubric-context`）在发布快照时直接读入字节、计算 SHA-256 并写入内容寻址存储，不再要求预先跑完一轮历史 `Work / TaskRun`，也不依赖任何 Git 远端标签。
- **历史来源（`historical`）**：沿用现有 `suite publish` 流程，继续在发布快照与启动新实验批次前核对原交付归档可用性（`unavailable` 的交付不得进入新批次）。

### 2.2 声明式题集导入（`grounds suite import <file>`）
一等支持从单个 JSON 或 YAML 文件一次性冻结发布评测集修订（同一文件可混合 `coding` 与 `working` 题目）：

```yaml
format: grounds.suite-import/v1
name: team-qa-and-coding-bench
defaults:
  kind: working                 # coding | working
  capture: final-message        # final-message | files
  grader:
    type: builtin-pi-judge      # builtin-pi-judge | rule | test | ref:<graderId>
    scale:
      form: category
      categories: [Pass, Partial, Fail]
    rubric: |
      对照参考答案与关键事实逐项判断：全部准确且有依据判 Pass；
      核心结论正确但遗漏重要细节或依据不足判 Partial；关键事实错误或答非所问判 Fail。
cases:
  - key: qa-timeout-triage
    title: 定位订单服务偶发超时排查路径
    prompt: 当订单接口在高峰期出现偶发 504 超时时，按本团队架构应按什么顺序排查？
    referenceAnswer: |
      1. 先查网关与上游超时配置差异……
  - key: fix-retry-backoff
    kind: coding
    title: 修复重试退避上限溢出
    repository: /path/or/repo-ref
    baseline: "<40-or-64-hex-commit>"
    criteria:
      - id: c1
        statement: 退避时间不超过配置的 maxBackoffMs
    hiddenTests:
      - ./hidden/backoff.test.ts
    grader:
      type: test
      environment: env-node22
      commands: [["npm", "test", "--", "/grounds-grader/backoff.test.ts"]]
```

**导入不变量**：
- 整个导入操作受 `requestId` 幂等保护；所有外部文件（隐藏测试、参考答案文件）在进入事务前完成读取、规范路径校验与哈希摘要；
- 导入自动为每道内联题创建或复用不可变 `TaskRevision`，再在单事务内发布冻结的 `SuiteRevision`（不静默修改既有修订）。

## 3. 非 Git 通用任务的一等交付采集

扩展 [definitions.ts](../../typescript/src/work/domain/definitions.ts) 中的 `OutputSlot`：

```ts
export type OutputCaptureMode = "final-message" | "files";
export interface OutputSlot {
  readonly key: string;
  readonly required: boolean;
  /** 默认兼容旧定义：未声明时按 "files" 处理；新建纯问答/文档任务默认为 "final-message" */
  readonly capture?: OutputCaptureMode;
}
```

- **`capture: "final-message"`**：被测 Agent 正常用自然语言/Markdown 作答；任务结束时 Grounds 自动将提取出的最终回复原文写入不可变 `SavedArtifact`（单文件 `answer.md`，摘要与 `artifact:<digest>` 回执与文件模式完全一致）。若最终回复为空或 Provider 失败，记为缺失/失败，绝不生成空通过交付。
- **`capture: "files"`**：保留现有显式文件槽位声明与可移植路径校验，用于多文件文档、图表、数据导出或非 Git 工作区产物。
- **`coding` 任务**：保留 Git 候选提交归档 + 可选附加制品槽位。

## 4. `pi` Provider 与内置 Pi Agent Judge

### 4.1 `pi` 一等 Provider（`adapters/providers/pi.ts`）
在 [agent-provider.ts](../../typescript/src/work/ports/agent-provider.ts) 中扩展 `ProviderName = "claude-code" | "codex" | "pi"`：
- **标准无界面调用**：
  `pi --print --mode json --offline --no-extensions --no-mcp --no-skills --no-context-files [--provider P --model M] [--tools ... | --no-tools] <prompt>`
- **严格隔离与防挂起**：
  - 配合 [SandboxRuntime v2 方案](sandbox-runtime-v2.md)，所有无界面执行强制 `.stdinNull()`；
  - 强制 `--offline --no-extensions --no-mcp --no-skills --no-context-files`，防止宿主机或工作区内的隐式插件/上下文文件污染评测对照变量（需要测特定 Skill 时由实验配置显式注入 `--skill <path>`）。
- **结构化轨迹与用量解码**：解析 Pi JSONL 事件流（`session`、`message_start`/`message_end`、`tool_execution_start`/`tool_execution_end`、`turn_end`、`agent_settled`），提取最终回复与每轮 `usage`。

### 4.2 内置 Pi Agent Judge（两档隔离执行 + 用户自带模型凭据）
将 Pi 能力封装为开箱可用的内置评分器路径（既服务日常开发的独立验收 `criteria` 标尺，也服务评测集的 `category` / `numeric` 标尺）：

| 运行档位 | 适用场景 | 执行隔离与工具权限 | 账本标注字段 |
| --- | --- | --- | --- |
| **容器只读档（`container-readonly`）** | `coding` 任务、带文件工作区/代码材料的 `working` 任务、或用户显式要求强制容器隔离 | 在独立 Evaluator 容器（Microsandbox 首选 / Docker 兜底）中运行 `pi`，被评交付与隐藏参考材料**全部只读挂载**，Pi 仅启用只读检查工具（`--tools read,grep,find,ls`），绝不授予写文件或任意改写权限 | `judgeIsolation: "container-readonly"` + 容器 `isolation`（`microvm` / `shared-kernel`） |
| **无工具纯文本档（`text-no-tools`）** | 纯文本/问答/文档类 `working` 任务（无需读取仓库或运行命令，且未强制容器模式） | 在独立干净会话中以 **`--no-tools`** 运行 Pi Judge（零文件系统、零 Shell、零 MCP 权限），仅将冻结题目、冻结最终回答、参考答案与 Rubric 作为纯文本输入，输出严格结构化 JSON 裁决 | `judgeIsolation: "text-no-tools"` |

**核心约束**：
1. **模型与凭据不锁定单一厂商**：复用用户本机配置的任意模型与凭据（OpenAI / Anthropic / Gemini / OpenAI 兼容端点）；容器档优先通过 Microsandbox `SecretSlotSpec` 经 TLS 边界注入，真实密钥永不写入账本或评测集快照。
2. **可复现元数据固定**：每次 Agent Judge 评分都在 `GradingRecord` 中固定记录 `judgeProvider`、`judgeModel`、`rubricDigest`、`judgeIsolation` 以及 Judge 自身的原始轨迹、耗时和 Token 用量。
3. **结构化裁决校验**：Judge 输出必须通过严格 Schema 校验（`criteria` 逐条结论 + 证据，或 `category` 必须命中声明类别 + 依据，或 `numeric` 落在 `[min, max]` + 依据）；解析失败或格式违规记为 `indeterminate` / grader fault，绝不降级成默认通过。
4. **严守独立性与非目标边界**：日常开发验收仍严格遵循盲验冻结协议（`blind → freeze → reconcile → submit`），且评测与验收阶段均严禁人工介入；内置 Pi 能力只服务于独立验收与评测评分，不演变成 Grounds 自研的通用日常开发 Coding Agent。
5. **增量演进（见 [主干切流与 Schema 3 方案](runtime-cutover-and-schema3.md)）**：评测评分器默认不读取被测 Agent 过程轨迹，支持显式 `includeTrace: "none" | "events" | "raw"` 开关按需评审工具调用过程；容器只读档支持三层 `pi` 供给策略（默认只读挂载锁定纯 JS bundle 至 `node:22-alpine`，同时支持自定义镜像与 `GROUNDS_PI_CLI` 覆盖）。

## 5. 耗时与 Token 成本采集及跨批次对照（`experiment compare`）

### 5.1 统一资源指标采集
在 [agent-provider.ts](../../typescript/src/work/ports/agent-provider.ts) 的 `ProviderEvent` 中增加：

```ts
| {
    readonly kind: "usage";
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly totalTokens?: number;
    readonly costUsd?: number;
    readonly model?: string;
  }
```

并在每个执行/成员记录上落盘归一化指标 `ExecutionMetrics`：
```ts
export interface ExecutionMetrics {
  readonly wallDurationMs: number;
  readonly usageCoverage: "complete" | "partial" | "unavailable";
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
}
```
- **诚实统计原则**：若某 Provider（或某次中断执行）未上报 Token 用量，记为 `usageCoverage: "unavailable"` 且不计入 Token 均值分母，输出结果显式展示覆盖率（如 `18/20 runs reported usage`），绝不用 `0` 填补缺失值。

### 5.2 跨批次对照查询（`experiment compare`）
扩展 [experiment-results.ts](../../typescript/src/work/application/experiment-results.ts)（新增只读查询服务 `ExperimentComparison`），输出可直接被 CLI 表格、JSON 导出和未来 `grounds ui` 对比图表消费的统一结构：
1. **可比性前置核验（`comparability`）**：比对所有输入批次的 `suiteRevisionId`、`graderRevisionId` 集合、`repeatCount` 与运行隔离级别；完全一致为 `"comparable"`，存在差异为 `"warning"` 或 `"incomparable"` 并逐项列出原因，绝不静默误导。
2. **质量与资源汇总矩阵（`batches[]`）**：每批次每个评分维度输出 `planned / adopted / valid / indeterminate / executionErrors`、`categories` 计数与百分比（如 `Pass / Partial / Fail` 堆叠占比）或 `numericMean`，以及 `durationMs`（均值 / P50 / P95）与 `tokens`（均值 / 中位数 / `usageCoverage`）。
3. **逐题差异下钻（`caseDiffs[]`）**：以首个批次为基线，列出每个题目的各批次结论、耗时、Token、以及相对基线的变化标记（`improved` / `regressed` / `unchanged` / `mixed` / `error`），直接关联到冻结交付与 Judge 依据证据 ID。

## 6. 备选方案对比

| 决策点 | 备选方案 | 最终选择与理由 |
| --- | --- | --- |
| **纯文本/问答类 Judge 隔离形态** | 无论代码还是纯文本问答，一律强制每题新起独立容器 | **选两档模式（代码/文件进只读容器，纯文本支持 `--no-tools` 轻量隔离，可配置强制进容器）**。50–200 题纯文本问答评测下大幅降低延迟与资源消耗，同时零工具权限消除了文件系统/命令风险，并在账本中诚实标注隔离档位。 |
| **内置 Judge 模型来源** | 强绑单一云端模型厂商 | **选复用用户本机配置的任意模型与凭据**，兼容 OpenAI / Anthropic / Gemini / 私有兼容端点，避免厂商锁定并贴合团队真实内网/私有部署环境。 |
| **直接建集方式** | 仅靠命令式逐条 `task create` + `suite publish` | **选声明式 JSON/YAML 题集导入 + 历史沉淀共存**。大幅降低构建 30–100 题私有评测集的摩擦，同时底层仍落入同一套不可变 `TaskRevision` / `SuiteRevision` 账本。 |
| **问答任务交付方式** | 继续要求 `working` 任务输出固定 JSON 声明工作区文件 | **选 `OutputSlot.capture = "final-message" | "files"`**。不干扰被测 Agent 的自然作答，又保留多文件产物的完整存证能力。 |

## 7. 分步实施切片与验证计划

| 切片 | 内容 | 必过验证 |
| --- | --- | --- |
| **M2-a：`pi` Provider 与用量采集（已实现，验证通过）** | 新增 [pi.ts](../../typescript/src/work/adapters/providers/pi.ts) 与 [metrics.ts](../../typescript/src/work/domain/metrics.ts)，扩展 `ProviderEvent("usage")`、`FrozenTrace.usage` 与 `AgentExecution.metrics`，补齐 `claude-code` / `codex` / `pi` 三家用量解码与 `ProviderTraceCapture` 聚合 | 三个 Provider 轨迹+用量契约测试（[work-provider-contract.test.ts](../../typescript/test/work-provider-contract.test.ts)、[work-provider-pi-and-metrics.test.ts](../../typescript/test/work-provider-pi-and-metrics.test.ts)，含缺失用量 `unavailable` 不填 0 与真实 Microsandbox 内 `pi 1.1.0` 集成测试，15/15 通过） |
| **M2-b：通用交付与双源评测集导入（已实现，验证通过）** | 扩展 `OutputSlot.capture`（`final-message` 自动冻结 `answer.md`，[definitions.ts](../../typescript/src/work/domain/definitions.ts)、[managed-task.ts](../../typescript/src/work/driver/managed-task.ts)）；升级 [evaluation-suites.ts](../../typescript/src/work/application/evaluation-suites.ts) 支持 `grounds.evaluation-suite/v2`（`origin: "direct"`）与 `grounds suite import`（[suite-import.ts](../../typescript/src/work/entry/suite-import.ts)） | 混合 `coding` + `working` YAML/JSON 题集导入、幂等重放、非 Git 问答零 Git 触碰与 `final-message` 自动冻结/空回答拒收回归（[work-suite-import-m2b.test.ts](../../typescript/test/work-suite-import-m2b.test.ts)） |
| **M2-c：内置 Pi Agent Judge 两档运行（已实现，验证通过）** | 落地 [pi-judge.ts](../../typescript/src/work/application/pi-judge.ts)、[pi-judge-runner.ts](../../typescript/src/work/adapters/providers/pi-judge-runner.ts) 与 `GradingRecord.judgeMetadata`：容器只读档（`--tools read,grep,find,ls` + 只读挂载 `/grounds-delivery` 与 `/grounds-grader`）与无工具纯文本档（`--no-tools`），严格 JSON 裁决校验与 `grounds grade define-pi-judge` / `run-pi-judge` CLI | 两档隔离测试（含 Apple Silicon 真实 Microsandbox microVM 只读挂载防改写验证、`text-no-tools` 子进程参数与零工具守卫、畸形输出记 `grader_fault`、评测执行禁人工介入，[work-pi-judge-m2c.test.ts](../../typescript/test/work-pi-judge-m2c.test.ts)） |
| **M2-d：跨批次对比与资源汇总（已实现，验证通过）** | 实现 [experiment-comparison.ts](../../typescript/src/work/application/experiment-comparison.ts) 与 `grounds experiment compare`（可比性前置核验、质量分布与占比、耗时均值/P50/P95、带 `usageCoverage` 分母的诚实 Token 汇总、独立 Judge 资源汇总与逐题 diff 下钻） | 同题集多批次对比、缺失用量分母诚实性、`repeatCount` 警告与 `suiteRevisionId` / `graderRevisionIds` / `isolation` 不可比告警回归（[work-experiment-compare-m2d.test.ts](../../typescript/test/work-experiment-compare-m2d.test.ts)） |
