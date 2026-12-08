# 模块三技术方案：本地 Web 工作台（`grounds ui`）

- 状态：全部切片已实现并验证通过（2026-12-08，`M3-a`–`M3-d`）
- 关联约束：[0001 六边形核心](../decisions/0001-hexagonal-core-and-decoupled-storage.md)、[0004 独立验收与诚实语义](../decisions/0004-independent-grading-and-honest-outcomes.md)、[0005 沙箱运行时与防静默降级](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md)、[0006 可控介入与评测隔离](../decisions/0006-controllable-intervention-and-eval-isolation.md)、[0008 双源评测与诚实对照](../decisions/0008-dual-source-suites-and-honest-comparison.md)、[0009 幂等与恢复](../decisions/0009-crash-reconciliation-and-idempotent-admission.md)、[0011 本地 Web 工作台安全边界](../decisions/0011-local-web-ui-boundary.md)

## 1. 目标与边界

为 Grounds 提供面向人的本地 Web 主工作台（`grounds ui [--port N] [--no-open] [--config FILE]`），复用与 CLI 完全一致的 `composeWork(store)` 核心引擎、SQL 账本与 `SandboxRuntimeV2` 驱动，承载两大主线体验：

1. **评测与对照实验室**：浏览与拖拽导入 YAML/JSON 评测集、启动/取消/补评实验批次、可视化呈现 `ExperimentComparison`（可比性红/黄告警、质量分类占比堆叠柱图、耗时 P50/P95 与带覆盖分母的 Token 对照、Per-Case Diff 逐题钻取与 Pi Judge 依据对照）。
2. **容器化并发开发工作区**：多容器/宿主机运行实时状态看板、一键 Quick Run、任务契约与 Work Refinement 链、冻结交付审查（Coding Git commit/diff + Working Markdown/制品预览）、独立验收 Gate 逐条裁决、只读实时日志 SSE 与两级兜底介入（`xterm.js` 真实容器交互终端 + `Stop & Steer` + 介入审计时间线）。

**明确非目标**：不引入独立远程服务或 Express/Fastify 重框架；不在浏览器暴露宿主机密钥；不在 Web 层重复实现领域状态机；不引入重型 Monaco 编辑器（Coding Diff 采用轻量结构化 `git show`/`git diff` 视图）。

## 2. 总体分层与目录结构

严格遵守 `test/work-architecture.test.ts` 依赖方向：

```text
typescript/src/work/
  ports/repositories.ts            # 补齐只读列表方法：WorkRepository.list(), TaskRunRepository.listRecent(), ExperimentRepository.list()
  adapters/sql/repositories.ts     # SQLite / MySQL / PostgreSQL 共用只读列表 SQL 实现
  application/workbench-queries.ts # 聚合看板与详情读模型（WorkApplication.workbench），屏蔽 N+1 与多表拼接
  entry/ui/
    server.ts                      # Node 原生 http.createServer + 本地安全校验 + 路由分发 + 静态资源托管
    security.ts                    # 127.0.0.1 守卫、随机 Session Token、HttpOnly Cookie、Origin/Host 防 CSRF
    api-routes.ts                  # REST JSON 读写路由（映射 WorkApplication / QuickRunWorkflow / Git diff）
    sse-logs.ts                    # 只读日志流 SSE（遵循 ContainerIntervention 只读边界，绝不翻转 autonomy）
    pty-ws.ts                      # M3-c: 轻量 WebSocket PTY 桥接（调用 ContainerIntervention.openShell）
    git-diff.ts                    # M3-c: 只读 Git commit 文件变更与统一 diff 抽取（git show / git diff）

ui/                                # 独立前端工作区（React + Vite + Tailwind + xterm.js）
  package.json
  vite.config.ts                   # 构建静态产物至 ../typescript/dist/ui/
  src/
    api/client.ts                  # 类型安全 fetch / SSE / WS 客户端（自动附带同源 Cookie 与 idempotency key）
    pages/
      OverviewPage.tsx             # 并发看板 + 待裁决交付 + Quick Run 抽屉
      EvaluationsPage.tsx          # 评测集导入 / 实验批次管理
      ComparePage.tsx              # ExperimentComparison 多批次对照图表 + Per-Case Diff 钻取
      WorkDetailPage.tsx           # 契约 / Refinement 链 / Coding Diff & Working 产物 / Gate 裁决 / 日志与终端
      AssetsPage.tsx               # Environments / Agents / Graders / 运行时探针 / db status
```

