# 0004 本地容器与沙箱运行时选型：Microsandbox 首选与 Docker 兜底双驱动

- 状态：已接受（选型方向与端口边界已确认；适配器实现与跨平台验证待实施）
- 日期：2026-12-06
- 范围：确立 Grounds v2 底层容器/沙箱运行时的选型策略、统一 `SandboxRuntime` 端口演进边界、兜底介入留痕语义，以及正式接入前的验证关卡。
- 关联文档：[项目愿景与核心原则](../vision.md)、[0003 决策记录](0003-vision-v2-restart.md)、[本地 Agent 容器与沙箱技术选型调研](../research/agent-container-runtime-selection.md)、[现有沙箱端口定义](../../typescript/src/work/ports/sandbox-runtime.ts)、[现有托管进程端口定义](../../typescript/src/work/ports/managed-process.ts)。

## 1. 背景

[愿景第二版](../vision.md) 将“每个 Agent 运行在独立的本地容器里”确立为日常开发主路径，同时要求同一套内核支撑代码与非代码通用 Agent 评测、两端参与为主加兜底可控介入、本地低摩擦运行。

v0.3.0 的托管沙箱路径基于 Docker + `devcontainers/cli`（见 `typescript/src/work/adapters/devcontainer/`），存在四处与 v2 愿景的差距：
1. 强依赖宿主机安装并运行 Docker Desktop / Docker Engine，且共享宿主机内核；
2. 托管执行仅为无界面一次性进程，缺乏原生可附着/脱离（`attach`/`detach`）且不中断任务的兜底介入机制；
3. `RuntimeLocation`（`daemonId`）与 `RuntimeWorkspace`（`configPath` / devcontainer）隐含 Docker 与 devcontainer 假设；
4. 缺少宿主机侧凭据占位符替换与毫秒级并行分叉能力（对批量评测与多轮精化非常关键）。

