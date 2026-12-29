# 技术方案：默认本机数据根切换为 `~/grounds/`（并收敛容器暂存与运行目录）

- 状态：已实现并验证（Slice 1–3 均已落地，含 macOS 真实 Microsandbox 隔离 `HOME` 冒烟实证）
- 日期：2026-12-29
- 范围：将 Grounds 默认本机数据根从 `~/.grounds/` 直接切换为 `~/grounds/`，补齐 `--data-home` 子进程透传、全命令白名单与帮助可见性，建立统一的安全托管目录创建边界（兼容 macOS 系统别名且绝不静默跟随用户符号链接），并将容器挂载目录按生命周期收敛至 `workspaces/v2`、`cache/pi-judge` 与 `cache/pi-agent`。当前无外部存量用户，**直接切换、不保留任何旧目录兼容或自动迁移逻辑**。
- 关联文档：[项目愿景与核心原则](../vision.md)、[架构文档](../architecture.md)、[快速开始](../getting-started.md)、[0001 六边形核心与解耦存储](../decisions/0001-hexagonal-core-and-decoupled-storage.md)、[0005 SandboxRuntime v2 与不静默降级](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md)、[0009 幂等受理、取消确认停止与崩溃核对](../decisions/0009-crash-reconciliation-and-idempotent-admission.md)、[0010 废止旧数据迁移与独立 env 显式仓库授权](../decisions/0010-no-legacy-migration-and-standalone-env-grant.md)。

## 1. 背景与决策前提

1. **可见工作目录定位**：Grounds 不仅存放配置，还承载本地 SQLite 账本（`grounds.db`）、多轮工作树（`repositories/`）、工作区（`workspaces/`）与容器暂存目录，切换为可见的 `~/grounds/` 更便于直接定位、排查与管理。
2. **容器挂载目录按生命周期收敛**：
   - 托管工作区（`SandboxV2TaskRunner`）在 `retention: "keep"`（[task-execution.ts](../../typescript/src/work/application/task-execution.ts) 默认策略）下会持久化保留以支持 `grounds work shell` 与精化，属于**可保留工作区**而非可随意清空的缓存，收敛至 `dataLayout().workspaces` 下的 `v2/`（默认 `~/grounds/workspaces/v2/`）。
   - Pi Judge 盲验与 `-checks` 挂载树（`PiJudgeRunner`）以及 worker 容器脱敏 Pi 配置（`pi-container-support.ts` 的 `grounds-pi-agent-*`）均在单次执行结束后的 `finally` 中回收，属于**一次性容器暂存目录**，统一收敛至 `dataLayout().cache` 下的 `pi-judge/` 与 `pi-agent/`（默认 `~/grounds/cache/pi-judge/`、`~/grounds/cache/pi-agent/`）。
3. **零兼容直切（已确认）**：项目尚无外部存量用户，严格执行直接切换：
   - 不保留 `~/.grounds/` 自动读取回退；
   - 不增加旧目录探测提示或自动搬迁逻辑；
   - 不增加针对 `~/grounds/.git` 撞名的特殊防护分支。

## 2. 设计约束对齐

- **遵循 [0001](../decisions/0001-hexagonal-core-and-decoupled-storage.md)**：仅修改外围路径布局、适配器、驱动注入、CLI 入口与装配根，不触碰 `domain/` 纯逻辑。严格满足 [work-architecture.test.ts](../../typescript/test/work-architecture.test.ts) 的静态依赖约束：**`driver/` 层禁止直接导入 `src/` 顶层模块（如 `../../data-layout.js`、`../../runtime-files.js`）**，因此 `SandboxV2TaskRunner` 的工作区根目录必须经由 [composition.ts](../../typescript/src/work/composition.ts) 必填注入。
- **遵循 [0005](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md) 与 [0009](../decisions/0009-crash-reconciliation-and-idempotent-admission.md)**：保留显式挂载失败、不静默降级、既有 `keep` / `release` 与崩溃核对语义。
- **遵循 [0010](../decisions/0010-no-legacy-migration-and-standalone-env-grant.md)**：不引入历史目录迁移器或旧路径只读兼容层；保持 `directoryRegistry` 跨 `--data-home` 共享的本机用户级目录占用锁与凭据锁语义不变。
- **不打破任何既有约束**；无须新增单点 ADR。

## 3. 明确不变的边界（禁止误改）

