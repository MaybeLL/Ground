# 通用 Agent 执行与评测：目标模型

- 版本：R3，日期 2026-12-07。
- 状态：**已确认，主体已实现**。
  - R1/R2 演进脉络（2026-11-02）：基于 D129–D149 形成代码任务目标模型，已在 v0.3.0 交付主体骨架（见 [v0.3 实现方案](../td/v0.3-code-task-implementation-plan.md)）。
  - R3 增量修订（2026-12-04–2026-12-18）：整合愿景第二版与 [SandboxRuntime v2 方案](../td/sandbox-runtime-v2.md)、[通用评测与 Pi Judge 方案](../td/universal-eval-and-pi-judge.md)、[主干切流与 Schema 3 方案](../td/runtime-cutover-and-schema3.md)及[日常 Gate Pi Judge 方案](../td/daily-gate-pi-judge.md)，大部分核心能力已落地并通过验证；待实现与待复测项见第 9、11 节。
- 前提：本文以 [项目愿景与核心原则](../vision.md)（第二版，2026-12-07）为前提；单点硬约束见 [设计约束索引](../decisions/README.md)，当前代码结构与存储细节见 [架构文档](../architecture.md)。
- 用途：一份可单独阅读的当前统一领域与应用模型；具体单点约束以 [docs/decisions/](../decisions/README.md) 为准，详细接口与实施切片见 [docs/td/](../td/README.md)。

## 1. 一页结论

保持不变的核心方向：通用任务执行在下，评测叠在上；Candidate、Artifact、Trajectory 并列；评分不依赖实验；失败、未知、中断与成功严格区分；交付与轨迹先归档、再判成功；宿主崩溃后先核对、再由调用方显式恢复。

| # | 设计要点 | 决策依据 |
| --- | --- | --- |
| 1 | **TaskRun 只回答“这一轮交付了没有”**：五个状态，没有完成策略，没有“等待继续”。验收不通过时，发起一次 refine 上一轮的新 TaskRun，托管容器模式可接手上一轮保留的 Sandbox | D140 |
| 2 | **交付与验收是两件独立的事**：TaskRun 的“已交付”与验收结论分开记录。验收结论针对单个 TaskRun，由完整 gate 记录查询得出；一项开发工作的**工作结论**由当前工作头的状态推导，仅当工作头已交付时取其验收结论 | D130、D140–D142 |
| 2a | **当前工作头**：开发工作由一个 Work 记录，它指向当前选中的 TaskRun；“继续”会 refine 工作头并原子地移动它，也可以把工作头显式切到树上的任意节点 | D142 |
| 3 | **验收与评分统一为 GradingRecord**（用途分 `gate` / `measure`）。支持规则、测试命令、外部评价者与内置轻量 **Pi Agent Judge**；评分器默认不看 worker 轨迹，通过 `includeTrace` 显式开关按需绑定 | D130、D138、D139、0006、0007 |
| 4 | **执行按实际生命周期建模，容器托管与外部会话协作并列**：Agent 托管执行是独立聚合 `AgentExecution`（含兜底介入留痕与派生 `autonomy`、耗时/Token 指标），外部会话协作登记在 TaskRun / GradingRecord 内部，测试评分器的命令运行是 GradingRecord 内部实体；三者按各自核实边界实现 Sandbox 占用者契约 | D131、D143、0005、0006 |
| 5 | **资源统一为 Sandbox，经 `SandboxRuntimeV2` + `RuntimeRouter` 驱动**：聚合内管理 Workspace、运行资源（`backend` / `isolation` / `runtimeId`）、挂载、占用租约与暂停。支持 Microsandbox（首选 microVM）、Docker（兜底）与显式 `host` 三档运行时，`auto` 策略绝不静默降级为 `host` | D132、D140、0004、0005、0007 |
| 6 | **环境三格式与非 Git 一等交付**：EnvironmentRevision 支持 `grounds.oci/v1`（含 `network` 与不落库的 `secretSlots`）、`grounds.host/v1` 与兼容保留的 `grounds.devcontainer/v1`。`working` 任务支持 `final-message` / `files` 零 Git 交付，产物落盘为独立的 `SavedArtifact` | D133、0005–0007 |
| 7 | **版本化定义共用一套机制，评测集支持双源与对照**：`Task` / `Agent` / `Grader` / `Environment` / `Suite` 共用修订机制；`grounds.evaluation-suite/v2` 同时支持 `direct` 直接导入（零 Git）与 `historical` 历史沉淀；`ExperimentComparison` 提供带隔离披露与成本统计的跨批次对照 | D134、D135、0006、0007 |
| 8 | **受理与驱动共用基础设施，CLI 为底座、本地 Web UI 规划同源接入**：请求账本、意图记录、完成事件投递、核对循环、宿主监管与同步驱动；存储端口严格解耦，默认本地 SQLite 体验优先 | D136、D138、D148、0003、0007 |

第 10 节列出受影响的旧决策与演进对照。

## 2. 分层总览

```mermaid
flowchart TB
  IN["入口适配器<br/>CLI（已实现）· 本地 Web UI / grounds ui（规划中）"] --> APP["应用层：业务编排<br/>TaskExecution · Grading · ExperimentExecution<br/>AgentExecutionService · SandboxProvisioning<br/>RuntimeRouter · ContainerIntervention · PiJudgeService · ExperimentComparison"]
  APP --> DOM["领域层：纯状态机与不变量（无 I/O）<br/>Work · TaskRun · AgentExecution · Sandbox · Workspace<br/>Candidate · SavedArtifact · GradingRecord · ExperimentPlan · ExperimentRun · 版本化定义"]
  APP --> PORT["出站端口（内侧定义）<br/>SandboxRuntimeV2 · AgentProvider · PiJudgePort<br/>BlobStore · 交付与 Git 端口 · 业务仓储（SQL 端口）"]
  ADP["外侧适配器<br/>Microsandbox · Docker v2 · Host · Legacy Devcontainer<br/>Claude Code / Codex / Pi CLI · Git 标签归档 · SQLite（优先）/ PostgreSQL / MySQL"] -.->|实现| PORT
  DRV["入站驱动：受理与驱动<br/>请求账本 · 意图 · 完成事件投递 · 核对循环<br/>同步驱动（外部会话 / 规则 / Work）· 后台宿主（托管任务 / 实验 / 评测）"] -.->|调用用例与事件处理入口| APP
  classDef a fill:#eef2ff,stroke:#5b6abf,color:#1e2a6b;
  classDef d fill:#ecf7ee,stroke:#4c8a5a,color:#173d22;
  classDef o fill:#fff4e0,stroke:#c08a2d,color:#5a3b06;
  class IN,ADP o;
  class APP,DRV,PORT a;
  class DOM d;
```

- **入口适配器**只负责把请求转换为应用调用，不编排业务步骤。CLI 是当前完整的机器可读底座；规划中的本地 Web 页面（`grounds ui`）复用同一核心引擎与本地账本，不要求额外部署远程服务端。
- **应用层**负责业务编排：调用领域对象完成状态转换，通过端口执行外部动作，并按回执推进。
- **领域层**由纯聚合、派生查询与不变量校验器组成，自身不做任何 I/O。
- **受理与驱动**是应用层共用的基础设施，不承载业务规则（第 7.3 节）。

## 3. 领域模型

### 3.1 任务运行与资源

```mermaid
flowchart TB
  T["Task"] -->|具有修订| TR["TaskRevision<br/>kind（coding / working）· schema · 契约与输出槽位"]
  TR -->|可选引用| ED["EnvironmentDefinition"]
  ED -->|具有修订| ENR["EnvironmentRevision<br/>grounds.oci/v1 · grounds.host/v1 · grounds.devcontainer/v1"]
  W["Work<br/>当前工作头 · 工作头历史 · 进行中 / 结束中 / 已结束"] -->|工作头| RN
  RN["TaskRun<br/>5 态 · Manifest · 取消意图 · 失败类别"] -->|固定| TR
  RN -.->|所属，评测样本为空| W
  RN -.->|refines| RN0["更早的 TaskRun"]
  RN -->|已解析环境 latest / specified / inherited| ENR
  RN -->|托管 worker（至多一个）| OP["AgentExecution<br/>阶段 · 回执 · Trajectory · interventions / autonomy · ExecutionMetrics"]
  RN -.->|或外部会话协作登记| EXT["外部执行登记<br/>会话身份 · 自报 Agent · 停止声明"]
  OP -->|固定| AR["AgentRevision<br/>claude-code / codex / pi"]
  RN -->|拥有，托管容器可移交| SBX["Sandbox<br/>backend / isolation / runtimeId · 占用租约 · 挂载 · 暂停 · 保留意图"]
  OP -->|占用者契约：租约 + fencing token| SBX
  SBX -->|使用| WS["Workspace<br/>Git worktree 或非 Git 工作目录"]
  SBX -->|运行资源依据| ENR
  RN -->|Manifest 引用（coding）| C["Candidate<br/>Git 提交 + 归档回执"]
  RN -->|Manifest 引用（working / 附件）| A["SavedArtifact<br/>final-message / files 内容寻址制品"]
  C -.->|来源| OP
  A -.->|来源| OP
  classDef def fill:#eef2ff,stroke:#5b6abf,color:#1e2a6b;
  classDef fact fill:#ecf7ee,stroke:#4c8a5a,color:#173d22;
  classDef res fill:#fff4e0,stroke:#c08a2d,color:#5a3b06;
  class T,TR,ED,ENR,AR def;
  class W,RN,RN0,OP,EXT,C,A fact;
  class SBX,WS res;
```

