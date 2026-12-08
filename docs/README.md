# Documentation

Grounds keeps a versioned ledger of requirements, issues, development runs, candidates, independent verification, and delivery records. Claims and test evidence are stored explicitly; an unverified claim is not a successful verification.

- [Vision and core principles](vision.md): highest-level product positioning, core values, derived design constraints, and v2 gaps (second edition, 2026-12-04); every design builds on it.
- [通用 Agent 执行与评测目标模型（R3）](concepts/target-model.md): current consolidated target model (D129–D149 + 0003–0007) with aggregates, invariants, `SandboxRuntimeV2`/intervention, non-Git artifacts, built-in Pi Judge, application modules and flows; core implemented (`grounds ui`, gate Pi Judge and Linux KVM verification pending).
- [Architecture](architecture.md): current structure of the work model and its SQL storage, with how to verify a storage change.
- [Getting started](getting-started.md): requirements, source build, and configuration.
- [Release process](releases.md): GitHub automation and distribution gates.
- [Vendored renderer security review](vendor-security.md): known advisories and integration boundaries.
- [Contribution guide](../CONTRIBUTING.md): local checks and pull requests.
- [Software design principles](software-design.md): design and review rules inspired by Ousterhout's published material.
- [Documentation maintenance](documentation.md): responsibilities, reading routes, update triggers, and validation.
- [Design constraints (decisions)](decisions/README.md): short, single-constraint design rules (≤ 1000 chars each, `0001`–`0010`) that agents scan and align on before designing or implementing changes.
- [Technical designs (TD)](td/README.md): detailed module designs, port contracts, storage schemas, and sliced implementation plans (`v0.3` code-task plan, `SandboxRuntime v2`, universal evaluation & Pi Judge, runtime cutover & Schema 3).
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