以下路径属于**项目仓库内元目录、内部标记文件、宿主机短生命周期只读 scratch 或第三方工具目录**，本次改造**一律保持不变**：

| 类别 | 路径 / 规则 | 所在源码 |
| --- | --- | --- |
| 项目内环境声明目录 | `<repo>/.grounds/environments/*.yaml` | [env-definition.ts](../../typescript/src/env-definition.ts) |
| Git exclude 与私密路径守卫 | `/.grounds/*`、`isPrivateGroundsPath` | [grounds-exclude.ts](../../typescript/src/grounds-exclude.ts)、[development-branch.ts](../../typescript/src/development-branch.ts)、[env-seed.ts](../../typescript/src/env-seed.ts) |
| 内部标记与构建文件 | `.grounds-managed.json`、`.grounds-route.json`、`.grounds-build.Dockerfile`、`node_modules/.grounds-dev/` | [skill-installer.ts](../../typescript/src/skill-installer.ts)、[code-route-fence.ts](../../typescript/src/code-route-fence.ts)、[env-base.ts](../../typescript/src/env-base.ts) |
| 第三方工具默认路径 | `~/.pi/agent`、`~/.agents/skills`、`~/.npm-global/...` | [pi-container-support.ts](../../typescript/src/work/adapters/providers/pi-container-support.ts)、[skill-installer.ts](../../typescript/src/skill-installer.ts) |
| Pi Judge 纯宿主机临时 git scratch | `grounds-pi-judge-repo-*`、`grounds-pi-judge-mat-*`（不挂入容器，结束即删） | [pi-judge-runner.ts](../../typescript/src/work/adapters/providers/pi-judge-runner.ts) |
| 文档中规划的项目级默认配置 | `<repo>/.grounds/defaults.json` | [target-model.md](../concepts/target-model.md)、[runtime-cutover-and-schema3.md](runtime-cutover-and-schema3.md) |

## 4. 详细改动设计

### 4.1 统一数据根、共享注册表与帮助可见性

1. **[data-layout.ts](../../typescript/src/data-layout.ts)**：
   - `dataRoot()` 默认返回值由 `join(homedir(), ".grounds")` 改为 `join(homedir(), "grounds")`。
   - `dataLayout()` 中 `directoryRegistry` 由 `join(homedir(), ".grounds", "directory-registry")` 改为 `join(homedir(), "grounds", "directory-registry")`。
   - 保持 `withDataRoot` / `GROUNDS_DATA_HOME` / `--data-home` 优先级与 `verifiedDataPath()` 语义不变；保持 `directoryRegistry` 跨不同 `root` 共享同一本机用户的目录占用与凭据锁语义不变。
2. **[cli.ts](../../typescript/src/cli.ts)**：
   - 更新 `optionDocs["data-home"]` 默认路径文案：`(default ~/.grounds or $GROUNDS_DATA_HOME)` → `(default ~/grounds or $GROUNDS_DATA_HOME)`。
   - 在 `commandHelp()` 与 `formatCommandHelp()` 的通用选项输出中显式暴露 `--data-home`（如 `通用: --config PATH, --cwd DIR, --data-home DIR (default ~/grounds), --json` 并在 `commandHelp` 选项列表中按适用命令纳入），避免仅改 `optionDocs` 却在 `--help` 输出中不可见。

切换后默认目录结构如下：

```text
~/grounds/
├── config.yaml                  # 本机账本配置
├── grounds.db                   # 默认 SQLite 账本（含 work_artifacts 与 BlobStore 分片）
├── directory-registry/          # 本机用户级共享目录占用与凭据锁（不受 --data-home 隔离）
├── repositories/<repo-hash>/    # 外部/人工代码工作树 work/<runId>/worktree
├── workspaces/                  # 工作区目录（含可保留运行工作区，不可随意整目录清空）
│   ├── v2/                      # SandboxV2TaskRunner 托管工作区（release 时删除，keep 时保留）
│   ├── working/                 # 非代码工作区与只读参考资料
│   └── sandboxes/               # 旧版 devcontainer 兼容工作区
├── runtime/                     # 宿主机锁、managed-host、pi-judge-locks、env 运行态
└── cache/                       # 一次性容器暂存与缓存目录（执行结束即清理）
    ├── pi-judge/                # PiJudgeRunner 盲验 (judge-*) 与确定性检查 (checks-*) 挂载树
    └── pi-agent/                # worker 容器脱敏 PI_CODING_AGENT_DIR (grounds-pi-agent-*)
```

