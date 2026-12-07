# 0007 决策记录：Schema 3 独立表、Host 一等运行时、评测 Trace 开关、Pi Bundle 供给与主干切流

- 状态：已接受并落地（2026-12-07 `S1`–`S4` 核心能力已实现并通过 SQLite / Microsandbox / Docker / Host 实测验证；`.grounds/defaults.json` 与 `grounds eval run` 便捷封装及 MySQL/PostgreSQL/Linux KVM 实机验证留待后续补充）
- 日期：2026-12-07
- 范围：记录 2026-12-07 核心领域设计对齐后确认的 5 项架构与体验决策，以及对 [愿景第二版](../vision.md) 中宿主机模式表述的微调依据。
- 关联文档：[项目愿景第二版](../vision.md)、[架构文档](../architecture.md)、[0005 SandboxRuntime v2 架构](0005-sandbox-runtime-v2-architecture.md)、[0006 通用评测与 Pi Judge 闭环](0006-universal-eval-and-pi-judge.md)。

## 1. 决策汇总

### 1.1 Schema 3：`SavedArtifact` 与 `ExperimentPlan` 升级为独立一等表
- **问题**：v0.3.0 为避免迁移曾将 `SavedArtifact`（`kind = "save-artifact"`）和 `ExperimentPlan`（`kind = "experiment-plan"`）借壳存在 `work_intents` 表，使 `work_intents` 同时承担幂等去重、异步调度和领域查询三种职责。
- **决策**：升级账本到 **Schema 3**，新增 `work_artifacts` 与 `work_experiment_plans` 两张独立表（仍采用“关键查询列 + `body_json` + `record_digest` + `version`”模式，SQLite / MySQL / PostgreSQL 共用 DDL）；`db upgrade` 从 Schema 2 平滑迁移时自动搬迁历史 `work_intents` 中的 `save-artifact` 和 `experiment-plan` 记录，零数据丢失。`work_intents` 回归纯粹的幂等去重与作业队列。
- **同时说明**：底层的通用内容寻址字节存储端口已重命名为 [blob-store.ts](../../typescript/src/work/ports/blob-store.ts)（`BlobStore` / `SqlBlobStore`），明确区分 `Artifact`（交付产物）、`Trace`（过程轨迹）、`Evidence`（判分依据）与 `BlobStore`（字节存储），保留 `work_evidence` / `work_evidence_chunks` 物理表名兼容既有账本。

### 1.2 `runtime: host` 作为问答 / Skill / MCP 评测的一等显式选项
- **愿景微调依据**：[愿景第二版](../vision.md) 原仅将宿主机模式定位为“无 Docker 时的可选降级”。在真实团队问答、Skill 与内网 MCP 评测场景中，用户常需直接复用本机已安装的外部 Agent CLI、登录态与 MCP 服务，而不需要先构造重型自定义镜像。经项目负责人明确确认，微调 [vision.md](../vision.md) 第 3.4 节与第 5.3 节：
  - 日常编码开发仍坚持本地容器（Microsandbox 首选 / Docker 兜底）为主路径；
  - 明确支持显式选择 `runtime: "host"`（`isolation: "host"`）作为问答 / Skill / MCP 评测及无容器环境的一等选项；
  - **硬约束不变**：`policy: "auto"` 绝不静默降级为 `host`；凡走 `host` 模式的运行，账本与 `ExperimentComparison` 报告必须如实标注 `isolation: "host"` 并在跨批次对比中披露隔离差异。

### 1.3 评测评分器显式 `includeTrace` 开关
- **决策**：在评分器配置与评测绑定上增加 `includeTrace?: "none" | "events" | "raw"`，**默认 `"none"`**（维持只看冻结交付物与参考材料的客观防偏见边界）。
- 当评测目标包含工具使用合规性、Skill 触发路径或知识检索过程时，可显式设为 `"events"`（传入归一化结构化事件流）或 `"raw"`（附加原始流），并将其摘要纳入 `GradingRecord.materials` 绑定以保证复现性。