2026-12-04 完成了 8 个主流开源与本地 Agent 沙箱方案的调研，并在本机（macOS 15.6.1 / Apple Silicon / Node v22.16.0）对第一梯队的 **Microsandbox `0.8.4`** 与 **BoxLite `0.16.1`** 进行了同口径 5 项对比实测（详见 [选型调研报告](../research/agent-container-runtime-selection.md#5-本机真机对比实测记录2026-12-04)）。

## 2. 决定

采用 **「统一 `SandboxRuntime` 端口 + 双驱动分层」** 策略：

### 2.1 首选本地 microVM 驱动：`Microsandbox`（`microsandbox` v0.8.x，Apache-2.0）
作为 Grounds v2 在支持硬件虚拟化的本地开发机（macOS Apple Silicon、Linux KVM）上的**默认推荐运行时**：
- **无守护进程、零 Docker 门槛**：通过预编译 npm 原生包嵌入，无需单独安装 Docker Desktop 或常驻服务端，无需账号登录。
- **硬件级 microVM 隔离（`libkrun`）与高性能**：本机实测热启动 + 执行仅 **345–366 ms**（比 BoxLite 快约 10 倍），活体并行 `forkMany` 2 个子实例仅 **623–756 ms** 且无需停机。
- **原生契合 Grounds v2 的作业与介入模型**：`execDetached` + `Job` + `JobAttachment` 提供带 `runtimeBootId` 与显式 `lost` 状态的后台作业、落盘游标式 `logs()`/`followLogs()`、只读观察者（供 `grounds ui` 实时查看）以及可动态 `resize` 且 `detach()` 不杀进程的兜底交互接管。
- **凭据安全与通用文件原语**：支持宿主机侧 TLS/SNI 边界 Secret 占位符替换（真实密钥不进入 guest 内存）、断网与网络策略、只读 bind mount 隔离与符号链接穿越防护，以及面向非 Git 通用任务的 `fs()` 直接读写。

### 2.2 稳定兜底与 `.devcontainer.json` 兼容驱动：保留并升级 `Docker / OCI`（+ `devcontainers/cli`）
继续保留并维护现有 Docker / devcontainer 驱动，承接以下场景：
- 无 KVM 硬件虚拟化的环境（常规 Linux CI、不支持嵌套虚拟化的云主机、Intel Mac）；
- 已维护 `.devcontainer/devcontainer.json` 及 devcontainer features 的代码仓库；
- 作为 Microsandbox `v0.8.x`（pre-1.0）出现平台兼容性或回归问题时的生产级稳定回退方案。

### 2.3 轻量宿主机降级保持显式标注
无 Docker 且无硬件虚拟化时，仍保留轻量宿主机模式作为可选降级；系统须如实标注隔离边界差异（协作式隔离，非硬件沙箱），不得静默降级。

### 2.4 `SandboxRuntime` 端口边界与能力声明演进原则
后续重构 [sandbox-runtime.ts](../../typescript/src/work/ports/sandbox-runtime.ts) 与 [managed-process.ts](../../typescript/src/work/ports/managed-process.ts) 时，遵循以下约束：
1. **去掉隐式 Docker 假设**：`RuntimeLocation` 泛化为运行时后端标识与宿主机/启动身份（不假设所有后端都有 Docker `daemonId`）；环境描述同时支持直接 OCI 镜像规范与可选的 `devcontainer.json` 配置。
2. **显式能力声明**：每个驱动必须声明其能力集（`hardwareIsolation`、`supportsLiveFork`、`supportsSecretProxy`、`supportsDevcontainer`、`supportsDetachedJobAttach`），上层用例按能力分支而非按驱动名硬编码，不通过静默降级伪造支持。
3. **统一作业观测与兜底介入接口**：端口同时暴露无界面持久作业（启动、状态核对、游标日志流、停止/强杀）与按需交互附着（只读观察 / 写输入介入 + PTY resize + 脱离不杀进程），以同时服务 CLI 与本地 Web 工作台（`grounds ui`）。
4. **介入必留痕与评测禁用**：每次从“只读观察”升级为“交互写入介入”，必须由应用层在账本中显式记录人工介入事件（时间、操作者/入口、关联 run）；评测模式下应用层与端口层共同禁止写入式介入，保障对照公平。
5. **通用非 Git 文件原语**：除代码工作区读写挂载与评测材料只读挂载外，端口提供不依赖 Git 的输入写入与产物采集能力（Microsandbox 映射至 `fs()`/卷，Docker 映射至挂载或归档流）。
6. **路径规范化约束**：宿主机目录在进入 Microsandbox 驱动前必须统一执行规范路径解析（如 `realpathSync`），满足其反符号链接穿越检查且不改变逻辑归属校验。

## 3. 备选方案与取舍

| 备选方案 | 评估与放弃原因 |
| --- | --- |
| **BoxLite（`@boxlite-ai/boxlite`）作为首选** | 本机 5/5 实测通过、Apache-2.0、无守护进程且支持 `BrowserBox`/`ComputerBox`；但实测热启动约 3.4–3.5 s（慢于 Microsandbox 约 10 倍），缺少落盘游标日志与显式 `JobState("lost")`/只读观察者语义，`cloneBox` 需停机且重启较慢。保留为未来桌面/浏览器类通用评测的可选扩展驱动。 |
| **OpenSandbox（`opensandbox-group/OpenSandbox`）作为本地首选** | 社区生态强且支持 K8s/Firecracker，但本地模式需额外运行 Python `opensandbox-server` + 本地 Docker（仍共享宿主机内核），Credential Vault 本地配置重且易与 VPN/代理冲突，违背本地低摩擦原则。保留为未来团队集群/远程评测的可选后端。 |
| **OpenShell（`ai-openshell/openshell`）作为本地首选** | 零信任安全与策略校验强，但需独立维护 Gateway 与策略体系，对个人本地工作台运维负担过重。可作为网络/安全策略设计的参考。 |
| **Docker Sandboxes（`sbx`）** | 强制要求 `sbx login` 登录 Docker 账号且非完全开源，违背 Grounds 本地优先与 MIT 开源独立性。 |
| **Apple `container`（v1.0.0）作为唯一底座** | 质量高且 Apache-2.0，但仅支持 macOS Apple Silicon，无法覆盖 Linux。未来可作为 macOS 轻量 OCI 兜底选项。 |
| **Dagger `container-use`** | 强接管 Git 分支与 worktree 且以 MCP 自管理为核心，与 Grounds 的交付冻结、非 Git 通用任务与独立验收边界直接冲突。 |
| **仅保留 Docker / devcontainer** | 无法解决共享宿主机内核、强制安装 Docker Desktop、缺少毫秒级并行分叉与原生宿主机凭据代理等问题。 |

## 4. 影响与风险

### 4.1 正面影响
- 新用户在 macOS Apple Silicon 与 Linux KVM 机器上无需预先安装 Docker 即可使用硬件隔离的本地容器开发与评测。
- 批量评测与多轮精化可借助 `forkMany` 显著压缩环境准备时间。
- 未来 `grounds ui` 可直接消费统一的游标日志流与 `JobAttachment` PTY 通道，无需为 CLI 和 Web 维护两套终端桥接协议。

### 4.2 主要风险与应对
1. **Microsandbox 尚处 pre-1.0（`v0.8.x`）**：API、镜像摘要处理或磁盘存储格式可能随小版本变更。
   - **应对**：锁定精确依赖版本；将 Microsandbox 严格封装在单个适配器目录中，与 Docker 驱动共跑同一套 `SandboxRuntime` 端口契约测试；保留 Docker 驱动作为随时可切换的回退路径。
2. **原生二进制包体积（~103 MB / 平台）**：若把 `microsandbox` 直接作为 Grounds 主包的强制依赖，会显著拉高基础安装体积（尤其在仅用宿主机模式或无 KVM 的机器上）。
   - **应对**：实现时评估以 `optionalDependencies` 或按需插件/驱动包方式分发，避免破坏轻量安装体验。
3. **Microsandbox 流式与非交互 stdin 约束**：本机实测发现两处关键契约细节：① `execStream` 使用 `for await` 时不可与 `handle.wait()` 并发调用（会竞争消费流事件）；② `execDetached` 默认保持 stdin 管道打开，非交互 Agent（如 `pi --print`）未显式设置 `.stdinNull()` 会等待 stdin EOF 而挂起。
   - **应对**：适配器主路径优先采用 `execDetachedWith` + `Job` 接口，非交互作业强制显式 `.stdinNull()`；使用 `execStream` 时固定“先消费完事件流再 `wait()`”的封装并配回归测试。

## 5. 实现前的必过验证关卡

本决策目前处于“方向与端口边界已确认、待实现”阶段。2026-12-06 已在 macOS Apple Silicon 上补齐部分关键验证（详见 [选型调研第 5.4 节](../research/agent-container-runtime-selection.md#54-microsandbox-深度可靠性实测2026-12-06macos-apple-silicon)）。Microsandbox 驱动在合入主线并设为默认本地驱动前，各项关卡状态如下（未完成项不得跳过）：

1. **HTTPS TLS 边界凭据替换与防外泄（macOS 已验证）**：已在 `node:22-alpine` 实测默认 `node` `fetch()` 借自动注入的 `NODE_EXTRA_CA_CERTS` 完成允许域名 `Authorization` 头透明替换、非白名单 Header 保持占位符、向禁止域名外泄被 `403 secret_policy_denied` 拦截。**待补**：真实外部 Agent（Claude Code / Codex）对接真实模型 API 的线上冒烟实测。
2. **真实 Pi Agent 闭环执行（macOS 已验证）**：已在 `node:22-alpine` Microsandbox 内通过 `execDetachedWith(...stdinNull())` 跑通真实 `pi 1.1.0`（`--print --mode json`）两轮工具调用闭环（耗时 499 ms，26 条 JSONL 事件，宿主机读写挂载回传一致）。
3. **崩溃与孤儿清理（macOS 已验证）**：已实测宿主机 Worker 进程 `SIGKILL` 后 detached VM/Job 保持 `running` 且 `runtimeBootId` 一致、可只读重连并干净销毁零残留；直接 `SIGKILL` microVM 进程后如实回报 `status: "crashed"`、`job.state: "lost"` 且 `remove` 后零残留。**待补**：合入后纳入 Grounds 适配器的自动化恢复回归测试。
4. **Linux KVM 实测（待验证）**：在真实 Linux KVM 机器上复跑全套端口契约测试，确认与 macOS Apple Silicon 行为一致；在无 KVM 环境下确认清晰报错或按配置回退到 Docker 驱动，不静默降级。
5. **双驱动契约一致性（待实现与验证）**：Microsandbox 驱动与 Docker 驱动通过同一组 `SandboxRuntime` 端口契约测试（含 RW/RO 挂载、非 Git 制品读写、断网隔离、兜底 PTY 介入 + 留痕、评测模式禁止写入介入）。