### 3.2 评价与评测

```mermaid
flowchart TB
  SU["Suite"] -->|修订即快照| SS["SuiteSnapshot（v2）<br/>支持 direct 直接导入与 historical 历史沉淀"]
  SS -->|包含| CASE["EvaluationCase<br/>TaskRevision · CaseOrigin · 评分绑定（含 includeTrace）"]
  EXP["ExperimentPlan（Schema 3 独立记录）<br/>固定方案 + 环境解析表"] -->|固定| SS
  EXP -->|被测配置| AR["AgentRevision"]
  CASE -->|引用| GV["GraderRevision<br/>规则 / 测试 / 外部评价者 / 内置 Pi Judge · 标尺 · 固定环境"]
  XR["ExperimentRun<br/>不可变成员：评测项键 × 重复序号"] -->|依据| EXP
  XR -->|每个成员一个| RN["TaskRun（禁止写入介入）"]
  GRD["GradingRecord<br/>gate / measure · 绑定 · Grade · JudgeMetadata · ExecutionMetrics"] -->|固定| GV
  GRD -->|measure 来源：成员键 + 评分要求键| XR
  GRD -->|目标| T["Candidate / SavedArtifact / Trajectory（按 includeTrace）"]
  GRD -->|gate：针对已交付的 TaskRun| RN
  GRD -->|托管 / 内置 Pi 评价者| EOP["评价者 AgentExecution（禁止写入介入）"]
  GRD -->|或外部评价者| EEXT["外部评价者登记（独立会话）"]
  GRD -->|或测试型命令步骤| CS["命令步骤<br/>命令规格 · 退出结果 · 停止观测"]
  GRD -->|需要时拥有| ESB["评价者 Sandbox（RO 挂载或纯文本无工具）"]
  EOP -->|占用者契约：租约| ESB
  CS -->|占用者契约：租约| ESB
  Q1[("验收结论：最近一条完整 gate<br/>工作结论 = 工作头推导结果")] -.->|查询| GRD
  Q2[("批次结果与跨批次对照 ExperimentComparison<br/>质量 · 耗时 / Token · 隔离与重复次数披露")] -.->|查询| GRD
  classDef def fill:#eef2ff,stroke:#5b6abf,color:#1e2a6b;
  classDef fact fill:#ecf7ee,stroke:#4c8a5a,color:#173d22;
  classDef res fill:#fff4e0,stroke:#c08a2d,color:#5a3b06;
  classDef eva fill:#fdecef,stroke:#b5546a,color:#5a1424;
  classDef q fill:#f2f2f2,stroke:#888,color:#333;
  class SU,EXP,SS,CASE,AR,GV def;
  class XR,RN,T,EOP,EEXT fact;
  class CS,GRD eva;
  class ESB res;
  class Q1,Q2 q;
```

图中颜色：蓝色为版本化定义与冻结方案，绿色为运行事实，橙色为资源，红色为评价记录，灰色为查询结果。

### 3.3 术语

| 术语 | 含义 |
| --- | --- |
| 版本化定义 | 稳定的定义身份，加不可变的修订：`Task / TaskRevision`、`Agent / AgentRevision`、`Grader / GraderRevision`、`Environment / EnvironmentRevision`、`Suite / SuiteSnapshot`。`SuiteSnapshot` 即 `Suite` 的修订 |
| 任务类型 | `TaskRevision` 上的 `kind`（`coding`、`working`）加 schema 版本。`coding` 以 Git 提交为一等交付（可附带制品槽位）；`working` 覆盖问答、知识检索、文档、Skill 等非 Git 任务，输出槽位支持 `capture: "final-message"` 或 `"files"` |
| refinement 链 | 一个 TaskRun 可以 refine 一个更早的 TaskRun（同一 Task，引用其交付）。由此形成一棵尝试树，用来表达“验收不通过后继续修改” |
| Manifest（交付清单） | 一轮尝试正式交付的 `Candidate` / `SavedArtifact` 引用清单。来源（origin）有四种：`tool`（托管 Agent 用交付工具声明）、`contract`（按输出契约从托管执行的归档输出中确定性提取，含 `final-message` 捕获）、`external`（外部会话协作的 Agent 通过 CLI 提交）、`caller`（人直接提供）。状态有 `pending-receipt`、`accepted`、`rejected`、`unavailable` 四种 |
| 执行方式 | 分为**托管执行**与**外部会话协作**两条并列路径。**托管执行**：由 Grounds 启动、监控、归档并核实停止的第三方 Agent CLI（Claude Code、Codex、Pi 等），运行在本地容器（Microsandbox 首选 / Docker 兜底）或显式指定的 `host` 运行时中；日常开发允许兜底介入并留痕，评测与验收严禁写入介入。**外部会话协作**：用户自行拉起 Agent 会话，通过 CLI 或 skill 登记会话身份并提交交付，Grounds 记录身份、提交与证据但不控制其进程。两者在日常开发中并列支持 |
| AgentExecution | 一次托管执行：会话、轨迹、输出与交付声明的归档、Agent 名额、`interventions` 介入留痕（派生 `autonomy`）、`ExecutionMetrics`（耗时与 Token 用量）；能否恢复取决于 Provider 声明的能力。被测 worker 与托管评价者共用这一概念，只是归属与角色不同 |
| 外部执行登记 | TaskRun 或 GradingRecord 内部的实体，表示一次非托管外部会话协作：Grounds 签发的会话身份（登记时创建，提交须出示）、自报的 Agent 身份（标识、名称、可选模型）、登记时间、提交时间、已导入的会话记录引用、停止声明；作为评价者时另有评价协议阶段与只追加的协议命令观测 |
| 兜底介入与自治属性 | 仅允许在日常开发托管 TaskRun 上触发。只读观测日志（`streamLogs` / `readonly attach`）不构成介入；写入式介入记录在 `AgentExecution.interventions`（只追加），分两级：`container-shell`（容器调试壳）、`stop-and-steer`（中止并纠偏续跑）与 `agent-takeover`（中止并人工接管）。`autonomy` 在读时派生：无介入为 `autonomous`，有介入为 `human-assisted` |
| Provider 能力 | 托管执行的 Provider 声明自己支持什么（能否恢复、能否核实停止、事件与用量覆盖范围）。应用层使用前先核对，不支持就明确返回，不悄悄降级（D68、D148） |
| 命令步骤 | 测试评分器在 Sandbox 内的一次命令运行，属于 GradingRecord 内部的实体：命令规格、退出结果、停止观测。不能恢复，也没有独立于这条评分记录的生命 |
| 占用者契约 | Sandbox 对占用者的要求：使用桥接或运行时操作时出示当前归属与 fencing token；报告停止事实；能被核对。`AgentExecution` 与命令步骤报告**核实的**停止；外部执行登记只能报告**声明的**停止（记录为“声明，未核实”），因此外部会话使用过的可写 worktree 不能移交给其他执行（第 4.3、4.7 节） |
| 占用租约 | 占用者使用 Sandbox 时取得的互斥租约，带单调递增的 fencing token；确认停止后才归还。租约记录带类型的占用者引用：一个 `AgentExecution`，或“某条 `GradingRecord` 的某个命令步骤” |
| 已解析环境 | TaskRun 实际使用的 `EnvironmentRevision`，并记录来源：`latest`（受理时取最新发布修订）、`specified`（调用方显式指定或来自实验解析表）或 `inherited`（从移交来的 Sandbox 继承） |
| `Artifact` / `Trace` / `Evidence` / `BlobStore` | 四类边界严格区分：`SavedArtifact` 是不可变的非 Git 交付产物（Schema 3 独立表）；`Trace` 是 Agent 原始与归一化过程轨迹；`Evidence` 是验收/评分结论引用的判分依据；`BlobStore` 是底层通用的内容寻址字节存储端口（承载制品文件、轨迹流与命令日志字节） |
| 验收结论 | 针对**一个**已交付的 TaskRun：在与其 Manifest 和验收契约一致的完整 gate 记录中，按稳定的请求顺序取最近一条，得出 `accepted`、`rejected` 或 `pending`。这是查询结果，不另存状态 |
| Work（工作） | 一项开发工作：同一 Task 下的一棵 refinement 树，加一个**当前工作头**（当前选中的 TaskRun）。评测样本不属于任何 Work |
| 工作结论 | 由 Work 当前工作头推导的查询结果：工作头待开始或进行中 → `in-progress`；失败 → `failed`；已取消 → `cancelled`；已交付 → 其验收结论 `pending` / `accepted` / `rejected`。不另存状态 |

### 3.4 聚合与不变量

核心运行对象均带版本号，状态转换按版本比较后提交（CAS），写前与读后执行不变量校验。跨聚合规则见第 3.5 节。