### 1.4 内置 Pi Agent Judge 容器只读档的开源级三层供给策略
- **背景**：`@earendil-works/pi-coding-agent` CLI 为纯 JavaScript 单文件 ESM bundle（无平台原生二进制），已在 Apple Silicon Microsandbox microVM 内实测挂载至 `node:22-alpine` 499ms 跑通。
- **决策**：采用三层渐进解析，并在 `JudgeMetadata` 中固定记录 `piSource`（`"bundled" | "image" | "override"`）与 `piVersion`：
  1. **显式覆盖（`override`）**：若设置 `GROUNDS_PI_CLI` 指向本地 bundle 路径，以 `mode: "ro"` 只读挂载至容器 `/opt/grounds-pi/cli.js` 并以 `node /opt/grounds-pi/cli.js ...` 运行；
  2. **自定义镜像内置（`image`）**：若评分器显式声明 `piSource: "image"`（或自定义非默认 OCI 镜像且未指定 override），直接调用镜像内 `pi`；
  3. **默认零配置（`bundled`）**：默认自动解析 Grounds 锁定/已安装的纯 JS `pi` bundle 并以只读方式挂载进通用 `node:22-alpine` 镜像，实现跨 `amd64`/`arm64` 零构建开箱即用与团队版本一致。

### 1.5 主执行循环切换至 `SandboxRuntimeV2` + 高层流畅 CLI 工作流
- **主干切流**：将 `ManagedTaskDriver`（以及托管 worker 的沙箱准备、执行、日志与停止验证）接入 `SandboxRuntimeV2` + `RuntimeRouter`（支持 `microsandbox` / `docker` / `host` 三档运行时，同时保留旧 `grounds.devcontainer/v1` 向后兼容）。
- **高层入口去繁琐化**：保留底层原子命令给脚本与 Agent，同时提供项目级默认配置（`.grounds/defaults.json` 或账本默认设置）与一键式高层工作流命令（如 `grounds work quick-run` / `grounds eval run`），消除“跑一次任务手工敲 6 条原子命令”的体验摩擦。

## 2. 分步实施计划

| 切片 | 内容 | 验证门禁 |
| --- | --- | --- |
| **S1：Schema 3 独立表与迁移（已实现，验证通过）** | 新增 `work_artifacts` 与 `work_experiment_plans` 表（[schema.ts](../../typescript/src/work/adapters/sql/schema.ts)）、仓储端口（[repositories.ts](../../typescript/src/work/ports/repositories.ts)）、Schema 1/2 → 3 自动迁移与无损回填（[sql-store.ts](../../typescript/src/sql-store.ts)） | SQLite 建库、Schema 2 历史 `work_intents` 无损回填、三引擎 17 表 DDL 一致性与完整性校验（[work-storage.test.ts](../../typescript/test/work-storage.test.ts)、[sql-dialect.test.ts](../../typescript/test/sql-dialect.test.ts)） |
| **S2：`HostRuntime` + `SandboxRuntimeV2` 主干切流（已实现，验证通过）** | 新增 [HostRuntimeAdapter](../../typescript/src/work/adapters/host/runtime.ts)（`grounds.host/v1` / `isolation: "host"`）、扩展 [RuntimeRouter](../../typescript/src/work/application/runtime-router.ts) 显式 `host` 策略、落地 [SandboxV2TaskRunner](../../typescript/src/work/driver/sandbox-v2-task-runner.ts) 并打通 [SandboxLifecycle](../../typescript/src/work/application/sandbox-lifecycle.ts) 对 v2 沙箱的 pause/release | 真实 Apple Silicon Microsandbox microVM 端到端交付 + `HostRuntimeAdapter` 端到端交付 + 隔离标注与防静默降级回归（[work-adr0007-s2-s4.test.ts](../../typescript/test/work-adr0007-s2-s4.test.ts)） |
| **S3：评测 `includeTrace` + Pi Bundle 只读挂载（已实现，验证通过）** | `BuiltinPiJudgeGrader` 支持 `includeTrace`（`none`/`events`/`raw`）与三层 `pi` 解析（[pi-judge.ts](../../typescript/src/work/application/pi-judge.ts)、[pi-judge-runner.ts](../../typescript/src/work/adapters/providers/pi-judge-runner.ts)） | `includeTrace: "events"` 工具调用轨迹透传验证 + 真实 Microsandbox 内零自定义镜像只读挂载 `/opt/grounds-pi` 实测（[work-adr0007-s2-s4.test.ts](../../typescript/test/work-adr0007-s2-s4.test.ts)） |
| **S4：高层顺手 CLI 入口（已实现，验证通过）** | 新增 `grounds work quick-run`、`work run-v2`、`work define-host-environment`、`work artifacts`、`experiment list`（[work-cli.ts](../../typescript/src/work/entry/work-cli.ts)） | `grounds work quick-run --host` + `work artifacts` 端到端 CLI 回归（[work-adr0007-s2-s4.test.ts](../../typescript/test/work-adr0007-s2-s4.test.ts)） |