### 4.2 补齐 `--data-home` 子进程透传与全命令选项白名单

1. **[managed-host-client.ts](../../typescript/src/managed-host-client.ts)**（`launchManaged`）：
   - `entry === "job"` 保留全部 provider / Docker / 数据库环境变量，同时显式覆写 `GROUNDS_DATA_HOME` 为当前已解析的 `dataLayout().root`：
     ```ts
     const env = entry === "host"
       ? { PATH: process.env.PATH, GROUNDS_DATA_HOME: dataLayout().root }
       : { ...process.env, GROUNDS_DATA_HOME: dataLayout().root };
     ```
2. **补齐全部遗漏的 `--data-home` 选项白名单**：
   - [work-cli.ts](../../typescript/src/work/entry/work-cli.ts)：`work start-run` 的 `options` 数组补充 `"data-home"`。
   - [cli.ts](../../typescript/src/cli.ts)：`work host-capacity` 的白名单补充 `"data-home"`。
   - [env-cli.ts](../../typescript/src/env-cli.ts)：`ALLOWED_OPTIONS` 补充 `"data-home"`。

### 4.3 统一的托管目录规范化与安全创建边界（`canonicalizeManagedRoot` + `ensureManagedSubdir`）

为彻底消除 `mkdirSync` 绕过安全检查，以及 macOS `/tmp` → `/private/tmp`、`/var` → `/private/var` 别名导致 `privateDirectory()` 在调度器/锁/暂存路径上提前拒绝的问题，建立**单一共享边界**：

1. **纯前缀规范化函数 `canonicalizeManagedRoot(root: string): string`（置于 [data-layout.ts](../../typescript/src/data-layout.ts)）**：
   - 要求 `isAbsolute(root)`。
   - **仅允许已识别的 OS 系统级根别名**：当 `process.platform === "darwin"` 时，将开头的 `/tmp`（精确或 `/tmp/...`）重写为 `/private/tmp...`，将开头的 `/var`（精确或 `/var/...`）重写为 `/private/var...`。
   - **严禁对 `root` 本身或任意用户祖先目录调用 `realpathSync()`**：无论 `root` 尚不存在还是已存在，只要 `root` 本身或任意受管子目录是用户自建符号链接（例如 `~/grounds -> /other` 或 `~/grounds/cache -> /other`），后续 `privateDirectory()` 必会直接拒绝，绝不静默跟随重定向。
2. **统一安全子目录创建函数 `ensureManagedSubdir(root: string, ...segments: string[]): string`（置于 [runtime-files.ts](../../typescript/src/runtime-files.ts)）**：
   - 校验 `segments` 中每一段均为非空安全单段名（非 `.` / `..`、不含路径分隔符与 `\0`）。
   - 计算 `const target = join(canonicalizeManagedRoot(root), ...segments)`，并调用 `privateDirectory(target)` 逐层检查无 symlink、校验属主为当前用户、以 `0o700` 创建缺失目录并强制目标目录权限 `0o700`。
   - 对已存在和尚不存在的 `root` 行为完全一致；同时保持 `verifiedDataPath()` 既有语义不变。
3. **统一接入所有受管运行态与暂存目录调用点**：
   - [managed-host-client.ts](../../typescript/src/managed-host-client.ts)：`queueRoot()` 改为 `ensureManagedSubdir(dataLayout().root, "runtime", "managed-host")`。
   - [runtime-files.ts](../../typescript/src/runtime-files.ts)：`runtimeRoot()` 在走默认 `dataLayout().runtime` 时改为 `ensureManagedSubdir(dataLayout().root, "runtime", "env")`；显式 `GROUNDS_RUNTIME_HOME` 走 `privateDirectory(canonicalizeManagedRoot(envHome))`。
   - [pi-judge-runner.ts](../../typescript/src/work/adapters/providers/pi-judge-runner.ts)：
     - `tryAcquireLock()`：未传 `lockDir` 时改为 `ensureManagedSubdir(dataLayout().root, "runtime", "pi-judge-locks")`；显式传 `lockDir` 时走 `privateDirectory(canonicalizeManagedRoot(this.options.lockDir))`。
     - `stagingBaseDir()`：未传 `stagingDir` 时改为 `ensureManagedSubdir(dataLayout().root, "cache", "pi-judge")`；显式传 `stagingDir` 时走 `privateDirectory(canonicalizeManagedRoot(override))`。
   - [pi-container-support.ts](../../typescript/src/work/adapters/providers/pi-container-support.ts)：`prepareContainerPiSetup` 未传 `stagingDir` 时改为 `ensureManagedSubdir(dataLayout().root, "cache", "pi-agent")`；显式传 `stagingDir` 时走 `privateDirectory(canonicalizeManagedRoot(opts.stagingDir))`。
   - [composition.ts](../../typescript/src/work/composition.ts)：`v2Driver` 的 `workspaceStagingRoot` 注入为 `() => ensureManagedSubdir(dataLayout().root, "workspaces", "v2")`。

