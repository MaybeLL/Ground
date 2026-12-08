# 0006 容器可控介入留痕与评测严禁介入

- 状态：生效（应用层与 CLI 留痕已实现；交互式 PTY 壳待补）｜日期：2026-12-07｜范围：日常开发执行模式、`ContainerIntervention`、`AgentExecution.interventions`
- 关联：[目标模型](../concepts/target-model.md)、[SandboxRuntime v2 方案](../td/sandbox-runtime-v2.md)

## 设计约束

**日常开发并列支持容器托管与外部会话协作；托管容器允许两级兜底介入且必须留痕，评测与评价者严禁写入介入。**

- 托管容器常态以无界面结构化流（`.stdinNull()`）自主推进；只读观测日志（`streamLogs` / `readonly attach`）不构成介入，`autonomy` 保持 `autonomous`。
- 写入式兜底介入分两级（`container-shell`、`stop-and-steer` / `agent-takeover`），每次写入介入必须向 `AgentExecution.interventions` 追加不可变记录，读时派生 `autonomy = "human-assisted"`；断开终端（`detach()`）绝不杀死底层作业。
- 应用层与端口层双重硬拒绝：归属 `ExperimentRun` 的 `TaskRun` 与所有 `role === "evaluator"` 执行一律禁止写入式介入（返回 `forbidden`）。
- 即使开发轮次发生人工介入，交付冻结与独立上下文验收隔离规则丝毫不降级。
- 不得因交互设计或环境准备缺陷迫使用户频繁进容器手工操作（介入是兜底控制权而非常态）。

## 原因与取舍

既保留多 Agent 并发自主推进的“少盯盘”体验，又给足异常纠偏控制权，同时避免人工干预污染评测对照公平性。放弃了默认把自主 Agent 跑在 PTY 里的方案（ANSI 控制符会破坏结构化轨迹）。

## 何时可打破

不得在常规评测中放开写入介入；若未来支持“人机协同评测”专项实验类型，须单独设计并显式标识，不可复用现有自主评测口径。