| 聚合 / 一等记录 | 拥有的状态 | 必须守护的不变量 |
| --- | --- | --- |
| **Work** | `Task`；当前工作头（一个 `TaskRun`）；工作头变更历史（只追加，原因为：发起、继续、手动选择）；状态（进行中 / 结束中 / 已结束）；结束事实（结束时的工作头与当时观察到的工作结论） | 同一 Task 可以有多个 Work，各自的工作头与可变 Sandbox 互不共享。工作头必须是本 Work 下的 TaskRun。移动工作头时按版本比较，并带上期望的旧工作头：两个“继续”同时到达时只有一个成功，另一个返回冲突与当前工作头。进入“结束中”后不再接受新的 TaskRun 或工作头变更。结束协议见第 4.5 节 |
| **TaskRun** | 五个状态；`TaskRevision`；所属 `Work`（可空，创建时固定，评测样本为空）；`refines`（可空，必须指向同一 Task、同一 Work 下已终结的 TaskRun）；已解析环境；至多一个 worker（托管 `AgentExecution` 或外部执行登记）；Manifest；取消意图；阻塞原因；失败类别；任务 Sandbox | **已交付**需同时满足：没有取消意图；Manifest 已被接收（`accepted`），且所列交付与要求的轨迹都有归档回执；名下没有运行中或停止状态未知的 `AgentExecution`；外部执行登记已有停止声明（提交 Manifest 即视为声明）。worker 本身失败不影响已交付的判定。**失败**必须附失败类别。取消意图登记后，不再启动执行，也不再接收 Manifest。终态不可重开，晚到的回执只记为历史。一个 TaskRun 至多一个 worker；托管执行恢复时沿用原身份 |
| **AgentExecution** | 归属（`TaskRun` 或 `GradingRecord`）；角色（`worker` / `evaluator`）；`AgentRevision`；Sandbox；占用租约；阶段；回执（输出、轨迹、交付声明）；停止观测；`interventions`（只追加介入记录，读时派生 `autonomy`）；`ExecutionMetrics`（耗时、Token 与成本）；评价协议阶段与只追加的协议命令观测（评价者用） | 成功需要输出与轨迹的归档回执全部到齐。归档受阻时只补做归档，不重跑模型。只有 Provider 声明支持恢复时才能恢复，并沿用原身份；不支持时，宿主中断后经核对确认已停止，即以“中断”终结，所属 TaskRun 记为 `infrastructure` 失败。同一时刻只有一个运行拥有者。`role === "evaluator"` 或所属 `TaskRun` 属于 `ExperimentRun` 时，严禁任何写入式介入（返回 `forbidden`） |
| **Sandbox** | 归属者；Workspace 及其来源（自建或借用）；运行资源（依据的 `EnvironmentRevision`、`backend`、`isolation`、`hostId`、`runtimeId`、资源身份、阶段、回退说明 `fallbackFrom`）；挂载；当前占用租约；执行容器的暂停事实；保留意图；生命周期操作预留（移交 / 释放 / 暂停 / 恢复，带操作身份）；移交记录 | 同一时刻至多一个占用租约，桥接只接受当前 fencing token。同一时刻至多一个生命周期操作预留：任何会做外部 I/O 的生命周期操作，都必须先以 CAS 登记预留，再执行 I/O，最后核对并完成；崩溃后沿原预留核对，不重新竞争。存在占用、或停止状态未知时，不得卸载、暂停、移交或释放。只回收自建资源。准备失败时保留已就绪的 Workspace。只能移交给 refine 当前归属者的 TaskRun，且需满足：原归属者已终结、没有占用、保留意图为“保留待细化”。每次移交只有一个接收方。真实密钥值永不落盘至 Sandbox 或环境记录 |
| **Workspace** | 独立工作区实例（`coding` 为多仓库只读基线 + 目标仓库可写 worktree；`working` 为非 Git 输出目录与可选只读材料） | 隔离归属，宿主机路径在进入 microVM 挂载前做规范路径解析，防止符号链接穿越；借用目录只交还、不删除 |
| **Candidate / SavedArtifact** | `Candidate`：Git 提交身份、树摘要、归档标签回执、来源执行；`SavedArtifact`（Schema 3 独立表）：身份、槽位与捕获模式（`final-message` / `files`）、文件清单与 SHA-256 摘要（字节存于 `BlobStore`）、来源执行 | 提交后不可变；内容寻址保存重试返回同一个引用（D47）；`SavedArtifact` 不依赖 Git 仓库或远端标签 |
| **GradingRecord** | 用途（`gate` / `measure`）；来源；目标集合；`GraderRevision`；实际材料的确切身份（含启用 `includeTrace` 时的 worker 轨迹摘要）；评价者：托管 `AgentExecution`（含内置 Pi Judge）、外部执行登记，或命令步骤（测试型，内部实体，0..n）；评价者 Sandbox；评分状态（进行中 / 已完成 / 评分器故障 / 已取消）；取消意图；`Grade`；`JudgeMetadata` 与 `ExecutionMetrics`；`gate` 用途另有完整 `GateBinding`（含确定性检查绑定与结果，见第 5.3 节） | 命令步骤状态：启动意图 → 运行中 → 停止请求 → 停止未知 / 已停止有结果 / 已停止结果未知；只有确认已停止才归还占用租约。终态按“先提交者生效”唯一确定（第 4.6 节）：未登记取消意图时，命令确认已停止却没有可信退出结果，整条评分记为评分器故障，不自动重跑；所有命令步骤都已停止并取得结果后，评分才能完成。登记取消意图后，不再启动评价者执行或命令步骤，主状态只能走向已取消，退出结果未知仅作为诊断保留；之后到达的 Grade 只记为历史。Grade 必须符合 `GraderRevision` 声明的形式与标尺。评分器故障与合法的“无法判定”分开记录。完成后不可修改，重评只能新增记录。`gate` 记录必须覆盖全部预期条目；当 `TaskContent` 声明了 `verificationCommands` 时，`GateBinding` 须成对绑定 `checksDigest` 与 `expectedChecks`（同在同缺），提交结果须 1:1 覆盖并满足 `status === "passed" ⇔ exitCode === 0` |
| **ExperimentPlan** | 不可变的实验定义与创建请求：固定的 `SuiteSnapshot`、被测 `AgentRevision`、并发配置、为每个评测项冻结的环境解析表（Schema 3 独立表） | 创建后不可变；历史来源案例须在创建前确认归档可复现；该计划下所有批次均以 `specified` 方式使用冻结的环境解析表 |
| **ExperimentRun** | 依据的 `ExperimentPlan`；计划成员（评测项键 × 重复序号，以及由成员键派生的 TaskRun 请求身份）；重复次数；任务并发数；取消意图 | 成员在批次发起时一次性登记，键唯一，记录不可变。“评分未开展”及其原因（TaskRun 失败、批次取消、尚未调度）由成员 TaskRun 状态、取消意图和评分记录的缺失推导，不另写事实。恢复时不新增成员。登记取消意图后，不再为任何成员发起 TaskRun 或评分。所有成员严禁人工写入介入 |
| **版本化定义** | 定义身份与不可变修订 | 发布后不可修改；引用必须指向确切的修订 |

以下只是值，不单独成为实体：Manifest、已解析环境、`EvaluationCase`（快照内带稳定键的值）、`Grade`、`ExecutionMetrics`、`JudgeMetadata`、`InterventionRecord`、执行输入、失败类别。

### 3.5 跨聚合规则及其保证方式

| 规则 | 保证方式 |
| --- | --- |
| 子流程结束后，父流程一定会被推进 | 子流程在终结的同一事务里写入完成事件，由受理与驱动可靠投递（第 7.3 节） |
| 已解析环境必须属于任务引用的环境定义 | `TaskExecution` 受理时校验 |
| 在 Work 中受理任何 TaskRun（包括移动工作头的“继续”，以及不移动工作头的分支） | TaskRun 受理与 Work 的状态和版本检查（必要时连同工作头更新）在同一个账本事务中提交；Work 处于“结束中”或“已结束”时一律拒绝。两者都是业务记录，不涉及外部 I/O |
| refinement 接手 Sandbox 时，接收 TaskRun 与 Sandbox 的归属变更要一致 | 先在 Sandbox 上登记以接收 TaskRun 请求身份为键的移交预留，再受理 TaskRun；移交失败时 TaskRun 改用新 Sandbox 或受理失败，不会出现“记录了 `inherited` 环境却没有 Sandbox”的状态 |
| 评测与验收严禁写入介入 | `ContainerIntervention` 应用层与 `SandboxRuntimeV2` 端口入口双重校验归属角色与 `ExperimentRun` 关联，违规直接返回 `forbidden` |
| 运行时路由不得静默降级安全边界 | `RuntimeRouter` 在 `policy: "auto"` 下只按能力在容器驱动间显式回退（并标注 `isolation: "shared-kernel"` + `fallbackFrom`），绝不静默降级至 `host`，也不在缺少 `supportsSecretProxy` 时静默明文注入 `secretSlots` |

## 4. TaskRun 与 refinement

```mermaid
stateDiagram-v2
  state "待开始" as Q
  state "进行中" as P
  state "已交付" as D
  state "失败（附失败类别）" as F
  state "已取消" as X
  [*] --> Q
  Q --> P: 取得名额与任务沙箱（或外部登记）
  P --> D: 无取消意图，Manifest 已接收且回执齐全
  P --> F: agent-output / agent-execution / infrastructure
  Q --> X: 关闭启动入口后
  P --> X: 有取消意图且确认全部停止
  D --> [*]
  F --> [*]
  X --> [*]
  note right of P
    归档受阻、回执 unavailable、停止未知：
    留在进行中并核对，不判失败
  end note
  note right of D
    继续修改 = 新 TaskRun refines 本轮，
    托管容器可接手保留的 Sandbox
  end note
```

### 4.1 五个状态与失败类别

状态：待开始、进行中、已交付、失败、已取消。“已交付”是唯一的成功终态，只表示交付有效且已归档；是否通过验收看验收结论（第 5.3 节）。

