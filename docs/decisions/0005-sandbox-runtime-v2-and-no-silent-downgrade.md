# 0005 统一沙箱运行时选型与防静默降级

- 状态：生效（macOS 已实现；Linux KVM 待复测）｜日期：2026-12-07｜范围：`SandboxRuntimeV2`、`RuntimeRouter`、环境定义与凭据代理
- 关联：[SandboxRuntime v2 方案](../td/sandbox-runtime-v2.md)、[运行时选型调研](../research/agent-container-runtime-selection.md)

## 设计约束

**容器运行时采用 Microsandbox 首选 + Docker 兜底 + 显式 `host` 三档策略，严禁静默降级安全边界。**

- 统一封装于 `SandboxRuntimeV2`，支持三格式环境：`grounds.oci/v1`、`grounds.host/v1` 与兼容保留的 `grounds.devcontainer/v1`。
- `policy: "auto"` 对 `grounds.oci/v1` 优先 Microsandbox（`isolation: "microvm"`）；不可用且不破坏安全不变量时显式回退 Docker（标 `shared-kernel` + `fallbackFrom`），**绝不静默降级为 `host`**。
- `host`（`isolation: "host"`）须显式选择并在账本与报告中披露，且拒绝 `secretSlots` 与非 `default` 网络策略。
- 真实密钥永不写入账本、日志或 guest 明文环境变量（仅在宿主机 TLS 代理注入）；驱动不支持 `supportsSecretProxy` 直接拒绝。
- Provider 与驱动能力须显式声明，不支持则报错，不静默降级语义。

## 原因与取舍

兼顾 Apple Silicon / Linux KVM 零 Docker 硬件隔离、无 KVM 环境 Docker 兜底，以及问答/Skill/MCP 复用本机工具的 `host` 场景，同时守住安全透明度。

## 何时可打破

若 Microsandbox 生态中止或出现跨平台更优开源 microVM 底座，可替换适配器实现，但“不静默降级与密钥不落库”约束不变。
