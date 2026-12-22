# 0007 内置轻量 Pi Agent 严守 Judge 边界

- 状态：生效（`measure` 与日常 `gate` 已实现）｜日期：2026-12-17｜范围：`PiJudgeService`、`PiJudgeRunner` 与内置能力边界
- 关联：[愿景](../vision.md)、[评测与 Pi Judge](../td/universal-eval-and-pi-judge.md)、[日常 Gate Pi Judge](../td/daily-gate-pi-judge.md)、[切流与 Schema 3](../td/runtime-cutover-and-schema3.md)

## 设计约束

**允许集成轻量 Pi Agent 专职承担独立验收与评测评分（Agent Judge），严禁借此演变成 Grounds 自研的通用日常开发 Coding Agent。**

- 日常开发与被测对象优先接入用户自带外部 Agent（Claude Code / Codex / Gemini CLI 等），不强迫换工具。
- 内置 Pi Judge 分两档隔离：`text-no-tools`（纯文本任务，`--no-tools` 零文件零 Shell 零 MCP）与 `container-readonly`（代码/文件任务，只读挂载材料，仅开 `read,grep,find,ls`）。
- 容器只读档采用三层 `pi` 供给（`override` / `image` / `bundled` 只读挂载至 `node:22-alpine`），`JudgeMetadata` 固定记录模型、Rubric 摘要、`judgeIsolation`、`piSource` 与 `piVersion`。
- 模型与凭据复用用户本机配置，不锁定厂商；输出须过严格 Schema 校验。

## 原因与取舍

让独立验收与通用评测开箱即用、权限受控且跨架构零构建可复现，同时避免与 Claude Code / Codex 在通用 Coding Agent 赛道直接竞争、分散核心差异化精力。

## 何时可打破

仅当项目愿景（[vision.md](../vision.md) 非目标第 1 条）经负责人明确修订决定自研通用 Coding Agent 时，方可打破本约束。