## 3. 安全模型（遵循约束 `0011`）

1. **绑定地址**：默认固定监听 `127.0.0.1`（`--port` 默认 `4317`，若被占用或指定 `0` 则回退随机可用端口），绝不监听 `0.0.0.0`。
2. **启动鉴权**：进程启动时生成 32 字节随机 hex `sessionToken`，终端打印带一次性兑换参数的地址 `http://127.0.0.1:<port>/?token=<token>`（未传 `--no-open` 时自动打开系统浏览器）。
3. **Cookie 兑换与防泄漏**：
   - `GET /?token=<token>` 校验匹配后下发 `Set-Cookie: grounds_ui_session=<token>; HttpOnly; SameSite=Strict; Path=/`，并 `302` 重定向至 `/` 抹掉浏览器地址栏与历史记录中的明文 Token。
   - 所有 `/api/*` 与 `/ws/*` 请求必须同时满足：
     - `Host` 为 `127.0.0.1:<port>` 或 `localhost:<port>`（防 DNS Rebinding）；
     - 若存在 `Origin` 请求头，必须精确匹配 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（防跨站请求）；
     - 携带有效 Cookie `grounds_ui_session` 或请求头 `Authorization: Bearer <token>`（供自动化集成测试直接调用）。
4. **敏感信息边界**：API 绝不读取或回传环境变量里的真实密钥值；OCI `secretSlots` 仅展示槽位名称、`envVar` 名与 `allowedHosts` 元数据。

## 4. 应用层读模型与 HTTP/SSE/WS 接口契约

### 4.1 仓储补齐与 `WorkbenchQueries`（`application/workbench-queries.ts`）

在 `WorkRepositories` 增加 3 个通用只读列表查询（无方言分支，三引擎共用）：
- `works.list(limit?: number): Promise<Work[]>`
- `taskRuns.listRecent(limit?: number): Promise<TaskRun[]>`
- `experiments.list(limit?: number): Promise<ExperimentRun[]>`

`WorkbenchQueries`（挂在 `WorkApplication.workbench`）提供深接口读模型，隐藏多聚合拼接：
- `overview()`：返回活跃运行列表（附带 `Sandbox.runtime` 的 `backend` / `isolation`、`autonomy`、`inExperiment`、`taskSummary`）、待裁决交付列表（`delivered` 且尚未接受的 `Work` head）、以及近期实验批次概览。
- `listWorks()`：按任务汇总所有 `Work` 及其 head 状态、验收结论、轮次数。
- `inspectRunDetail(runId)`：返回 `TaskRun`、固定 `TaskRevision` 内容、最新 `AgentExecution`（含 `metrics`、`interventions`、`autonomy`）、`Sandbox` 运行时与隔离标注、`SavedArtifact` 列表、独立验收 `GradingRecord[]` 列表以及 `inExperiment` 标记。
- `listAssets()`：一次性返回 `environments`、`agents`、`graders`、`suites`（含最新修订摘要）。
- `listBatches()`：返回所有 `ExperimentRun` 批次（关联 `ExperimentPlan` 名称、suite/agent 版本、成员进度计数）。

### 4.2 REST API 清单（`typescript/src/work/entry/ui/api-routes.ts`）

所有响应采用统一 JSON 格式：`{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`；所有写接口若未传 `requestId` 由服务端生成 UUIDv7，客户端传 `requestId` 时完整透传幂等语义。

