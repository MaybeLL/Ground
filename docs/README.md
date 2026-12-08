# Documentation

Grounds keeps a versioned ledger of requirements, issues, development runs, candidates, independent verification, and delivery records. Claims and test evidence are stored explicitly; an unverified claim is not a successful verification.

- [Vision and core principles](vision.md): highest-level product positioning, core values, derived design constraints, and v2 gaps (second edition, 2026-12-04); every design builds on it.
- [Architecture](architecture.md): current structure of the work model and its SQL storage, with how to verify a storage change.
- [Getting started](getting-started.md): requirements, source build, and configuration.
- [Release process](releases.md): GitHub automation and distribution gates.
- [Vendored renderer security review](vendor-security.md): known advisories and integration boundaries.
- [Contribution guide](../CONTRIBUTING.md): local checks and pull requests.
- [Software design principles](software-design.md): design and review rules inspired by Ousterhout's published material.
- [Documentation maintenance](documentation.md): responsibilities, reading routes, update triggers, and validation.
- [Decisions](decisions/README.md): accepted directions, alternatives, and implementation status.
- [通用 Agent 评测关键决策归档（0001）](decisions/0001-unified-agent-evaluation.md): condensed archive of foundational decisions (D1–D150) and rationale behind the work/evaluation model; current consolidated rules live in [0001-target-model.md](decisions/0001-target-model.md).
- [通用 Agent 执行与评测目标模型（R3）](decisions/0001-target-model.md): accepted consolidated target model (D129–D149 + 0003–0007) with aggregates, invariants, `SandboxRuntimeV2`/intervention, non-Git artifacts, built-in Pi Judge, application modules and flows; core implemented (`grounds ui`, gate Pi Judge and Linux KVM verification pending).
- [通用 Agent 执行与评测实现方案](decisions/0002-implementation-plan.md): accepted second edition for the v0.3.0 code-task backbone (P0–P5).
- [重启校准：愿景第二版与核心设计约束](decisions/0003-vision-v2-restart.md): accepted vision revision (2026-12-04) establishing containerized daily development with end-to-end human participation + controllable intervention, universal Agent evaluation with optional built-in Agent Judge, local Web UI over CLI core, and decoupled SQLite-first storage.
- [本地容器与沙箱运行时选型](decisions/0004-sandbox-runtime-selection.md): accepted dual-driver strategy (2026-12-06) selecting Microsandbox (`v0.8.x`) as the primary local microVM runtime with Docker as stable fallback behind a unified `SandboxRuntimeV2` port (macOS verified; Linux KVM pending).
- [SandboxRuntime v2 与容器自主/兜底介入架构](decisions/0005-sandbox-runtime-v2-architecture.md): accepted module design (2026-12-06) defining `grounds.oci/v1` environments, the deep `SandboxRuntimeV2` port, two-tier human intervention with ledger audit trails, `auto` runtime routing, and `M1-a`–`M1-d` slices (implemented & verified on macOS).
- [通用评测与内置 Pi Agent Judge 闭环](decisions/0006-universal-eval-and-pi-judge.md): accepted module design (2026-12-06) defining direct JSON/YAML suite import alongside historical derivation, `final-message` non-Git delivery capture, the `pi` provider and two-tier built-in Pi Agent Judge, honest duration/token metrics, and `experiment compare`; M2-a–M2-d implemented.
- [Schema 3、Host 一等运行时、评测 Trace 开关与主干切流](decisions/0007-runtime-cutover-schema3-and-eval-refinements.md): accepted refinements (2026-12-07) upgrading `work_artifacts` and `work_experiment_plans` to Schema 3 tables, adding first-class opt-in `host` runtime, grader `includeTrace` switch, three-tier bundled Pi Judge mounting, `SandboxRuntimeV2` main-loop cutover, and ergonomic CLI workflows.
- [Grounds workflow skill](../plugins/grounds/skills/grounds/SKILL.md): agent workflow entry point.
- [Agent documentation research](research/agent-documentation.md): historical evidence and proposals; follow the maintenance rules above for adopted policy.
- [开源 Agent Artifact 源码调研](research/agent-artifact-design.md): pinned-source comparison of ADK, LangChain and smolagents; findings and proposals, not implemented policy.
- [多 Agent 内核接入源码调研](research/multi-agent-kernel-adapters.md): Harbor、Vibe Kanban、ACP 与 Pi 的固定源码证据、接入难点和 Grounds 适配建议；尚未进行运行验收。
- [本地 Agent 容器与沙箱技术选型调研](research/agent-container-runtime-selection.md): 2026 年主流开源与本地 Agent 容器/microVM 方案对比，以及 macOS Apple Silicon 上 BoxLite `0.16.1` vs. Microsandbox `0.8.4` 实测数据与双驱动选型建议；研究报告，非已采用决策。

## Repository layout

| Path | Purpose |
| --- | --- |
| `typescript/src/` | CLI, SQL ledger, candidate and delivery operations |
| `typescript/test/` | CLI regression tests |
| `plugins/grounds/` | Agent skills, references, and plugin tests |
| `.github/workflows/` | GitHub build, test, and release automation |

## Trust boundaries

The SQL ledger and local workspace are distinct. A Git push does not migrate a ledger or change its canonical repository binding. Candidate archival requires verifiable remote protections; missing permissions or unavailable hosting features must stop the operation rather than count as success. GitHub is the repository host for this project. Existing GitLab support is an optional integration for users working with their own GitLab repositories.

Do not commit database passwords, tokens, local configuration, captured user content, or generated workspace state. Internal development history and acceptance reports are deliberately excluded from these public-facing guides.