| 失败类别 | 触发条件 |
| --- | --- |
| `agent-output` | 本轮结束时没有可接收的 Manifest，或 Manifest 被拒收（`rejected`） |
| `agent-execution` | 托管 worker 确认失败，或外部会话 worker 声明放弃，且本轮没有可接收的 Manifest |
| `infrastructure` | Sandbox 确认无法准备，或宿主、运行时、存储故障导致本轮无法继续 |

判定顺序（互斥，自上而下取第一条）：

1. Manifest `accepted` 且回执齐全 → 已交付，worker 失败只记为历史；
2. Manifest `rejected` → `agent-output`，不再看 worker 成败；
3. 没有 Manifest 且 worker 失败 → `agent-execution`；
4. 没有 Manifest 且 worker 正常结束 → `agent-output`。

以下情况既不算失败，也不算交付：归档受阻、回执 `unavailable`、停止状态未知。此时 TaskRun 留在“进行中”并记录阻塞原因，由核对循环处理（D1、D35）。调用方如果要放弃，走取消流程。

批次结果查询把 `infrastructure` 显示为执行错误，不计入质量结论；是否重新尝试由调用方明确发起，不自动补跑（D66）。

### 4.2 Manifest 的形成

1. **托管执行来源的 TaskRun**：worker `AgentExecution` 归档完成后，`TaskExecution` 以“执行 ID + manifest”为操作身份形成 Manifest。
   - Agent 已用交付工具声明的，以声明为准（`origin = tool`）；
   - 没有声明时，由任务类型规则按输出契约确定性提取（`origin = contract`，提取是纯函数）：
     - `coding` 任务：从最终输出提取候选提交并经独立验证与 Git 标签归档，附带可选制品槽位；
     - `working` 任务：输出槽位为 `capture: "final-message"` 时，将非空最终自然语言/Markdown 回复写入不可变 `SavedArtifact`（单文件 `answer.md`，摘要与 `artifact:<digest>` 回执）；为 `capture: "files"` 时，按显式槽位与可移植路径规则采集文件为 `SavedArtifact`。空回复或 Provider 失败不得伪造空通过交付。
   - 工作目录里既未声明、也不在输出契约内的文件，不算交付。
2. **外部会话协作来源的 TaskRun**：外部 Agent 出示会话身份，经 CLI 归档并提交完整清单（`origin = external`）。
3. **caller 来源的 TaskRun**：调用方直接提供完整清单，例如人工修正后的交付。这样的 TaskRun 没有 worker 执行，`origin = caller`。清单引用的交付必须来自同一 Task 下的 TaskRun；不支持跨 Task 采用交付。
4. **接收校验**：先取得归档回执与元数据，再交给任务类型的纯规则判定。结果有三种：`accepted`（冻结 Manifest）、`rejected`（失败，类别 `agent-output`）、`unavailable`（阻塞核对，不判失败）。
5. 不按创建时间去猜“最新产物”（D43）。一个 TaskRun 只有一份 Manifest；想换一份清单，就发起一个新的 refinement。

### 4.3 Work 与 refinement：验收不通过后继续修改

开发入口有三种：

| 操作 | 效果 |
| --- | --- |
| 开始工作 | 创建 Work 和第一个 TaskRun，工作头指向它 |
| 继续 | 发起一个 refine 当前工作头的 TaskRun，并把工作头移到它（期望旧工作头 = 当前工作头）；托管容器模式默认接手工作头保留的 Sandbox |
| 选择工作头 | 把工作头显式切到同一 Work 中的另一个 TaskRun，例如回到之前那份更好的交付；不发起新的执行 |

也可以 refine 树上的任意节点而不移动工作头（形成分支），但必须显式选择；这时默认不接手 Sandbox。

- 调用方发起新的 TaskRun，并指明 `refines`：被 refine 的 TaskRun 必须已终结，且属于同一个 Task；尚未终结（例如停止状态仍未确认）时，受理直接拒绝并返回原因。新的 TaskRun 可以使用更新的 `TaskRevision`；验收契约变化时按 D111 全部重验。
- **外部会话协作的 TaskRun 不移交 Sandbox**（D148）：它的停止只能声明、无法核实，旧会话可能仍在写同一个 worktree。refine 它的新 TaskRun 总是从上一轮的冻结交付创建新的 worktree；旧 worktree 按保留意图处理。
- 如果被 refine 的 TaskRun 是托管容器执行并保留了 Sandbox（保留意图为“保留待细化”），新 TaskRun 可以申请接手。移交分三步：
  1. 在 Sandbox 上以 CAS 登记移交预留，绑定接收 TaskRun 的请求身份。前提是归属者已终结、没有占用、没有其他生命周期预留。同一个 Sandbox 只有一个预留能成功；失败的一方可以显式改用新的 Sandbox。
  2. 归属改为接收 TaskRun，然后按 Sandbox 当前阶段继续：已暂停的就恢复并核对，准备受阻的就继续未完成的准备步骤。
  3. 核对完成后清除预留。崩溃后沿原预留继续，不重新竞争。
- 环境优先级：接手 Sandbox 时，已解析环境一律继承（`inherited`）。如果调用方同时显式指定了不同的版本，或新 `TaskRevision` 引用了另一个环境定义，则不允许接手，返回“请改用新 Sandbox”。
- 上一轮的交付会作为执行输入提供给新一轮，例如“在 Candidate X 的基础上修改，修正第 3 条”。worktree 里未提交的现场随 Sandbox 一起保留，但不属于正式交付（D93）。
- refine 的对象也可以是失败的 TaskRun。托管容器执行崩溃后，可以接手原 Sandbox 继续修；外部会话协作则从冻结交付（若有）或任务基线重新开始。
- 评测样本不发起 refinement。每个样本就是一个独立的 TaskRun。

### 4.4 取消

- 若“已交付”或“失败”在取消意图登记之前已经提交，取消请求直接返回该终态（D124）。
- 取消意图一旦登记：不再启动执行，也不再接收 Manifest；对正在运行的执行发出停止请求；之后到达的结果只记为历史；确认全部停止后，状态转为已取消。
- 从“待开始”转为已取消之前，必须先关闭启动入口，并确认没有已预留的执行。
- 取消 TaskRun 不影响已经发起的 gate 评分。gate 评分属于 GradingRecord，通过 Grading 的取消入口单独取消（第 3.4 节）。

### 4.5 结束工作

1. 登记结束意图：Work 进入“结束中”，关闭新 TaskRun 和工作头变更的入口。
2. 如果 Work 下还有待开始或进行中的 TaskRun，结束请求返回冲突并列出这些 TaskRun。调用方需要先取消它们（并等待停止确认），或等它们自然终结后再重试。系统不会自动取消。
3. 对该 Work 下所有“保留待细化”的 Sandbox 登记释放预留，然后提交“已结束”，同时记录结束事实：结束时的工作头，以及当时观察到的工作结论。释放 I/O 按预留在同一次调用中同步执行（第 7.3 节）；如果中途崩溃，由下一次相关命令或 `grounds work reconcile` 按原预留续接。
4. 尚未终结的 gate 不受影响，它们属于 GradingRecord。结束后，工作结论仍是查询结果，后续重验可能改变它；结束事实保留结束那一刻的观察，两者并列展示。

### 4.6 评分的取消与终态竞争

GradingRecord 和 TaskRun 一样，所有转换都按版本比较后提交，**先提交的终结转换生效**：

- 已完成或评分器故障先成为终态时，之后的取消请求直接返回该终态。
- 取消意图先提交时，主状态只能走向已取消；之后核对出的“退出结果未知”或晚到的 Grade 只作为诊断和历史保留。
- CAS 冲突时，必须重读整条 GradingRecord，再按上述规则重新判定，不能盲目重试旧的变更。命令的流式输出写入底层 `BlobStore`，聚合内只保存摘要与最终回执，避免频繁更新同一个版本。

### 4.7 运行模式、外部会话协作与兜底介入

“由谁编排进程”与“运行隔离级别”是两个独立维度。日常开发中，**容器托管执行**与**外部会话协作**两条路径并列支持，不限定唯一方式；评测批次使用托管执行（支持容器隔离或显式 `host` 运行时）：

| 模式 | 编排方式与 Agent | 隔离级别（`isolation`） | 停止与轨迹保证 | 适用场景 |
| --- | --- | --- | --- | --- |
| **托管容器模式（Microsandbox / Docker）** | Grounds 编排第三方 Agent CLI（Claude Code / Codex / Pi 等）在独立容器内自主运行 | `microvm`（Microsandbox 首选，免 Docker）或 `shared-kernel`（Docker 兜底） | 停止可核实；轨迹与用量由 Grounds 采集；开发任务支持两级兜底介入并留痕 | 多 Agent 并发容器开发；代码与文件类可复现评测 |
| **托管宿主机模式（显式 `host`）** | Grounds 直接在宿主机编排第三方 Agent CLI（`grounds.host/v1`） | `host`（须显式选择，账本与对比报告如实标注） | 停止按宿主机进程核实；轨迹与用量由 Grounds 采集；不具备容器隔离 | 问答 / Skill / 本机 MCP 评测；无虚拟化与无 Docker 环境 |
| **外部会话协作模式（非托管）** | 用户自行拉起自带 Agent 会话，在 Grounds 准备的 Workspace（可选配容器环境）中工作，通过 CLI / skill 登记与提交 | 协作式 worktree（配容器命令环境时为容器级别） | 停止靠外部声明（未核实）；会话记录可按需导入并标注“外部提供、未受管” | 日常交互式开发、手工接管与外部独立验收会话 |

