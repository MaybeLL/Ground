# Technical Designs (TD)

Detailed module designs, interface contracts, storage schemas, and sliced implementation plans live here. For short, binding architectural constraints that agents must scan before proposing or implementing changes, see [docs/decisions/](../decisions/README.md).

| Document | Scope | Implementation status |
| --- | --- | --- |
| [v0.3 Code-Task Implementation Plan](v0.3-code-task-implementation-plan.md) | Historical P0–P5 backbone plan for code tasks and ledger setup | Shipped in v0.3.0; superseded in part by v2 TDs below |
| [SandboxRuntime v2 & Container Intervention](sandbox-runtime-v2.md) | `grounds.oci/v1`, `SandboxRuntimeV2` deep port, Microsandbox + Docker v2 adapters, `RuntimeRouter`, two-tier intervention (`M1-a`–`M1-d`) | Implemented & verified on macOS; Linux KVM, CLI PTY shell & legacy devcontainer retirement pending |
| [Universal Evaluation & Built-in Pi Agent Judge](universal-eval-and-pi-judge.md) | Dual-source suites (`v2` + YAML/JSON import), `final-message` capture, `pi` provider, two-tier built-in Pi Judge, metrics & `experiment compare` (`M2-a`–`M2-d`) | Implemented & verified for `measure`; daily `gate` Pi Judge integration pending |
| [Runtime Cutover, Schema 3 & Eval Refinements](runtime-cutover-and-schema3.md) | Schema 3 standalone tables (`work_artifacts`, `work_experiment_plans`), `HostRuntimeAdapter`, `includeTrace`, three-tier Pi bundle mount, `SandboxV2TaskRunner` cutover (`S1`–`S4`) | Implemented & verified on SQLite / Microsandbox / Docker / Host; PG/MySQL & Linux KVM verification pending |
| [Local Web Workbench (`grounds ui`)](local-web-workbench.md) | Local `127.0.0.1` HTTP/SSE/WS backend (`entry/ui/`) + React/Vite/Tailwind/`xterm.js` workbench (`ui/` → `dist/ui/`) for evaluation comparison, concurrent container dev board, diff/artifact review, and audited PTY shell (`M3-a`–`M3-d`) | Design approved (`1A/2A/3A/4A`); implementation in progress |
