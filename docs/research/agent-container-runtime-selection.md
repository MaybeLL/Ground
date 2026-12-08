# 本地 Agent 容器与沙箱技术选型调研

日期：2026-12-04（2026-12-06 补充 `SIGKILL` 崩溃恢复、HTTPS TLS 凭据替换与真实 Pi Agent 实测）。状态：公开一手资料调研 + macOS Apple Silicon 本机对比与深度实测；已支撑 [决策 0005：统一沙箱运行时选型](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md) 与 [SandboxRuntime v2 方案](../td/sandbox-runtime-v2.md)，本文作为选型依据与实测证据留存。依据 [项目愿景第二版](../vision.md)。

## 1. 选型目标与评估标准

根据 [愿景第二版](../vision.md)，Grounds 需要用同一套底层沙箱抽象同时支撑**日常多 Agent 容器化开发**与**代码/通用任务对照评测**。由此推导出 7 条评估维度：

1. **本地低摩擦与跨平台**：支持 macOS（Apple Silicon）与 Linux（x64/arm64）；尽量减少额外守护进程、额外语言栈或账号登录门槛。
2. **隔离强度**：Agent 常以高自主权限运行并执行任意命令，硬件级 microVM 隔离明显优于共享宿主机内核的普通容器。
3. **默认自主执行 + 兜底可控介入**：既要支持无界面命令执行与流式日志采集，也要支持按需 PTY 交互介入（CLI attach 与本地 Web UI `grounds ui` 终端桥接）。
4. **通用任务与文件系统语义**：兼顾代码目录挂载（bind mount）与非 Git 通用任务的输入/产物读写、只读材料隔离（防止评测者或被测者篡改参考材料）。
5. **凭据保护与网络出口控制**：API Key / Token 尽量不以明文落入不可信执行环境，评测模式需支持网络出口白名单或断网控制。
6. **所有权边界清晰**：底层工具应作为 Grounds `SandboxRuntime` 端口下的基础设施，不得反向接管 Git 分支、工作区或交付冻结流程。
7. **开源许可与可维护性**：需与 MIT 许可的 Grounds 兼容（优先 Apache-2.0 / MIT），同时正视 2026 年新兴 microVM 项目仍处 pre-1.0 的成熟度风险。

## 2. 2026 年主流开源与本地 Agent 容器方案全景

2026 年开源 Agent 沙箱领域最明显的技术转向是：**从“共享宿主机内核的普通 Docker 容器”全面转向“轻量级硬件隔离 microVM（KVM / Apple Hypervisor.framework / libkrun）+ 宿主机侧凭据代理”**，并且出现了“嵌入式、无需常驻守护进程、直接通过 npm/PyPI 集成”的新一代本地运行时。

