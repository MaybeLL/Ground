# 0008 双源评测集与诚实跨批次对照

- 状态：生效（已实现）｜日期：2026-12-07｜范围：`Suite`、`ExperimentPlan`、`ExperimentRun` 与 `ExperimentComparison`
- 关联：[通用评测与 Pi Judge 方案](../td/universal-eval-and-pi-judge.md)、[目标模型](../concepts/target-model.md)

## 设计约束

**评测集支持直接导入与历史沉淀双来源；实验方案与成员一经创建即冻结，汇总与跨批次对照必须严格诚实。**

- `grounds.evaluation-suite/v2` 同时支持 `direct`（JSON/YAML 直接导入，非代码任务零 Git 依赖）与 `historical`（从已验证归档的历史交付沉淀），发布与启动前均须冻结内容摘要与材料。
- `ExperimentPlan` 创建时为每个评测项冻结环境解析表，不接受临时覆盖环境；`ExperimentRun` 发起时一次性登记不可变成员（评测项键 × 重复序号），失败不自动补跑凑样本数。
- 汇总与对照由持久化数据经代码计算（不靠 Agent 写报告），同时输出质量结论、墙钟耗时与 Token/费用，并显式给出覆盖分母，绝不用 0 伪造缺失指标。
- `ExperimentComparison` 严格校验 `suiteRevisionId` 与 `graderRevisionIds` 一致性，并显式披露 `repeatCount` 以及 worker / judge 的 `isolation` 差异（含 `host` 与 `shared-kernel` 回退告警）。

## 原因与取舍

既支持零前置门槛直接建集跑对比实验，也支持从真实开发沉淀私有题集；严格可比性校验防止拿不同隔离条件或缺失数据的批次得出误导结论。

## 何时可打破

若未来引入跨题集宏观趋势看板，须另建独立统计视图，不得放宽 `ExperimentComparison` 的严格对照校验。
