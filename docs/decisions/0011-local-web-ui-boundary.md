# 0011 本地 Web 工作台安全边界与薄壳约束

- 状态：生效（设计已确认，实施中）｜日期：2026-12-08｜范围：`grounds ui`、`typescript/src/work/entry/ui/` 与 `ui/` 前端工作区
- 关联：[项目愿景](../vision.md)、[本地 Web 工作台方案](../td/local-web-workbench.md)、[0001 六边形核心](0001-hexagonal-core-and-decoupled-storage.md)、[0006 可控介入](0006-controllable-intervention-and-eval-isolation.md)

## 设计约束

**`grounds ui` 仅监听本机回环并强制会话鉴权；Web 层保持纯粹薄壳，禁止承载领域状态机或绕过应用层读写账本。**

- 仅绑定 `127.0.0.1`（不默认暴露局域网）；每次启动生成进程级随机 Token，通过 `Origin`/`Host` 校验与 `HttpOnly SameSite=Strict` 会话 Cookie（或 Bearer Token）防御跨站 CSRF 与 DNS Rebinding。
- 后端路由归属 `entry/ui/`，只能调用 `WorkApplication` / `driver` 与应用层查询服务，禁止直连 SQL 或复制领域状态流转；所有写请求必须透传幂等 `requestId`。
- 禁止向浏览器返回宿主机密钥值或绕过 `ContainerIntervention` 权限检查（评测批次与 evaluator 写介入在后端硬拒绝 `403`）。
- 前端构建为纯静态资源内嵌 `typescript/dist/ui/`，由 `grounds ui` 原生 Node `http` 服务托管，保持本地零远程部署。

## 原因与取舍

既给个人和团队提供现代多容器看板、交互终端与评测对照可视化体验，又保证本机恶意网页无法越权操作容器和账本，且 CLI 与 Web 永远共享同一核心内核。放弃了独立后端服务和免鉴权本地端口方案。

## 何时可打破

若未来演进为远程团队共享 Web 服务，须另行引入正式身份认证、TLS 与多用户权限模型并修订本约束。
