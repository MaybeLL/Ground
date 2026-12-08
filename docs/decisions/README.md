# Design Decisions (Constraints)

Short, binding design constraints (**one constraint per file, ≤ 1000 chars**). Detailed module designs, TypeScript interfaces, and implementation slices live in [docs/td/](../td/README.md); the consolidated current domain model lives in [docs/concepts/target-model.md](../concepts/target-model.md).

**How agents use this directory:** before designing or implementing a feature, scan this table and read every applicable constraint. In your proposal or response, explicitly state which constraints you **follow**, whether any constraint would be **broken** (requires explicit owner approval), and whether any **new constraint** should be added.

| ID | Constraint | Scope | Status |
| --- | --- | --- | --- |
| [0001](0001-hexagonal-core-and-decoupled-storage.md) | 六边形无 I/O 领域层；存储解耦且 SQLite 优先；`work_intents` 纯化；`BlobStore` 四分法 | 分层与存储 | Active (implemented) |
| [0002](0002-delivery-refinement-and-work-head.md) | 先归档再判成功；`TaskRun` 五态 + `refinement` 链；`Work` 工作头显式移动 | 交付与工作流 | Active (implemented) |
| [0003](0003-non-git-artifacts-and-git-tag-archival.md) | 非代码任务零 Git 交付；代码交付远端标签推送读回与可发现篡改 | 交付与归档 | Active (implemented) |
| [0004](0004-independent-grading-and-honest-outcomes.md) | 独立上下文验收/评分；故障/未知/不通过严分；`includeTrace` 默认 `"none"` | 验收与评分 | Active (implemented) |
| [0005](0005-sandbox-runtime-v2-and-no-silent-downgrade.md) | Microsandbox 首选 / Docker 兜底 / 显式 `host`；`auto` 不静默降级；密钥永不落库 | 沙箱与环境 | Active (macOS implemented; Linux KVM pending) |
| [0006](0006-controllable-intervention-and-eval-isolation.md) | 容器托管与外部会话并列；两级介入必留痕；评测与评价者严禁写入介入 | 执行与介入 | Active (core implemented; PTY shell pending) |
| [0007](0007-builtin-pi-judge-boundary.md) | 内置轻量 Pi Agent 仅限独立验收与评分，严禁演变成通用 Coding Agent | 内置 Judge 边界 | Active (`measure` implemented; `gate` pending) |
| [0008](0008-dual-source-suites-and-honest-comparison.md) | 双源评测集；冻结环境解析表与成员；跨批次对照诚实披露覆盖分母与隔离差异 | 评测集与对照 | Active (implemented) |
| [0009](0009-crash-reconciliation-and-idempotent-admission.md) | 幂等受理；取消确认停止；崩溃只核对不自动重跑模型；外部会话不移交 Sandbox | 调度与恢复 | Active (implemented) |
| [0010](0010-no-legacy-migration-and-standalone-env-grant.md) | 不留旧表迁移代码；独立 `env` 凭据/共享服务必须核验本机显式仓库授权 | 退役与独立 `env` | Active (`env` pending independent review) |
| [0011](0011-local-web-ui-boundary.md) | `grounds ui` 仅监听本机回环 + 随机 Token 防 CSRF；Web 保持薄壳不写领域状态机 | 本地 Web 工作台 | Active (in progress: M3) |