| 项目 | 仓库 / 官方入口 | 开源许可 | 隔离机制 | 平台支持 | TS/Node 集成方式 | 本地运行依赖 | 交互式 PTY | 快照 / 分叉 | 凭据代理 / 出口控制 | 成熟度（2026-12） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **BoxLite** | [boxlite-ai/boxlite](https://github.com/boxlite-ai/boxlite) | Apache-2.0 | 硬件 microVM（Linux KVM / macOS Hypervisor.framework） | macOS、Linux、WSL2 | 原生 npm 包 [`@boxlite-ai/boxlite`](https://www.npmjs.com/package/@boxlite-ai/boxlite)（预编译 N-API） | **无守护进程**，嵌入式库；需硬件虚拟化 | 原生支持（含动态 resize） | 支持持久化、检查点、回滚与并行分叉 | 支持动态密钥注入、域名白名单（`NetworkSpec`）或断网 | Pre-1.0（`v0.10.x`），~3k+ stars，迭代快 |
| **Microsandbox** | [superradcompany/microsandbox](https://github.com/superradcompany/microsandbox) | Apache-2.0 | 硬件 microVM（`libkrun`） | macOS (Apple Silicon)、Linux (KVM)、Win (预览) | 原生 npm 包 [`microsandbox`](https://www.npmjs.com/package/microsandbox)（Node 22+，预编译原生包） | **v0.8 起无守护进程**，内嵌二进制与绑定；需硬件虚拟化 | 支持流式交互与 shell | 支持快照；支持 microVM 内嵌套 Docker | **宿主机 TLS/SNI 边界占位符替换**（真实密钥不进 guest） | Beta / Pre-1.0（`v0.8.x`），活跃迭代 |
| **OpenSandbox** | [opensandbox-group/OpenSandbox](https://github.com/opensandbox-group/OpenSandbox) | Apache-2.0 | 本地为 Docker 共享内核；K8s 可接 Firecracker/Kata/gVisor | macOS、Linux（依赖 Docker / K8s） | 官方 TS SDK `@alibaba-group/opensandbox` | **需启动 Python `opensandbox-server` + Docker** | 容器内注入 Go `execd`，提供 `/pty` WebSocket | K8s/Firecracker 路径支持暂停与恢复 | 有 Credential Vault（egress sidecar，本地需 `dns+nft`） | 高关注（17k+ stars，AAIF），偏平台化 |
| **OpenShell** | [ai-openshell/openshell](https://github.com/ai-openshell/openshell)（原 NVIDIA/OpenShell） | Apache-2.0 | Docker / Podman / MicroVM + Landlock / seccomp / OPA | Linux、macOS (Apple Silicon)、WSL2 (实验) | `@ai-openshell/sdk` / CLI | 需独立安装并运行本地 Gateway + 容器/VM 驱动 | 支持交互式 sandbox CLI | 侧重策略治理与隔离，不以快照分叉为卖点 | 强零信任出站代理、默认禁用直连、形式化策略校验 | CNCF Sandbox，偏企业安全治理 |
| **Docker Sandboxes (`sbx`)** | [docs.docker.com/ai/sandboxes](https://docs.docker.com/ai/sandboxes/) / [docker/sbx-releases](https://github.com/docker/sbx-releases) | **非完全开源**（本地免费，含云付费） | 硬件 microVM（`libkrun`）+ 私有 Docker daemon | macOS (Apple Silicon)、Ubuntu 24.04+ (KVM)、Win 11 | CLI (`sbx`) / API | 独立 `sandboxd`，**强制 `sbx login` 登录 Docker 账号** | 原生面向交互式 Agent CLI | 沙箱级持久化 | `sbx secret set` 宿主机代理 + 网络预设策略 | 较成熟（`v0.55.x`），但存在厂商绑定 |
| **Apple `container`** | [apple/container](https://github.com/apple/container) | Apache-2.0 | 硬件 microVM（Apple `Virtualization.framework`，每容器独立 VM） | **仅 macOS Apple Silicon**（macOS 26 / Sequoia+） | 类 Docker CLI（`container run/exec/build`） | macOS 原生框架，无需 Docker Desktop | 支持 `container exec` | 无跨平台通用快照 API | 依赖常规容器网络与挂载控制 | **v1.0.0 稳定版**（2026-06 发布），但仅限 macOS |
| **Docker / Podman + `devcontainers/cli`** | Grounds v0.3.0 现有路径 | Apache-2.0 / MIT 生态 | 共享宿主机内核（namespace + cgroups） | 全平台（**含无 KVM 的 Linux CI 与云主机**） | Docker CLI + `@devcontainers/cli` | 需安装 Docker / OrbStack / Colima / Podman | 原生 `docker exec -it` | 依赖镜像层与提交，无毫秒级内存分叉 | 需自行配代理或 `--network=none` | **最成熟稳定**，仓库已有 `.devcontainer` 生态 |
| **Dagger `container-use`** | [dagger/container-use](https://github.com/dagger/container-use) | Apache-2.0 | Dagger 容器 + Git worktree | macOS、Linux | MCP Server + CLI | 需 Docker / Dagger 引擎 | 支持终端查看与接管 | 基于容器层与 Git 分支 | 常规容器隔离 | 较活跃，但**强接管 Git 分支/worktree** |

## 3. 重点候选逐项分析

### 3.1 第一梯队（最贴合 Grounds v2 本地主力方向）：BoxLite 与 Microsandbox

这两个项目代表了 2026 年最适合嵌入本地 TypeScript 工具链的 **“SQLite 式无守护进程 microVM 运行时”**：

- **共同优势**：
  - **零额外后台服务**：用户不需要先装 Docker Desktop、不需要再起一个 Python server、也不需要登录任何云账号；直接通过预编译的 npm 原生依赖即可在本地拉起标准 OCI 镜像的硬件隔离 microVM。
  - **真正契合多 Agent 并发与评测**：每个 Agent 独占 guest 内核与文件系统；几十毫秒冷启动叠加快照/分叉能力，对 Grounds 既有的“精化开新轮”和“同一评测集跑多组对比实验”有极大加速与复现价值。
  - **许可证干净**：均为 Apache-2.0，且原生支持 macOS Apple Silicon 和 Linux KVM。
- **两者关键差异**：
  - **BoxLite（`@boxlite-ai/boxlite`）**在 **人机交互与工作台集成** 上更直接：官方文档明确提供带动态 resize 的交互式 PTY（可直接桥接到 `grounds ui` 的 WebSocket 终端用于兜底介入）、简洁的读写/只读卷挂载元组、域名白名单 `NetworkSpec` 以及检查点/回滚/分叉能力。
  - **Microsandbox（`microsandbox` v0.8）**在 **安全边界深度** 上更突出：其宿主机 TLS/SNI 边界占位符替换（Unexploitable Secrets）可以让真实 LLM API Key 与 Git Token 完全不进入 guest 内存；同时基于 `libkrun` 支持在 microVM 内安全运行嵌套 Docker（适合需要 `docker build` 的工程项目）。
- **共同短板（必须正视）**：
  1. **均处 Pre-1.0 阶段**（BoxLite `v0.10.x`、Microsandbox `v0.8.x`）：API、快照格式和宿主机挂载边界（如文件权限、多架构镜像摘要）仍可能随小版本变动。
  2. **依赖硬件虚拟化（Linux 必须有 KVM）**：在普通不支持嵌套虚拟化的云主机或免费 CI Runner 中无法运行，必须保留普通容器驱动兜底。
  3. **不原生解析 `devcontainer.json`**：若项目仓库依赖 devcontainer features，需要通过预构建 OCI 镜像或继续由 Docker + `devcontainers/cli` 路径承接。

### 3.2 不推荐作为默认本地底座，但可作为特定场景扩展的项目

- **OpenSandbox（`opensandbox-group/OpenSandbox`）**：
  - 虽然生态声量最大（17k+ stars、AAIF 托管、官方 TS SDK 成熟、内置 `execd` `/pty` 与 Credential Vault），但其**本地模式架构偏重**：必须运行独立的 Python `opensandbox-server` 且底层仍依赖本地 Docker（共享宿主机内核），Credential Vault 在本地 Docker 模式下还强依赖 `dns+nft` 旁路并容易与本机 VPN/公司代理冲突。
  - **定位建议**：不适合作为 Grounds 的默认单机引擎；但未来如果团队要把 Grounds 批量评测扩展到**共享 Kubernetes / Firecracker 集群**，OpenSandbox 是非常有价值的远程 `SandboxRuntime` 适配目标。
- **OpenShell（`ai-openshell/openshell`）**：
  - 零信任安全能力极强（默认断直连、Landlock/seccomp/OPA 策略与形式化校验），但需要独立安装并维护 Gateway 与策略体系，对个人开发者本地工作台而言运维心智过重。适合作为安全设计参考或后期企业合规驱动。
- **Apple `container`（`apple/container` v1.0.0）**：
  - 2026-06 已发 v1.0.0 稳定版，Apache-2.0，在 Apple Silicon 上把每个 OCI 容器跑在独立 `Virtualization.framework` microVM 里，体验非常干净。但**仅支持 macOS**，无法承担跨平台主底座；后续可作为 macOS 上替代 Docker Desktop 的轻量 OCI CLI 后端（改极少量命令封装即可兼容）。

### 3.3 明确排除的方案

- **Docker Sandboxes（`sbx`）**：强制要求 `sbx login` 登录 Docker 账号且核心实现非完全开源，违背 Grounds 本地优先、零账号绑定与开放可复现原则。
- **Dagger `container-use`**：强行接管 Git 分支与 worktree 生命周期且以 MCP 工具自管理为核心，与 Grounds 自己掌握任务契约、冻结交付、非 Git 通用任务与独立验收的边界直接冲突。
- **E2B（`e2b-dev/e2b`）**：核心定位仍是云端 Firecracker 平台，本地自托管需依赖 Docker Compose / Firecracker 环境，与轻量化本地工作台目标不匹配（仅在需要云端批量评测时作为远端可选后端考虑）。

## 4. 面向 Grounds v2 的推荐架构与选型策略

综合 [愿景第二版](../vision.md)（容器为主路径、两端参与为主 + 兜底可控介入、代码与通用评测并重、本地低摩擦）和 2026 年生态成熟度，**不建议把整个项目单点押注在任何一个 pre-1.0 运行时上，也不建议只停留在共享内核的普通 Docker**。

推荐采用 **「统一 `SandboxRuntime` 端口 + 双驱动分层」** 策略：

### 4.1 先固定 Grounds 自己的 `SandboxRuntime` 端口边界
保持现有六边形架构（`typescript/src/work/ports/`），将沙箱能力收敛为最小稳定接口，避免业务层被任何第三方 SDK 绑定：
- 生命周期：`create` / `start` / `stop` / `destroy` / `inspect`（含归属标签与崩溃后核对）
- 执行与介入：`exec`（无界面流式采集 stdout/stderr/exitCode）+ `openPty`（按需交互式 PTY，含 resize，供 CLI attach 与 `grounds ui` WebSocket 终端复用）
- 通用文件与工作区：`mount`（支持 `ro`/`rw`，兼顾代码 worktree 与只读评测材料）+ `copyIn` / `copyOut`（支撑非 Git 通用任务制品冻结）
- 隔离与凭据声明：网络模式（默认 / 域名白名单 / 断网）、密钥注入方式（环境变量或宿主机代理）、显式能力声明（`hardwareIsolation`、`supportsSnapshot`、`supportsDevcontainer`、`supportsNestedDocker`）

### 4.2 双驱动分层落地路线（按第 6 节本机实测更新）
1. **新一代本地主力 microVM 驱动首选：Microsandbox（`microsandbox` v0.8.x）**
   - 实测在 macOS Apple Silicon 上热启动仅 **~350ms**（比 BoxLite 快约 10 倍），活体并行 `forkMany` 无需停机，且其原生的 **`Job` / `JobAttachment`（含 `runtimeBootId`、`lost` 状态、游标落盘日志、只读观察者与 `attach`/`detach` 不杀进程）**、宿主机侧 TLS 凭据占位符替换和 `fs()` 文件读写，与 Grounds v2 的“两端参与为主 + 兜底介入留痕 + 通用评测”高度契合。
2. **生产级稳定兜底与 `.devcontainer` 兼容驱动：保留并补齐交互 PTY 的 Docker / OCI（+ `devcontainers/cli`）**
   - 承接无 KVM 的环境（常规 Linux CI、普通云主机）、已有 `.devcontainer.json` 配置的团队仓库，以及作为 `v0.8.x` pre-1.0 microVM 运行时的稳定回退底座。
3. **可选扩展驱动（按需接入）**
   - **BoxLite（`@boxlite-ai/boxlite`）**：同样 5/5 实测通过且自带 `BrowserBox` / `ComputerBox` 扩展形态，未来若涉及浏览器/桌面类通用 Agent 评测，可在同一 `SandboxRuntime` 端口下按需接入。
   - **OpenSandbox（K8s/Firecracker）或 E2B**：未来团队需要大规模云端/集群评测并发时作为远端后端扩展。

## 5. 本机真机对比实测记录（2026-12-04）

### 5.1 测试环境与方法
- **宿主机**：macOS 15.6.1（Sequoia），Apple Silicon（`arm64` / `ARM64_T6000`），Node.js `v22.16.0` / npm `10.9.2`。
- **被测版本**：`@boxlite-ai/boxlite@0.16.1`（含 `@boxlite-ai/boxlite-darwin-arm64` 113 MB）与 `microsandbox@0.8.4`（含 `@superradcompany/microsandbox-darwin-arm64` 103 MB），均通过公开 npm 源（`--registry https://registry.npmjs.org/`）零编译安装，无 Docker Desktop 或额外常驻守护进程参与。
- **镜像与用例**：统一使用 `alpine:latest`（1 vCPU / 256 MiB），在临时目录中逐项实测 5 个 Grounds 核心场景：① 冷/热启动与 guest 内核核验；② RW 目录挂载、RO 隐藏评测材料防篡改与非 Git 文件读写；③ 断网离线模式与宿主机侧 Secret 占位符防泄漏；④ 交互式 PTY + 动态 resize + 后台运行/介入附着；⑤ 快照/并行分叉隔离与清理零残留。

### 5.2 实测结果对比

| 实测维度 | Microsandbox `0.8.4` | BoxLite `0.16.1` | 观察与结论 |
| --- | --- | --- | --- |
| 零编译安装与原生包体积 | **PASS**（原生包 103 MB） | **PASS**（原生包 113 MB） | 两者均为零编译预编译 N-API，无需 Docker/守护进程 |
| 首次冷拉取 + 启动 + 执行 | **10.05 s**（缓存后首启 613 ms） | **10.10 s** | 网络拉取时间相近 |
| **热启动 + 执行命令** | **345–366 ms** | **3,364–3,530 ms** | **Microsandbox 快约 10 倍**（BoxLite 实测远慢于宣传的 sub-50ms） |
| Guest 内核（硬件 microVM） | `Linux 6.12.118 aarch64` | `Linux 6.12.87 aarch64` | 均为独立 Linux guest 内核的硬件隔离 microVM |
| RW/RO 挂载隔离 + 非 Git 读写 | **PASS（461 ms）**；RO 写入返回 `Read-only file system`；`sb.fs()` 直接读写制品 | **PASS（3,425 ms）**；RO 写入返回 `Read-only file system`；`copyIn`/`copyOut` 正常 | Microsandbox 更快，且 `fs()` 避开了 BoxLite `copyIn/Out` 禁止触碰挂载目录的限制 |
| 断网离线 + Secret 防泄漏 | **PASS（6,208 ms）**；断网生效；`secretEnv` 自动生成 `$MSB_*`，guest `env` 无明文密钥 | **PASS（12,559 ms）**；断网生效；`secrets` `{value}` 模板生效，guest `env` 无明文密钥 | 均通过；Microsandbox 额外支持按 header 字段白名单/query/body 与 TLS 身份校验 |
| **自主后台执行 + 兜底 PTY 介入 + 动态 resize** | **PASS（874 ms）**：`execStreamWith(tty)` 与 **`execDetachedWith` → `Job.attach()` → `resize(42,132)` → `detach()`** 全通；`JobInfo` 带 `runtimeBootId` 与显式 `lost` 状态，落盘游标 `logs()` 共 32 条 | **PASS（3,708 ms）**：`exec(..., tty: true)` + `resizeTty(42,132)` + `executions().list()` 全部通过 | **Microsandbox 的 `Job` / `JobAttachment`（含只读观察者与 `detach` 不杀进程）显著更契合 Grounds v2** |
| **并行评测分叉与状态隔离** | **PASS（整轮 1,411–1,632 ms）**：运行中直接 **`forkMany` 2 个子实例耗时 623–756 ms**，双方继承基座文件且互不污染 | **PASS（整轮 4,221 ms）**：`snapshot.create` 88 ms + 停机 + 并行 `cloneBox` x2 耗时 26 ms，但两子实例启动后整轮需 4.2 s | **Microsandbox 活体 `forkMany` 端到端快约 2.7 倍，且无需停机** |
| 清理后残留实例 | **0** | **0** | 两者清理均干净 |

### 5.3 实测中发现的边界与踩坑点
- **Microsandbox `0.8.4`**：
  1. **bind mount 符号链接防护**：macOS 的 `/var/...` 经过 `/var -> /private/var` 符号链接时会被默认拒绝（报 `goes through symlink /var`），接入层必须在传入宿主路径前统一 `realpathSync` 解析规范路径（这是一项有益的安全防护）。
  2. **流式 `execStream` 与 `wait()` 的调用顺序**：使用 `for await (const ev of handle)` 消费流时，不要并发调用 `handle.wait()`，否则会竞争消费底层事件流导致尾部输出截断；应先消费完流事件（含 `ev.kind === 'exited'`）再调用 `handle.wait()`，或优先使用持久化 `execDetached` + `Job` 接口。
  3. **无界面作业必须显式配置 `.stdinNull()`**（2026-12-06 实测踩坑）：`execDetached` 默认保持 stdin 管道打开，非交互 Agent（如 `pi --print`）会持续等待 stdin EOF 而挂起；对非交互作业必须显式调用 `.stdinNull()`。
  4. **尚未在本轮实测的项**：Linux KVM 宿主机实测、真实外部商业 Agent（Claude Code / Codex）带线上模型 API 的端到端实测、以及与 Docker 驱动共跑完整 `SandboxRuntime` 端口契约测试。
- **BoxLite `0.16.1`**：
  1. **单次启动开销偏高**：本机实测每次创建并执行均需 ~3.4–3.5s，高频短任务或批量小评测场景下吞吐明显低于 Microsandbox。
  2. **Secret 模板语法**：`Secret.headers` 模板必须严格包含一个 `{value}` 占位符。
  3. **`copyIn`/`copyOut` 限制**：官方契约禁止向挂载目录（如 `/tmp` 或 volume 路径）直接复制，需要目标落在普通容器路径上。

### 5.4 Microsandbox 深度可靠性实测（2026-12-06，macOS Apple Silicon）

针对 [SandboxRuntime v2 方案](../td/sandbox-runtime-v2.md) 与选型阶段列出的关键未知风险，在同机对 `microsandbox@0.8.4` 补充了 3 组专项实测：

| 专项实测 | 实测设计 | 实测结果 | 关键工程发现 |
| --- | --- | --- | --- |
| **A. 宿主机进程 `SIGKILL` 恢复与孤儿清理** | 子进程启动 `detached(true)` Microsandbox + 长运行 `execDetached` 作业后，直接 `SIGKILL` 杀掉子进程；新进程 `Sandbox.get()` 重连并只读 `attachWith(readOnly(true))`，随后 `kill()` + `destroy()` | **PASS**：重连后 `status: "running"`、`job.state: "running"`、`runtimeBootId` 一致、落盘日志 6 条不丢、只读实时收到 `TICK_1`；销毁后宿主机 `ps` 残留 0 进程、沙箱列表 0 残留 | 宿主机 CLI/Web 崩溃不会丢失正在运行的容器任务，重启后可可靠核对与续接 |
| **B. microVM 进程 `SIGKILL` 如实判失** | 直接 `SIGKILL` 杀掉宿主机上的 `msb machine` 进程，随后新句柄核对沙箱与作业状态并 `Sandbox.remove()` | **PASS**：沙箱状态如实回报 **`"crashed"`**，作业状态如实回报 **`"lost"`**（`exitCode: null`），不误报 `running` 或 `exited(0)`；`remove` 后宿主机残留 0 进程 | 严格满足愿景“失败、未知、中断不得记成成功”的证据原则 |
| **C. 端到端 HTTPS TLS 凭据替换与防外泄** | `node:22-alpine` 沙箱配置合成密钥（仅允许 `postman-echo.com`，仅替换 `authorization` header，开启 `requireTlsIdentity(true)`）；guest 内用默认 `node` `fetch()` 分别请求允许域名与禁止域名 `httpbin.org` | **PASS**：guest `env` 仅见 `$MSB_TEST_API_KEY`；默认 `fetch()` 请求 `postman-echo.com` 返回 `200`，`authorization` 被透明替换为真实密钥而 `x-probe-reflect` 保持占位符；向 `httpbin.org` 外泄被直接拦截返回 **`403`（`secret_policy_denied`）** | Microsandbox 自动注入 `NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem`、`SSL_CERT_FILE`、`CURL_CA_BUNDLE`、`REQUESTS_CA_BUNDLE`，Node/Rust/Python 均零配置信任 TLS 代理 |
| **D. 真实 Pi Agent CLI `1.1.0` 闭环执行** | `node:22-alpine` 只读挂载本机 `@earendil-works/pi-coding-agent` (`1.1.0`)、读写挂载 `/workspace`、只读挂载 `/grounds-grader`，以 `execDetachedWith(...stdinNull())` 运行 `pi --print --mode json` 连接本地确定性 OpenAI-completions SSE 模拟端点完成两轮工具调用 | **PASS（启动 550 ms，两轮工具调用 499 ms，`exitCode: 0`）**：产出 26 条结构化 JSONL 轨迹事件（含 `tool_execution_start`/`end`、`agent_settled`）及 1 个 session 文件，真实 `write` 工具写入 `/workspace/result.txt` 并在宿主机读回一致 | 验证了内置 Pi Agent Judge/Worker 在 Linux arm64 microVM 内的零编译高吞吐可行性；同时暴露出非交互作业必须显式设置 `.stdinNull()` 的关键约束 |

### 5.5 选型结论
结合两轮真机实测数据，**确认将 `Microsandbox`（`microsandbox` v0.8.x）作为 Grounds v2 本地容器/microVM 驱动的首选实现，同时保留现有 `Docker / devcontainer` 作为无 KVM 环境与 `.devcontainer.json` 仓库的稳定兜底驱动**，两者统一收敛在 `SandboxRuntime` 端口之下。