### 4.4 容器挂载目录按生命周期收敛与全量调用点清单

#### A. `SandboxV2TaskRunner`（`workspaces/v2`，必填注入）

- **[sandbox-v2-task-runner.ts](../../typescript/src/work/driver/sandbox-v2-task-runner.ts)**：
  - `SandboxV2TaskRunnerDeps` 新增必填回调 `readonly workspaceStagingRoot: () => string;`。
  - 删除原 `stagingRoot()` 平台分支与隐式 `tmpdir()` 回退；需要创建自有临时工作区时直接调用 `this.deps.workspaceStagingRoot()`。
  - 保留原有 `retention` 语义：`retention === "release"` 且 `ownsTempWorkspace` 时在 `finally` 中 `rmSync` 删除；`retention === "keep"` 或调用方显式传入 `workspaceHostDir` 时不删除。
- **全量 6 处 `new SandboxV2TaskRunner(...)` 构造点（跨 4 个文件）须全部更新**：

| 文件 | 行号 | 注入策略 |
| --- | --- | --- |
| [composition.ts](../../typescript/src/work/composition.ts) | 120 | `() => ensureManagedSubdir(dataLayout().root, "workspaces", "v2")` |
| [work-adr0007-s2-s4.test.ts](../../typescript/test/work-adr0007-s2-s4.test.ts) | 76、301、529 | 注入用例内受控临时目录（真实容器用例注入受控隔离 `$HOME`/contract 根） |
| [work-pi-container-support.test.ts](../../typescript/test/work-pi-container-support.test.ts) | 197 | 注入用例内 `mkdtempSync` 临时目录 |
| [work-review-regressions.test.ts](../../typescript/test/work-review-regressions.test.ts) | 511 | 注入用例内 `mkdtempSync` 临时目录 |

#### B. `PiJudgeRunner`（`cache/pi-judge`）与 `prepareContainerPiSetup`（`cache/pi-agent`）

- **[pi-judge-runner.ts](../../typescript/src/work/adapters/providers/pi-judge-runner.ts)**：新增可选 `stagingDir?: string`；`judge-*`（只读盲验）与 `checks-*`（确定性检查）挂载根均由 `stagingBaseDir()` 统一提供并在 `finally` 中删除。纯宿主机短生命周期 `grounds-pi-judge-repo-*` / `grounds-pi-judge-mat-*` 保持使用 `tmpdir()` 且在 `finally` 清理。
- **[pi-container-support.ts](../../typescript/src/work/adapters/providers/pi-container-support.ts)**：新增可选 `stagingDir?: string`；`grounds-pi-agent-*` 改为在 `cache/pi-agent` 下创建并由 `cleanup()` 回收。

#### C. 平台挂载边界与契约夹具

- 默认数据根 `~/grounds/` 位于 `$HOME` 下；在 macOS 上，`~/grounds/workspaces/v2`、`~/grounds/cache/pi-judge` 与 `~/grounds/cache/pi-agent` 均落在 Docker Desktop / Colima 默认共享的 `$HOME` 目录树内，实际可挂载性由 Slice 3 的真实容器测试给出实证（不对未实测平台做无条件挂载保证）。
- 若显式将 `GROUNDS_DATA_HOME` 设为未被 Docker VM 共享的路径，遵循 [0005](../decisions/0005-sandbox-runtime-v2-and-no-silent-downgrade.md) 显式报错、不静默降级。
- 契约测试夹具 [sandbox-runtime-v2-contract.ts](../../typescript/test/helpers/sandbox-runtime-v2-contract.ts) 与 [work-provider-pi-and-metrics.test.ts](../../typescript/test/work-provider-pi-and-metrics.test.ts) 统一使用 `process.env.GROUNDS_TEST_CONTAINER_ROOT ?? tmpdir()`，确保直接运行单测时绝不向开发者真实 `~/grounds/` 写入或留存目录。