**托管容器的两级兜底介入规则（0005）：**

1. **常态自主 + 只读观测**：托管任务默认以无界面结构化流（`.stdinNull()`）自主推进；人随时可只读跟踪日志（`streamLogs` / `readonly attach`），**只读观测不构成介入**，`autonomy` 保持 `autonomous`。
2. **一级介入：容器调试壳（`container-shell`）**：打开容器交互终端排查环境或修改文件；断开（`detach()`）绝不终止底层作业或销毁沙箱。
3. **二级介入：中止纠偏 / 人工接管（`stop-and-steer` / `agent-takeover`）**：先中止当前自主作业，再提交纠偏指令续跑或由人接管操作，完成后显式触发交付冻结与独立验收。
4. **留痕与硬拒绝**：任何写入式介入都会向 `AgentExecution.interventions` 追加不可变记录（类型、操作者入口、原因、起止时间），派生 `autonomy = "human-assisted"`。**归属于 `ExperimentRun` 的 TaskRun 以及所有 `role === "evaluator"` 的执行严禁写入式介入**（返回 `forbidden`）。即便开发轮次发生人工介入，交付冻结与独立验收隔离规则丝毫不降级。

**外部会话协作（非托管登记）的规则（D146、D148）：**

1. **登记**：发起或继续 TaskRun 时选择外部会话登记，Grounds 准备新的 Workspace，登记外部执行者并签发会话身份。
2. **提交**：外部 Agent 出示会话身份，通过 CLI 提交完整清单（`origin = external`）并声明停止（带稳定操作身份，重试幂等）；也可声明放弃（TaskRun 以 `agent-execution` 失败）。提交与取消按“先提交的终结转换生效”线性化：
   - 归档与接收校验的 I/O 先执行，最后一次 CAS 才冻结 Manifest；若取消意图已登记，Manifest 不冻结，停止声明照常记录，TaskRun 走向已取消。
   - Manifest `accepted` 与停止声明在同一次 CAS 中提交并使 TaskRun 已交付；之后到达的取消请求返回该终态。
   - `rejected` 转为 `agent-output` 失败并记录停止声明；`unavailable` 保持进行中并阻塞核对，不再等待外部 Agent。
   - CAS 冲突时必须重读后重新判定。
3. **会话记录**：可选择导入外部 Agent 的会话记录。导入时立即写入不可变 `BlobStore`（内容引用、摘要、覆盖范围、来源声明“外部提供、未受管”），不保存可变文件路径。gate 受理时冻结当时可见的证据引用集合，后续补导只能用于新的完整绑定和新的 gate。
4. **取消**：登记取消意图后关闭提交入口；收到停止声明（来自外部 Agent 或由人声明）后才转为已取消，此前显示“等待外部停止声明”。
5. **外部评价者**：独立验收可由外部 Agent 的全新会话完成。gate 受理后（Candidate / Artifact 已冻结），Grounds 签发不同于 worker 的会话身份；评价者只获得盲验材料（以摘要绑定），按协议阶段提交逐条报告，保证级别记为“协议约束下的独立会话”。

### 4.8 归档完整性（D147、D148、0006）

- **代码类交付（Git）**：归档完成时，远端标签已推送并读回核对，指向确切的提交。后续完整性复查为每份 Git 交付给出状态：

| 状态 | 含义 | 影响 |
| --- | --- | --- |
| `intact` | 远端标签存在，并指向账本记录的提交 | 无 |
| `ref-changed` | 标签丢失或被移动，但按账本记录的 OID 仍能取得对象并校验通过 | 可复现；查询中显示警告，可通过 `repair` 重新推送新标签修复 |
| `unavailable` | 按记录的 OID 已无法取得对象 | 不可复现 |

- **非 Git 通用交付（`SavedArtifact`）**：交付文件与 `final-message` 在归档时即计算 SHA-256 并写入 `BlobStore`，无需 Git 仓库或远端标签；完整性由 `BlobStore` 分块与整包摘要校验保证。
- **传播规则**：
  - **历史事实不改写**：已有的 TaskRun、gate 记录、Grade 与工作结论保持当时的事实。
  - **当前查询并列显示完整性**：验收结论、工作结论和批次结果旁边标出所涉交付的完整性状态。
  - **`unavailable` 的交付**：不能用于新的历史评测集、导出或重跑；已有评分保留在历史汇总里并加标记。
  - **修复**：重新推送标签（对象仍可取得时）产生新的归档事实，不覆盖原记录。

## 5. 三级检查：接收校验、验收、评分

```mermaid
flowchart TB
  SRC["Manifest 来源：tool / contract（含 final-message & files）/ external / caller"] --> FACT["TaskExecution 取得归档回执与元数据"]
  FACT -->|读取暂时失败| UNA["unavailable：阻塞核对，不判失败"]
  FACT --> L1["① 接收校验<br/>任务类型纯规则：结构 · 必需项 · 归属一致"]
  L1 -->|rejected| REJ["TaskRun 失败：agent-output"]
  L1 -->|accepted| OK["TaskRun 已交付"]
  OK -->|调用方发起| L2["② 验收 gate<br/>完整覆盖条目 · 绑定任务、条目、清单、评分器、材料"]
  OK -->|实验发起 / 独立评测| L3["③ 评分 measure<br/>规则 / 测试 / 外部或托管 Agent / 内置 Pi Judge<br/>可选 includeTrace 绑定轨迹"]
  L2 --> S[("验收结论：本 TaskRun 最近一条完整记录<br/>accepted / rejected / pending")]
  S -.->|若该 TaskRun 是 Work 的工作头| WC[("工作结论")]
  S -->|rejected| RF["调用方发起 refinement TaskRun"]
  L3 --> Q[("批次结果与跨批次对照 ExperimentComparison<br/>质量 · 耗时 / Token · 隔离与完整性披露")]
  classDef a fill:#eef2ff,stroke:#5b6abf,color:#1e2a6b;
  classDef b fill:#fdecef,stroke:#b5546a,color:#5a1424;
  classDef c fill:#ecf7ee,stroke:#4c8a5a,color:#173d22;
  classDef w fill:#fff4e0,stroke:#c08a2d,color:#5a3b06;
  classDef q fill:#f2f2f2,stroke:#888,color:#333;
  class L1,FACT a;
  class L2,L3 b;
  class OK,REJ,RF c;
  class UNA w;
  class S,Q,WC q;
```

### 5.1 接收校验

接收校验属于 TaskRun 内部的一步（第 4.2 节第 4 条）。任务类型的规则只检查结构、必需项，以及与任务仓库/基线或输出槽位契约的一致性，本身不做任何外部 I/O。

### 5.2 Grade 的三种形式

数值（`numeric`）、分类（`category`）、**逐条结论（`criteria`）**。逐条结论的每一项包含：条目 ID、独立判断、对照结论、最终结论（满足 / 未满足 / 无法判定），以及理由和证据引用。评分器故障与合法的“无法判定”分开记录（D13）。

### 5.3 验收 gate、验收结论与工作结论

- **由谁发起**：gate 由调用方针对一个已交付的 TaskRun 显式发起；TaskRun 本身不自动触发验收。
- **绑定（`GateBinding`）**：一条 gate 记录绑定以下内容，并且必须覆盖全部预期条目，否则不能被采用：
  - `TaskRevision`；
  - 验收条目全集的摘要；
  - Manifest 摘要；
  - `GraderRevision`；
  - `GraderRevision` 声明的全部目标与材料的确切身份（包括 Manifest 之外的已归档轨迹描述符）；
  - 当 `TaskContent.verificationCommands` 非空时（顺序 `argv`、相对 `workdir`、单命令 `timeoutMs`，最多 32 条），`GateBinding` 须成对绑定 `checksDigest` 与 `expectedChecks`（强制**同在同缺**不变量），且确定性检查结果经 `validateCheckResults` 校验 1:1 覆盖并满足 `status === "passed" ⇔ exitCode === 0`，同时封堵外部 Gate 会话绕过。
- **补验（D111）**：清单和契约都没变时，也写一条新的完整记录。这次没有重新核验的条目，可引用旧记录中已满足的条目结论，但只能引用绑定完全相同的旧记录。
- **验收结论（`acceptanceOf`）**：查询某个已交付 TaskRun 的验收结论时，在 Manifest 摘要、验收条目摘要与确定性检查摘要（若有）都与它一致的完整 gate 记录中，按稳定的请求顺序取**最近一条**，不论评分器版本。该记录须同时满足全部预期确定性验证命令通过（领域层硬门禁，LLM 逐条裁决不可推翻）且全部验收条目最终满足即为 `accepted`；任一确定性命令未通过，或有任何条目未满足/无法判定即为 `rejected`（命令超时或检查容器故障记为 `grader_fault`，不与普通失败混淆）；还没有完整记录则为 `pending`。更早的、结论相反的记录保留为历史，在查询中显示为 `disputed`。
- **单一性**：同一 TaskRun、同一组绑定上，同时只允许一个未终结的 gate 请求（请求账本防重）。宿主重启后的重新驱动沿用原请求身份。
- **评分器版本**：调用方未指定时，使用内置独立验收评分器（`builtin.independent-verification`）。评分器版本或材料不同即构成不同绑定，补验时旧结论不可复用；但采用时只看请求顺序。
- **工作结论**：由 Work 当前工作头的状态推导（第 3.3 节）；仅当工作头已交付时，取其验收结论。工作头只能由“继续”或“手动选择”显式移动，绝不按创建时间或验收结果自动推断。CLI 同时展示整棵树和各节点的验收结论，并标出工作头。
- **结构化交付证明导出（`grounds work proof`）**：基于冻结 Manifest（`Candidate` / `SavedArtifact`）、最新完整 `gate` 记录（含确定性检查结果、逐条裁决与 `JudgeMetadata`）及归档完整性复查结果，经纯只读服务聚合与白名单脱敏（绝不泄露宿主机绝对路径、`workspace.ref`、`hostId`、`file://` 或原始 receipt；`ArchiveObservation.status === null` 如实映射为 `"unknown"`；`working` 产物经 `verifiedArtifact` 复核）导出 Markdown / JSON 交付证明，供 CLI 管道复制进 PR 或在 `grounds ui` 详情页一键预览复制。