| 方法与路径 | 用途 | 底层调用 |
| --- | --- | --- |
| `GET /api/health` | 服务健康、账本 ID、Schema 版本、本机运行时探针摘要 | `store.inspect()` + `RuntimeRouter` |
| `GET /api/overview` | 并发运行看板 + 待裁决清单 + 近期实验批次 | `app.workbench.overview()` |
| `GET /api/assets` | Environments / Agents / Graders / Suites 资产汇总 | `app.workbench.listAssets()` |
| `POST /api/runtime/select` | 环境修订干跑路由探测（Microsandbox/Docker/Host） | `app.environments.selectRuntime()` |
| `GET /api/tasks` / `POST /api/tasks` | 列出与创建任务契约 | `app.tasks.listTasks()` / `createTask()` |
| `GET /api/works` / `GET /api/works/:workId` | 列出与查看 Work 及其 Refinement 链 | `app.workbench.listWorks()` / `app.exec.getWork()` |
| `POST /api/works/:workId/select-head` | 移动工作头至指定 run | `app.exec.selectHead()` |
| `POST /api/works/:workId/close` | 关闭 Work | `app.exec.closeWork()` |
| `POST /api/quick-run` | 一键发起容器或 Host 托管运行 | `quickRun.run()` |
| `GET /api/runs/:runId` | 运行全量详情（契约/制品/指标/隔离/介入/验收） | `app.workbench.inspectRunDetail()` |
| `GET /api/runs/:runId/artifacts/:artifactId/file?path=...` | 读取归档文件内容（文本/Markdown 预览） | `app.artifacts` + `readBlobBytes` |
| `GET /api/runs/:runId/diff` | `M3-c`: 读取冻结 Coding 交付的 Git 文件变更与 Diff | `git-diff.ts` |
| `POST /api/runs/:runId/cancel` | 取消运行 | `app.exec.cancel()` |
| `GET /api/runs/:runId/interventions` | 查询介入记录与 `autonomy` | `app.intervention.inspect()` |
| `POST /api/runs/:runId/interventions` | 记录介入开始 / 结束 | `app.intervention.begin()` / `end()` |
| `POST /api/runs/:runId/steer` | 二级纠偏（中止运行作业并记纠偏指令；评测返回 403） | `app.intervention.steer()` |
| `GET /api/runs/:runId/logs/stream` | 只读实时日志 SSE（不改变 `autonomy`） | `SandboxRuntimeV2.streamLogs` |
| `WS /ws/runs/:runId/shell` | `M3-c`: 交互式容器终端 PTY（`xterm.js` 双向流 + resize；评测硬拒绝 403） | `ContainerIntervention.openShell()` |
| `GET /api/suites` / `GET /api/suites/:id/revisions/:seq` | 列出与查看评测集快照 | `app.suites.list()` / `show()` |
| `POST /api/suites/import` | 导入 YAML/JSON 文本评测集 | `EvaluationSuites.importSuite()` |
| `GET /api/experiments` / `GET /api/batches` | 列出实验方案与实验批次 | `app.experiments.list()` / `app.workbench.listBatches()` |
| `POST /api/experiments` / `POST /api/experiments/:id/launch` | 定义与启动实验批次 | `app.experiments.define()` / `launch()` |
| `GET /api/batches/:batchId` | 单批次聚合结果与成员明细 | `app.experimentResults.inspect()` |
| `POST /api/batches/:batchId/cancel` / `resume` | 取消或继续批次 | `app.members.cancel()` / `resume()` |
| `POST /api/batches/:batchId/regrade` | 单题补评 | `app.members.measure()` |
| `GET /api/compare?batches=b1,b2,...` | 跨批次可比性、质量/耗时/Token 与逐题 Diff | `app.experimentComparison.compare()` |

## 5. 分切片实施与验证计划