### 4.5 测试隔离、回归覆盖与文档同步

1. **全量测试隔离原则（防止任何既有/新增单测触碰开发者真实 `~/grounds/`）**：
   - 由于 [test-environment.mjs](../../typescript/scripts/test-environment.mjs) 会继承宿主机 `GROUNDS_DATA_HOME`，且直接运行 `node --test` 不会走 worker-home 封装：
     - Slice 2 执行测试命令时**强制在命令层显式隔离环境**（清空 `GROUNDS_DATA_HOME`、`GROUNDS_CONFIG` 并指定临时 `HOME`）；
     - 同时在所有直接调用 `PiJudgeRunner`、`prepareContainerPiSetup` 与 `SandboxV2TaskRunner` 的测试文件中（[work-pi-container-support.test.ts](../../typescript/test/work-pi-container-support.test.ts)、[work-pi-judge-runner-security.test.ts](../../typescript/test/work-pi-judge-runner-security.test.ts)、[work-gate-checks-runner.test.ts](../../typescript/test/work-gate-checks-runner.test.ts)、[work-adr0007-s2-s4.test.ts](../../typescript/test/work-adr0007-s2-s4.test.ts)、[work-review-regressions.test.ts](../../typescript/test/work-review-regressions.test.ts)）确保用例自身隔离 `GROUNDS_DATA_HOME` 或显式传 `stagingDir` / `workspaceStagingRoot`，单跑任一测试文件也不会写入或 `chmod` 开发者真实 `~/grounds/`。
2. **既有测试断言更新**：
   - [data-layout.test.ts](../../typescript/test/data-layout.test.ts)：默认根 `~/grounds` 与 `~/grounds/directory-registry`。
   - [cli-ux-regressions.test.ts](../../typescript/test/cli-ux-regressions.test.ts)：`scoped.layout.directoryRegistry` 断言 + 校验 `--help` 可见 `--data-home` 新默认文案。
   - [retired-migration.test.ts](../../typescript/test/retired-migration.test.ts)：保留 `~/.grounds/directory-registry/migration-active.json` 作为历史路径验证，同时新增 `~/grounds/directory-registry/migration-active.json` 验证当前注册表路径不被破坏（仓库内 `.grounds/deliveries/record.json` 保持不变）。
3. **新增聚焦回归测试**：
   - **子进程 `--data-home` 透传与全白名单**：在存在冲突环境变量 `GROUNDS_DATA_HOME=/inherited` 且 CLI 传 `--data-home /selected` 时，验证 `launchManaged("host")`、`launchManaged("job")` 以及观察/恢复路径均使用 `/selected`，且 `job` 保留 provider 环境变量；覆盖 `work start-run --data-home`、`work host-capacity --data-home` 与 `env list --data-home`。
   - **安全目录边界（`canonicalizeManagedRoot` + `ensureManagedSubdir`）**：覆盖已存在与尚不存在的 `root`、macOS `/tmp` 与 `/var` 系统别名通过真实的 `queueRoot()` / `tryAcquireLock()` / `stagingBaseDir()` 路径正常工作；覆盖 `root` 本身或任意子目录（`workspaces/v2`、`cache/pi-judge`、`cache/pi-agent`）为符号链接时拒绝，且强制 `0o700` 权限。
   - **三类容器挂载目录落盘、保留与清理**：
     - `composeWork` 装配的 `v2Driver` 在 `withDataRoot` / `GROUNDS_DATA_HOME` 下落入 `<root>/workspaces/v2`，分别验证 `retention: "release"` 删除、`retention: "keep"` 保留以及 `workspaceHostDir`（调用方自有目录）不删除；
     - `PiJudgeRunner` 同时覆盖 `judge-*`（`container-readonly`）与 `checks-*`（`runVerificationChecks`）两类挂载根落入 `<root>/cache/pi-judge` 且结束后清理；
     - `prepareContainerPiSetup` 将 `grounds-pi-agent-*` 落入 `<root>/cache/pi-agent` 且 `cleanup()` 清理。