### 5.4 独立验收协议与内置轻量 Pi Agent Judge

Agent 型评分器覆盖两条互补路径：

1. **内置独立验收协议（`builtin.independent-verification`）**：一个与 worker 上下文隔离的评价者（外部会话或托管执行）一次核验全部条目，严格按 `blind → freeze → reconcile → handoff → submit` 顺序记录协议阶段；盲验结果在 `freeze` 阶段记下摘要，后续对照不得改写。
2. **内置轻量 Pi Agent Judge（0006、0007）**：集成轻量的 `pi` 能力专职承担独立评分与验收，复用用户自有模型与凭据，**严守 Judge 边界，不演变成通用日常开发 Coding Agent**。
   - **两档隔离**：
     - `text-no-tools`：面向纯文本/问答/文档类 `working` 任务，以 `--no-tools` 在零文件系统、零 Shell、零 MCP 权限下依据冻结输入与 Rubric 输出严格结构化裁决；
     - `container-readonly`：面向 `coding` 或带文件材料的任务，在独立评价者容器内以只读方式挂载交付物与参考材料，仅启用只读检查工具（`--tools read,grep,find,ls`），支持三层 `pi` 供给策略（`override` / `image` / `bundled` 只读挂载纯 JS bundle 至 `node:22-alpine`）。
   - **元信息与状态**：每次评分记录 `JudgeMetadata`（`judgeProvider`、`judgeModel`、`rubricDigest`、`judgeIsolation`、`piSource`、`piVersion`、`traceIncluded`、`metrics`）。评测闭环（`purpose: "measure"`）与日常开发独立验收（`purpose: "gate"`，内置 `builtin.pi-judge-gate.r1`，按 5 阶段盲验与条件式二阶段对照运行，并配套独立一次性无密钥默认断网检查容器的确定性验证硬门禁与只读 PR 交付证明导出，见[日常 Gate Pi Judge 方案](../td/daily-gate-pi-judge.md)）均已实现。

### 5.5 轨迹可见性（`includeTrace`）与跨批次对照（`ExperimentComparison`）

- **`includeTrace` 开关（0007）**：评分器配置与评测绑定支持 `includeTrace: "none" | "events" | "raw"`，**默认 `"none"`**（维持只看冻结交付与参考材料的防偏见基线）。显式设为 `"events"` 或 `"raw"` 时，Grounds 将被测 worker 的归一化事件流或原始轨迹摘要绑定进 `GradingRecord.materials`，确保过程评审可复现。
- **耗时与 Token 指标（0006）**：托管执行与 Agent Judge 统一采集并落盘 `ExecutionMetrics`（墙钟耗时、输入/输出/缓存 Token、成本），汇总与对照时显式给出覆盖分母（如 `metricsCoverage`），绝不用 0 伪造缺失值。
- **跨批次对照（`ExperimentComparison`）**：对比多个实验批次时，严格校验 `suiteRevisionId` 与 `graderRevisionIds` 一致性，汇总分类通过率、耗时（均值 / P50 / P95）、Token 成本及逐题差异，并显式披露 `repeatCount` 以及 worker / judge 的 `isolation` 差异（含 `host` 与 `shared-kernel` 回退告警）。

## 6. 资源：Sandbox

```mermaid
stateDiagram-v2
  state "准备中" as Prep
  state "准备受阻" as Blocked
  state "就绪" as Ready
  state "使用中" as InUse
  state "已暂停（保留待细化）" as Paused
  state "释放中" as Rel
  state "已释放" as Done
  [*] --> Prep: 归属者用例申请
  Prep --> Ready: 文件、运行资源、挂载均核实
  Prep --> Blocked: 失败，保留 Workspace
  Blocked --> Prep: 移交预留 → 改归属 → 继续准备
  Ready --> InUse: 占用者（AgentExecution 或命令步骤）取得租约
  InUse --> Ready: 确认停止，归还租约
  Ready --> Paused: 归属者终结且保留，暂停执行容器
  Paused --> Ready: 移交预留 → 改归属 → 恢复并核对
  Ready --> Rel: 释放预留
  Paused --> Rel: 释放预留（结束工作或保留到期）
  Blocked --> Rel: 释放预留
  Rel --> Done: 卸载并回收自建资源，Workspace 按保留意图处理
  Done --> [*]
  note right of Paused
    移交、释放、到期清理须先以 CAS 取得生命周期预留，
    先成功者生效，另一方失败并返回原因
  end note
```

- **归属**：
  - 任务 Sandbox 归 TaskRun。TaskRun 终结后，按保留意图处理：
    - 评测样本默认“释放”：卸载、回收自建运行资源，按 D96 保留 Workspace 文件。
    - 开发任务默认“保留待细化”：确认没有占用后，暂停执行容器，依赖服务不动（D113）。之后的去向有三种：被 refinement 接手；结束 Work 时释放该 Work 下所有保留的 Sandbox；或保留到期后由清理机制处理。移交、释放和到期清理都必须先取得生命周期预留（第 3.4 节），先成功的一方生效，另一方失败并返回原因。
  - 评价者 Sandbox 归 GradingRecord，评分结束即释放。
- **生命周期操作**：暂停、恢复、移交、释放，都必须由负责归属者的应用用例（`TaskExecution` 或 `Grading`）发起，并携带匹配的归属者身份；`SandboxProvisioning` / `SandboxLifecycle` 校验资源所有权。占用者（`AgentExecution` 或命令步骤）只能申请和归还占用租约。
- **统一运行时端口与路由（0004、0005、0007）**：
  - `SandboxRuntimeV2` 将沙箱生命周期、非 Git 文件读写原语、无界面持久作业、游标日志流与兜底交互壳封装在深端口之后，由 `MicrosandboxAdapter`（`microvm`）、`DockerRuntimeV2Adapter`（`shared-kernel`）与 `HostRuntimeAdapter`（`host`）实现（历史 `grounds.devcontainer/v1` 由兼容适配器承接）。
  - `RuntimeRouter` 依据环境格式与用户策略路由：`grounds.oci/v1` 在 `auto` 下优先 Microsandbox，不可用且不破坏安全不变量（如 `secretSlots` 代理、域名白名单）时显式回退到 Docker 并标注 `isolation: "shared-kernel"` + `fallbackFrom`；绝不静默降级至 `host`。
  - **凭据代理不变量**：`secretSlots` 的真实密钥只在启动瞬间于宿主机 TLS 代理边界注入，严禁写入账本、日志或 guest 明文环境变量；目标驱动不支持 `supportsSecretProxy` 时直接拒绝。
- **占用**：取得占用租约时拿到新的 fencing token，文件桥接与命令桥接只接受当前 token。宿主或 VM 崩溃后，由核对循环确认实际状态（含 `crashed` / `lost`），绝不伪装成正常退出。
- **运行资源**：记录依据的 `EnvironmentRevision`、`backend`、`isolation`、`hostId`、`runtimeId` 与阶段。不支持多个 Sandbox 借用同一份运行资源；Workspace 可以借用，借用的只交还、不删除。

**Workspace 形态：**

| 任务类型 | Workspace |
| --- | --- |
| `coding` | 多仓库只读基线，加目标仓库的可写 worktree（或容器内独立基线克隆） |
| `working` | 无需 Git：由 Workspace 管理的可写输出目录与可选只读材料（内联、本地文件或只读 Git 快照）；`final-message` 模式甚至无需工作区产物文件 |

## 7. 应用层

```mermaid
flowchart TB
  ENTRY["CLI / 本地 Web UI（规划中）"] --> TE["TaskExecution<br/>Work · TaskRun · refinement · 验收与工作结论"]
  ENTRY --> CI["ContainerIntervention<br/>只读日志 · 两级兜底介入与留痕"]
  ENTRY --> GR["Grading / PiJudgeService<br/>gate / measure 评价与内置 Pi Judge"]
  ENTRY --> EE["ExperimentExecution / ExperimentComparison<br/>双源评测集 · 批次执行 · 指标与跨批次对照"]
  EE -->|发起样本：解析表中的环境| TE
  EE -->|measure| GR
  TE -->|任务沙箱：申请、接手、暂停、释放| SB["SandboxProvisioning / SandboxLifecycle<br/>沙箱供给、路由与占用租约"]
  GR -->|评价者沙箱（RO 挂载）| SB
  CI -->|介入校验、只读日志与壳| SB
  SB --> RR["RuntimeRouter<br/>microsandbox / docker / host 路由守卫"]
  TE -->|worker| AE["AgentExecutionService<br/>AgentExecution：运行、轨迹、指标、停止核对"]
  GR -->|托管 / Pi 评分器| AE
  GR -->|测试评分器：登记并运行| COP["命令步骤<br/>GradingRecord 内部实体"]
  COP -->|占用租约与命令桥接| SB
  AE -->|占用租约与工具桥接| SB
  RR --> RT["SandboxRuntimeV2<br/>Microsandbox · Docker v2 · Host"]
  SB --> W["Workspace 管理"]
  TE --> ST["交付归档与 BlobStore"]
  AE --> ST
  GR --> ST
  DRV["受理与驱动：请求账本 · 意图 · 完成事件投递 · 核对循环 · 同步驱动 / 后台宿主"] -.->|推进与唤醒| TE
  DRV -.-> EE
  DRV -.-> GR
```

