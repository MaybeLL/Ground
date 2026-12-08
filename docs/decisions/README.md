# Decisions

All decisions build on the [project vision](../vision.md). Decision status describes an accepted direction, not implementation completion. Read each record's scope, implementation state, and evidence before relying on it.

| Decision | Status | Implementation |
| --- | --- | --- |
| [0001 — 通用 Agent 评测：开发共识与关键决策归档](0001-unified-agent-evaluation.md) | Accepted & archived (D1–D150 rationale; current rules in R3 target model & 0003–0007) | Core model implemented in v0.3.0 + 0004–0007; standalone `env` (D150) pending independent review |
| [0001 — 通用 Agent 执行与评测：目标模型（R3）](0001-target-model.md) | Accepted (D129–D149 + 0003–0007); current consolidated target model | Core implemented (v0.3.0 + 0004–0007); `grounds ui`, gate Pi Judge & Linux KVM pending |
| [0002 — 通用 Agent 执行与评测：实现方案](0002-implementation-plan.md) | Accepted (second edition) | P0–P5 backbone shipped in v0.3.0; superseded in part by vision v2 gaps |
| [0003 — 重启校准：愿景第二版与核心设计约束](0003-vision-v2-restart.md) | Accepted direction (2026-12-04) | Pending; four v2 gaps tracked in [vision.md](../vision.md#7-与现有设计及-v030-实现的差距) |
| [0004 — 本地容器与沙箱运行时选型：Microsandbox 首选与 Docker 兜底双驱动](0004-sandbox-runtime-selection.md) | Accepted & implemented on macOS (2026-12-06) | Microsandbox + Docker v2 adapters & router verified on macOS; Linux KVM verification pending |
| [0005 — 模块设计：SandboxRuntime v2 与容器自主/兜底介入架构](0005-sandbox-runtime-v2-architecture.md) | Accepted & implemented on macOS (2026-12-06) | M1-a–M1-d + `SandboxV2TaskRunner` verified on macOS; Linux KVM, CLI PTY shell & legacy devcontainer retirement pending |
| [0006 — 模块设计：通用评测与内置 Pi Agent Judge 闭环](0006-universal-eval-and-pi-judge.md) | Accepted & implemented (2026-12-06) | M2-a–M2-d implemented & verified (incl. real Microsandbox Pi 1.1.0 and RO Judge mounts); refinements in 0007 |
| [0007 — Schema 3 独立表、Host 一等运行时、评测 Trace 开关、Pi Bundle 供给与主干切流](0007-runtime-cutover-schema3-and-eval-refinements.md) | Accepted & implemented (2026-12-07) | S1–S4 implemented & verified (SQLite, Microsandbox microVM, Docker v2, Host) |