4. **文档更新**：
   - [getting-started.md](../getting-started.md)：明确默认本机数据根为 `~/grounds/`（可通过 `--data-home` 或 `GROUNDS_DATA_HOME` 覆盖），区分 `workspaces/`（含可保留工作区）与 `cache/`（一次性暂存），并保留“历史目录不自动迁移”声明。
   - [td/README.md](README.md)：同步状态与范围。

## 5. 实施切片与验收门禁

| 切片 | 内容 | 验收命令与检查项 |
| --- | --- | --- |
| **Slice 1：数据根、透传、白名单与安全目录收敛** | 修改 `data-layout.ts`、`runtime-files.ts`、`cli.ts`、`env-cli.ts`、`work-cli.ts`、`managed-host-client.ts`、`composition.ts`、`sandbox-v2-task-runner.ts`、`pi-judge-runner.ts`、`pi-container-support.ts` | `(cd typescript && npm run build)`；`tsc --noEmit`（含 `test/` 类型检查）；`node --import tsx --test test/work-architecture.test.ts` |
| **Slice 2：测试适配、隔离回归与文档同步** | 更新 6 处 `SandboxV2TaskRunner` 构造点、既有测试与契约夹具，补齐全部聚焦回归测试，更新 `docs/getting-started.md` 与 `docs/td/README.md` | 在显式隔离环境下运行（`env -u GROUNDS_DATA_HOME -u GROUNDS_CONFIG HOME="$ISO_HOME"`）：`data-layout.test.ts`、`cli-ux-regressions.test.ts`、`retired-migration.test.ts`、`grounds-exclude.test.ts`、`env-cli.test.ts`、`managed-scheduler.test.ts`、`work-pi-container-support.test.ts`、`work-pi-judge-runner-security.test.ts`、`work-gate-checks-runner.test.ts`、`work-adr0007-s2-s4.test.ts`、`work-review-regressions.test.ts`；另跑 `node scripts/check-docs.mjs` 与 `git diff --check` |
| **Slice 3：隔离 `HOME` 真实容器端到端冒烟** | 在全新隔离 `$ISO_HOME` 下清空继承的 `GROUNDS_DATA_HOME` 与 `GROUNDS_CONFIG`，提供最小可脱敏宿主机 `PI_CODING_AGENT_DIR` fixture（含最小 `settings.json` 以实际触发 `cache/pi-agent` 创建），在**真实容器运行时**（Microsandbox 或 Docker，确认非 mock 且未跳过）执行：<br>1. `grounds init` + 一次 OCI Pi worker（`coding` 或 `files` 任务，覆盖 `workspaces/v2` 与 `cache/pi-agent` 挂载，分别验证 `keep`/`release` 与 `pi-agent` 回收）；<br>2. 对该交付执行带 `verificationCommands` 的 `container-readonly` 日常 `grade gate`（覆盖 `cache/pi-judge/checks-*` 与 `cache/pi-judge/judge-*` 挂载与回收） | 实证全部产物与暂存均落在 `$ISO_HOME/grounds/`，`$ISO_HOME/.grounds/` 与 `$ISO_HOME/.cache/grounds-*` 均未创建，运行中观测到三类挂载路径、结束后 `cache/pi-judge` 与 `cache/pi-agent` 内单次目录已清理干净 |

## 6. 开发者切换前置条件（非代码逻辑）

- **切换前先停净旧进程**：直接切换 `directory-registry` 后，新旧进程不会共享同一占用锁目录；本机切换版本前请先停止所有仍在运行的旧版 `grounds` / `grounds ui` / 后台托管进程与容器，再基于新的 `~/grounds/` 重新 `grounds init`。
- **禁止将 `~/grounds` 建为符号链接**：`privateDirectory()` / `ensureManagedSubdir()` 会拒绝运行态、锁目录、容器暂存与 `workspaces/v2` 等受管目录路径中的符号链接并强制 `0o700` 权限（`grounds init` 的 `config.yaml` / `grounds.db` 自身仍走直接文件创建，但进入任何受管运行态或门禁路径都会拒绝 symlink）；如需放在其他分区或路径，请设置 `GROUNDS_DATA_HOME` 或传入 `--data-home`。
- **不要整目录搬迁旧 `~/.grounds/`**：遵循 [0010](../decisions/0010-no-legacy-migration-and-standalone-env-grant.md)，不提供旧目录迁移方案；旧 `~/.grounds/` 确认无用后自行删除即可。