| 模块 | 调用方表达的意图 | 内部承担 | 明确不做 |
| --- | --- | --- | --- |
| **TaskExecution** | 开始工作、继续、分支、选择工作头、结束工作；发起独立或快捷 TaskRun；外部登记、导入会话、提交交付、取消；查询 TaskRun、验收结论、Work 与工作结论 | 维护 Work 的工作头（与 TaskRun 受理同一事务）；推进 TaskRun；解析并校验环境；协调任务 Sandbox 生命周期；调用 `AgentExecutionService`；形成 Manifest（含 `final-message` / `files` / Git）并做接收校验 | 不自动发起验收，不执行底层挂载，不解释质量分数 |
| **AgentExecutionService** | 运行、查询、请求停止、核对、恢复（Provider 支持时）一个 `AgentExecution` | 取得占用租约并建立桥接；通过 `AgentProvider`（`claude-code` / `codex` / `pi`）驱动 Agent；归档轨迹、输出、交付声明、用量指标与协议阶段；确认停止；管理宿主级的 Agent 名额 | 不创建或回收资源，不判断任务成败 |
| **ContainerIntervention** | 跟踪只读日志；发起/结束一级容器壳或二级纠偏/接管；查询介入记录 | 校验归属与角色（硬拒绝实验批次与评价者）；经 `SandboxRuntimeV2` 打开只读流或交互终端/中止作业；向 `AgentExecution.interventions` 追加不可变留痕 | 不绕过交付冻结与独立验收隔离 |
| **Grading & PiJudgeService** | 按 `GraderRevision` 以 `gate` 或 `measure` 用途评价确切目标；运行内置 Pi Agent Judge；取消评分 | 准备并冻结材料（按 `includeTrace` 绑定 worker 轨迹）；规则评分直接计算；测试评分器申请评价者 Sandbox 并管理命令步骤；Agent 评分器经托管执行、外部会话或内置 Pi Judge（`text-no-tools` / `container-readonly`）运行并校验 Grade 与 `JudgeMetadata` | 不修改 TaskRun，不依赖实验 |
| **ExperimentExecution & ExperimentComparison** | 导入/发布双源评测集；定义不可变 `ExperimentPlan`；运行批次、补评、取消、查询与跨批次对照 | 发起批次时一次性登记成员；按解析表发起 TaskRun（保留意图为“释放”）；已交付后发起 `measure`；推导“评分未开展”；汇总质量/耗时/Token 与可比性差异（披露 `isolation` 与 `repeatCount`）；管理任务名额 | 不复制执行或评分流程 |
| **SandboxProvisioning / SandboxLifecycle & RuntimeRouter** | 申请、路由探测、暂停、恢复、移交、释放、核对 Sandbox；签发与回收占用租约 | 按环境格式与安全策略选择 `SandboxRuntimeV2` 驱动（不静默降级）；协调 Workspace 与挂载顺序、凭据代理边界与失败补偿 | 不决定何时保留、何时释放 |
| **交付归档与 BlobStore** | 保存与读取 Git 交付回执、`SavedArtifact`、轨迹流与命令日志 | `GitTagArchive`（代码交付推送读回与修复）与 `BlobStore`（非 Git 制品、轨迹、日志的内容寻址分块存储） | 不决定任务成败 |

依赖关系无环：`ExperimentExecution` 依赖 `TaskExecution` 和 `Grading`；这两者与 `ContainerIntervention` 依赖 `AgentExecutionService` 和 `SandboxProvisioning`；它们再依赖 `RuntimeRouter`、`Workspace` 管理与各出站端口。

### 7.1 评测样本流程

```mermaid
sequenceDiagram
  autonumber
  participant EE as ExperimentExecution
  participant TE as TaskExecution
  participant SB as SandboxProvisioning / RuntimeRouter
  participant AE as AgentExecutionService
  participant GR as Grading / PiJudgeService
  EE->>EE: 依据 ExperimentPlan 登记不可变成员（评测项键 × 重复序号）
  EE->>TE: 发起（成员派生请求身份、解析表中的环境、保留意图=释放、禁介入）
  TE-->>EE: TaskRun 已受理
  TE->>SB: 申请任务沙箱（Microsandbox / Docker / 显式 host）
  alt 确认无法准备
    TE->>TE: 失败（infrastructure）
  else 沙箱就绪
    TE->>AE: 运行托管 worker AgentExecution
    AE->>SB: 取得占用租约
    AE-->>TE: 完成事件：输出、轨迹、用量指标、交付声明已归档
    TE->>TE: 形成 Manifest（Git Candidate 或 final-message / files SavedArtifact）
    opt 回执 unavailable 或状态未知
      TE->>TE: 留在进行中核对；不释放、不终结、不重跑
    end
    alt accepted
      TE->>TE: 已交付
    else 没有 Manifest 或 rejected
      TE->>TE: 失败（agent-execution 或 agent-output）
    end
  end
  TE->>SB: 确认无占用后释放（回收运行资源，保留 Workspace）
  TE-->>EE: 完成事件：TaskRun 终结
  alt 已交付
    EE->>GR: measure（成员键 + 评分要求键 + includeTrace 策略）
    opt 需要沙箱（测试型 / container-readonly Pi Judge / 托管 Agent Judge）
      GR->>SB: 申请评价者沙箱（RO 挂载交付与参考材料）
    end
    GR->>GR: 执行规则 / 命令步骤 / 内置 Pi Judge 或托管评价者
    GR->>GR: 校验 Grade、记录 JudgeMetadata 与 ExecutionMetrics，释放沙箱
    GR-->>EE: 完成事件：GradingRecord
  else 失败
    EE->>EE: 查询推导“评分未开展”；infrastructure 显示为执行错误
  end
```

### 7.2 开发流程（验收不通过后 refinement）

开发任务在**托管容器模式**与**外部会话协作模式**下共享同一套 `Work` → `TaskRun` → 冻结交付 → 独立 `gate` → `refinement` 契约：

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户（CLI / 未来 Web UI）
  participant TE as TaskExecution
  participant SB as SandboxProvisioning
  participant W as Worker（托管容器 Agent 或外部会话 Agent）
  participant CI as ContainerIntervention
  participant GR as Grading（外部评价者或托管评价者）
  U->>TE: 开始工作（选择容器托管或外部会话协作）
  TE->>TE: 同一事务：创建 Work 与 TaskRun #1，工作头 = #1
  TE->>SB: 准备 Workspace（及可选容器环境）
  W->>W: 按任务契约实现与自测
  opt 仅托管容器开发需要兜底纠偏时
    U->>CI: 只读查看日志，或发起 container-shell / stop-and-steer（写留痕）
  end
  W->>TE: 归档交付并提交 Manifest（tool / contract / external）
  TE->>TE: 接收校验 accepted，#1 已交付（交付冻结）
  U->>GR: 发起独立 gate（绑定 #1 的任务、条目、清单与材料）
  Note over GR: 独立上下文盲验 → 固定摘要 → 对照 → 提交逐条结论
  GR-->>U: 验收结论：rejected（第 3 条未满足）
  U->>TE: 继续（期望工作头 = #1）
  TE->>TE: 同一事务：受理 #2 refines #1，工作头 = #2
  TE->>SB: 托管容器可移交保留的 Sandbox；外部会话从 #1 冻结交付新建 worktree
  W->>TE: 修正后提交新 Manifest，#2 已交付
  U->>GR: gate（#2，全部重验）
  GR-->>U: 验收结论：accepted
  U->>TE: 查询工作结论 → accepted（工作头 #2），随后结束工作并释放保留 Sandbox
