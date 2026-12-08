# 0001 六边形核心与解耦存储

- 状态：生效（已实现）｜日期：2026-12-07｜范围：`typescript/src/work/` 分层、SQL 账本与字节存储
- 关联：[架构文档](../architecture.md)、[目标模型](../concepts/target-model.md)、[Schema 3 方案](../td/runtime-cutover-and-schema3.md)

## 设计约束

**领域层保持纯逻辑无 I/O；存储经抽象端口解耦，默认以本地 SQLite 体验优先。**

- 依赖单向无环：`domain/` 只能依赖自身，`application/` 仅依赖 `domain/` 与 `ports/`，由 `test/work-architecture.test.ts` 静态守卫。
- 领域与应用层禁止引入 SQL 方言或具体驱动；保留 SQLite / PostgreSQL / MySQL 共用 DDL 与适配器，但迭代优先级以本地 SQLite 零配置开箱为准。
- `work_intents` 只承担幂等去重与作业队列，禁止借壳存放业务对象（`SavedArtifact` 与 `ExperimentPlan` 独立成表）。
- 严格区分 `Artifact`（交付产物）、`Trace`（过程轨迹）、`Evidence`（判分依据）与底层 `BlobStore`（内容寻址字节存储端口）。

## 原因与取舍

让领域不变量可无库无容器单测，同时既保证个人本地零部署体验，又让未来扩展团队共享数据库只需改适配器。放弃了“为了三数据库最低公分母扭曲模型”和“所有实体塞进通用 JSON 意图表”。

## 何时可打破

仅当项目放弃本地单机优先或明确放弃多数据库扩展能力时，经负责人确认后修订本约束。