| 切片 | 内容 | 必过验证门禁 |
| --- | --- | --- |
| **M3-a：后端 API、安全基座与 CLI 入口（已实现，验证通过）** | 补齐 3 个只读列表仓储查询与 `WorkbenchQueries`；实现 `entry/ui/`（`security.ts`、`api-routes.ts`、`server.ts`）与 `grounds ui` CLI 子命令；支持无前端构建产物时的友好提示页 | 单元测试与真实 HTTP 集成测试（[work-ui-server-m3a.test.ts](../../typescript/test/work-ui-server-m3a.test.ts) 4/4 通过）：127.0.0.1 绑定、Token Cookie 兑换、缺失 Token/非法 Host & Origin 拒绝 401/403、`/api/overview`、YAML `/api/suites/import`、`/api/compare`、评测批次介入硬拒 403、只读 SSE 日志不翻转 `autonomy`、`work-architecture.test.ts` 与 `sql-dialect.test.ts` 全绿 |
| **M3-b：评测与多批次对照实验室（已实现，验证通过）** | 搭建 `ui/`（React 19 + Vite 6 + Tailwind v4，构建产物输出至 `typescript/dist/ui/`）；交付顶层导航与本地状态栏、**评测实验室**（评测集浏览、拖拽/粘贴 YAML/JSON 导入、实验计划定义与批次启动、批次进度与单题 Regrade）、以及核心 **Compare 对照实验室**（可比性绿/黄/红条、质量分类占比 SVG 堆叠柱图、耗时 Mean/P50/P95 与带诚实覆盖分母的 Worker/Judge Token 对比图、Per-Case Diff 逐题钻取与冻结答案 + Pi Judge rationale/evidence 面板） | Vite 生产构建零报错（`ui/` `tsc --noEmit && vite build`）；端到端集成测试（[work-ui-m3b.test.ts](../../typescript/test/work-ui-m3b.test.ts) 2/2 通过）：验证 `dist/ui/` 静态资源 MIME/缓存/SPA 回退/缺失资源 404，以及真实两批次（`microvm` vs `host` 隔离告警、`1/2 runs reported usage` 诚实覆盖分母、`categoryRates`、Per-Case `improved` 与冻结答案文件预览） |
| **M3-c：开发并发看板、交付审查、只读日志流与 `xterm.js` 容器终端（已实现，验证通过）** | 后端补齐 [git-diff.ts](../../typescript/src/work/entry/ui/git-diff.ts)（`GET /api/runs/:runId/diff`）与轻量 `ws` PTY 桥接 [pty-ws.ts](../../typescript/src/work/entry/ui/pty-ws.ts)（`WS /ws/runs/:runId/shell` 绑定 `ContainerIntervention.openShell`，`detach()` 自动关闭介入记录而不杀容器）；前端交付 **Overview 并发看板**、**Work Detail 页面**（契约、Refinement 链、Coding Diff 折叠视图、Working 制品预览、Gate 逐条裁决、只读 SSE 日志面板、按需拆包的 `xterm.js` 真实交互终端弹窗、`Stop & Steer` 与介入审计时间线） | Vite 零告警拆包构建通过；集成测试（[work-ui-m3c.test.ts](../../typescript/test/work-ui-m3c.test.ts) 2/2 通过）：WebSocket PTY 往返读写 + resize + detach 留痕不杀容器回归；未鉴权 401 / 跨站 Origin 403 / 评测批次 WS 升级前硬拒 403 且 `autonomy` 保持 `autonomous`；真实 Git 仓库编码交付 Diff 解析验证 |
| **M3-d：Quick Run、资产管理与打包验收（已实现，验证通过）** | 前端交付 **Quick Run 抽屉**（支持选 OCI 镜像或显式 `--host`、Provider/Model、Working/Coding 模式）、**Assets & Runtime 页面**（发布 OCI/Host 环境、Agent、Pi Judge Grader，提供交互式 `POST /api/runtime/select` 干跑路由探针与账本 `db status` 完整性诊断）；更新 [typescript/package.json](../../typescript/package.json)（新增 `build:ui` 与 [build-ui.mjs](../../typescript/scripts/build-ui.mjs)）及 [package-test.mjs](../../typescript/scripts/package-test.mjs) 校验 `dist/ui/` 完整随 npm 包分发 | `npm run build`（含 `build:native` + `tsc` + `bundle-skills` + `build:ui`）与 `node scripts/package-test.mjs` 全通过；打包产物校验 `dist/ui/index.html` + `assets/*.js` + `assets/*.css` 且新装 CLI 执行 `grounds ui --help` 通过；同步更新 [architecture.md](../architecture.md) |