```

### 7.3 受理与驱动

托管执行相关的工作（`AgentExecutionService`、`ExperimentExecution`、测试评分、托管 Agent 与内置 Pi Judge 评分）遵循同一异步模式：持久化请求与意图，立即返回身份，由后台作业推进；宿主重启后先核对（D53、D73、D74）。

**同步驱动（D148）**：只涉及外部会话协作、规则评分与 Work 状态变更的操作在 CLI 调用内同步推进。一次调用先由应用层完成受理，组合根随即推进外部 I/O、释放与完成事件消费直到结束或阻塞。若 I/O 后进程崩溃，残留的“意图已登记、结果未知”由后续相关命令或 `grounds work reconcile` 核对续接。

共用的基础设施包括：

- **请求账本**：按请求身份防重；同一身份输入不同则报告冲突（D54、D122）。
- **意图记录（`work_intents`）**：回归纯粹的幂等去重与作业调度（Schema 3 已将 `SavedArtifact` 与 `ExperimentPlan` 拆为独立表）；先登记外部动作，再执行，回执与状态转换同事务写入。
- **父子关联**：子请求记录父意图身份；子流程终结同事务写完成事件，投递器幂等交付父模块，重启后补投未投递事件。
- **核对循环**：对“意图已登记、结果未知”的工作调用核对接口；只核对，不自动重跑模型（D74）。
- **宿主监管**：每个数据根一套本地调度监管，在首次受理托管异步作业时按需拉起；CLI 断开不影响作业推进。规划中的本地 Web UI（`grounds ui`）复用同一套应用服务与本地账本。

**并发名额：** Agent 名额按数据根统一计数，默认 20，worker 与 Agent 评价者共用；纯命令测试评分不占 Agent 名额；任务名额由 `ExperimentRun` 计数，默认 5。TaskRun 终结即释放任务名额；保留的 Sandbox 不占名额。

## 8. 版本化定义、环境与双源评测集

**共享版本机制。** 第 3.3 节列出的五组定义（`Task`、`Agent`、`Grader`、`Environment`、`Suite`）共用一套仓储与发布逻辑：修订序号、前一修订、内容摘要，以及乐观并发发布；每组只需定义自己的内容 schema。

**环境定义的三格式（0005、0007）：**

| 格式 | 适用场景 | 关键内容与约束 |
| --- | --- | --- |
| `grounds.oci/v1` | 本地容器开发与通用/代码评测（Microsandbox 首选，Docker 兜底） | OCI 镜像与可选摘要、CPU/内存/工作目录、`network` 策略（`default` / `disabled` / `allowlist`）、`secretSlots`（仅声明槽位与允许域名，真实密钥永不入账本） |
| `grounds.host/v1` | 显式宿主机运行（问答 / Skill / MCP 评测及无容器环境） | 标注 `isolation: "host"`；拒绝 `secretSlots` 与非 `default` 网络隔离声明 |
| `grounds.devcontainer/v1` | 已维护 `.devcontainer/devcontainer.json` 的代码仓库（兼容保留） | `devcontainer.json` 配置、可选 lockfile 摘要与构建镜像摘要，路由至 Docker/devcontainer 兼容适配器 |

**环境解析：**

| 引用方 | 引用方式 | 解析 |
| --- | --- | --- |
| `TaskRevision` | 可选引用 `EnvironmentDefinition` | 普通任务受理时取最新发布修订（`latest`）；调用方可显式指定同一定义下的修订（`specified`）；接手 Sandbox 时继承（`inherited`）。结果记在 TaskRun 上 |
| `ExperimentPlan` | 创建时为每个评测项解析一次，形成冻结的环境解析表 | 该计划下所有批次均以 `specified` 方式使用这张表 |
| `GraderRevision`（测试型或容器 Agent 型） | 直接固定一个 `EnvironmentRevision`（纯文本 `text-no-tools` Pi Judge 无需容器环境） | 不动态解析；更换环境就发布新的 `GraderRevision` |

D79 的准确含义：实验不接受用户临时覆盖环境，但创建 `ExperimentPlan` 时可以自动解析并冻结结果表作为固定方案的一部分。

**双源评测集（`grounds.evaluation-suite/v2`，0006）：**

- **直接来源（`origin.type = "direct"`）**：经 `grounds suite import <yaml|json>` 一次性冻结发布，支持混合 `coding` 与 `working` 题目，参考答案、隐藏测试与 Rubric 上下文直接内联或从本地文件读取并内容寻址存证，非代码任务零 Git 依赖。
- **历史来源（`origin.type = "historical"`）**：从已验证归档的历史 `TaskRun` 与冻结交付沉淀，发布与启动实验前复核归档完整性（`unavailable` 不得进入新批次）。

## 9. 现状范围：已实现与待演进

- **已实现（v0.3.0 主干 + 0004–0007）**：
  - `coding` 与 `working`（`final-message` / `files`）双任务类型与完整 `Work` / `TaskRun` / `GradingRecord` / `ExperimentPlan` / `ExperimentRun` / `SavedArtifact` 模型；
  - `SandboxRuntimeV2`（Microsandbox macOS microVM、Docker v2、显式 `HostRuntimeAdapter`）+ `RuntimeRouter` + `SandboxV2TaskRunner` + `QuickRunWorkflow` + `ContainerIntervention` 留痕；
  - `claude-code`、`codex`、`pi` 三 Provider 轨迹与 `ExecutionMetrics` 采集；
  - 双源评测集（`suite import` + `suite publish`）、内置 Pi Agent Judge（`text-no-tools` 与 `container-readonly` 三层 `pi` 供给，同时支持 `measure` 与日常 `gate` 独立验收，并含 Slice 3 确定性验证命令硬门禁与 Slice 4 `grounds work proof` 只读 PR 交付证明导出，见[日常 Gate Pi Judge 方案](../td/daily-gate-pi-judge.md)）、`includeTrace` 开关与 `ExperimentComparison`；
  - Schema 3 独立表（SQLite / PostgreSQL / MySQL 共用 DDL，体验优先级以本地 SQLite 零配置为主）。
- **待实现 / 待复测**：
  - 本地 Web 工作台（`grounds ui`）；
  - Linux KVM 实机复测（Microsandbox）与 MySQL / PostgreSQL 实机复测；
  - CLI 交互式 PTY 入口（`grounds work shell`）、`steer` 自动拉起续跑作业，以及旧 `grounds.devcontainer/v1` 从 legacy 适配器退役；
  - `.grounds/defaults.json` 与 `grounds eval run` 高层便捷封装。
- **暂不做 / 非目标边界**：不做通用日常开发 Coding Agent；不自建云端多租户编排或线上观测平台；暂不做开放式任务类型插件与跨 Sandbox 借用运行资源。

## 10. 决策演进与受影响的旧决策

| 旧决策 | 当前处理 |
| --- | --- |
| D34、D37 | 环境实例并入 Sandbox：互斥由 Sandbox 的占用租约保证，暂停事实由 Sandbox 记录 |
| D41、D43 | 交付来源形成 `tool` / `contract` / `external` / `caller` 的 Manifest；每个 TaskRun 只有一份 Manifest；`working` 增加 `final-message` 零 Git 捕获（0006） |
| D56 | Agent 名额按数据根统一计数（默认 20）；测试命令评分不占 Agent 名额 |
| D68 | 确定最小 Provider 能力集合（恢复、可核实停止、事件与用量覆盖），通用协商矩阵延期（D148、0006） |
| D69、D70、D71 | 日常开发并列支持容器托管与外部会话协作；托管 Provider 已实现 `claude-code` / `codex` / `pi` 命令行适配器，Pi Durable 保持后续可选；D70、D71 仅在接入 Durable 时适用 |
| D72 | 存储接口严格解耦，SQLite / PostgreSQL / MySQL 三后端 DDL 与适配器并存，但迭代与体验以本地 SQLite 零配置优先（0003、0007） |
| D79 | 解释为“实验不接受临时覆盖环境，但在 `ExperimentPlan` 创建时冻结自动解析出的环境表” |
| D80、D82、D83、D100、D117 | Judge 为评价者 `AgentExecution`（含内置 Pi Judge 边界，0006）；任务类型降为 `TaskRevision.kind` + schema 版本 |
| D87、D94、D95、D97、D98、D112、D116、D117、D123、D125–D127、D129 | TaskRun 固定五态、至多一个 worker，继续修改走 refinement；Verification 并入 Grading（D140） |
| D7、D49、D50、D52、D60–D66 | `EvalRun` 改为 `ExperimentRun` 内不可变成员，采用、补评、指标、隔离披露与完整性按查询得出（D140、0006） |
| D102 | `failed` 表示“本轮不再继续”，失败类别为 `agent-output`、`agent-execution`、`infrastructure` |
| D103、D104、D110、D115 | 统一为 `gate` `GradingRecord`；“全部条件必须满足”作为验收结论 `accepted` 的规则 |
| D109、D119–D121、D125、D127、D133、D146 | 环境定义扩展为 `grounds.oci/v1`、`grounds.host/v1` 与兼容保留的 `grounds.devcontainer/v1`；资源由 `SandboxRuntimeV2` + `RuntimeRouter` 统一编排（0004、0005、0007） |
| D138–D140（`CommandRun` / `Operation`） | 由 D143 取代：`AgentExecution` 聚合 + `GradingRecord` 内部命令步骤，共用 Sandbox 占用者契约 |
| D149 | 废止旧数据迁移，旧 `DevRun` / `Verification` 路径直接退役 |

其余未列出的已确认决策不变。

## 11. 留给后续设计与实现的事项

以下事项不改变上述核心业务不变量，由对应模块的增量设计与实现细化：

- 本地 Web 工作台（`grounds ui`）的信息架构、多容器并发看板、交互式终端桥接与验收裁决视图。
- CLI 交互式 PTY 入口（`grounds work shell`）与 `steer` 自动拉起续跑作业。
- Linux KVM 上 Microsandbox 全套契约测试与 MySQL / PostgreSQL 实机回归验证。
- 旧 `grounds.devcontainer/v1` 适配器从 legacy 分散端口向 `SandboxRuntimeV2` 收口或退役。
- 项目级默认配置（`.grounds/defaults.json`）与 `grounds eval run` 高层快捷封装。

## 12. 迁移原则

> **已废止（D149）：** 项目没有需要迁移的外部历史用户数据，不实施旧表迁移；旧版 `Requirement`、`Issue`、`DevRun`、`Candidate`、`Verification` 路径已直接退役（见 [架构文档](../architecture.md#legacy-retirement)）。
