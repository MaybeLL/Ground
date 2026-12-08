# Architecture

Current implementation structure and storage boundaries. Product meaning lives in [vision](vision.md) and the [target model](concepts/target-model.md); binding constraints live in [decisions](decisions/README.md) and detailed module/implementation plans live in [technical designs](td/README.md). This page describes only what exists in the source today.

## The work model (`typescript/src/work/`)

A hexagonal subtree replacing the DevRun, Verification and evaluation paths. The CLI already calls its task, work and grade entry points (P1c); the old development services have been retired.

| Layer | Contents | May import |
| --- | --- | --- |
| `domain/` | Aggregates (definitions, task run, work, sandbox, agent execution, grading record, experiment run), derived queries, invariant checkers | itself only |
| `ports/` | Repository interfaces, `BlobStore`, `SandboxRuntimeV2`, `AgentProvider`, `PiJudgePort`, storage errors, unit of work, pure JSONL/job helpers | domain |
| `application/` | Task, environment, agent, rule, suite, experiment, grading, `PiJudgeService`, `ExperimentComparison`, `RuntimeRouter`, `ContainerIntervention`, `SandboxLifecycle`, `WorkbenchQueries` | domain, ports |
| `driver/` | Managed execution drivers (`ManagedTaskDriver`, `SandboxV2TaskRunner`, `QuickRunWorkflow`, `TestGradingDriver`, `AgentGradingDriver`, `ExperimentDriver`) | application, ports, domain, Node |
| `adapters/` | SQL repositories (`SqlBlobStore`, etc.), Git archive receipts & worktrees, `MicrosandboxAdapter`, `DockerRuntimeV2Adapter`, `HostRuntimeAdapter`, `PiJudgeRunner`, legacy devcontainer adapters | domain, ports, existing modules, Node |
| `entry/` | `task`, `work`, `grade`, `suite`, and `experiment` CLI command groups, YAML/JSON suite import loader, and `entry/ui/` local Web Workbench HTTP/SSE/WS server | application, driver, domain |
| `composition.ts` | Wires adapters into use cases and drivers | everything |

`test/work-architecture.test.ts` checks these rules statically.

Domain code is pure: functions take the current state and a command and return `Result<Decision>` (new state, events, outcome) or a rejection. Aggregates carry a version; a decision that changes anything advances it by one and must record an event (`advance()` throws otherwise). Each aggregate exports a `*Violations` checker that storage runs on every write and read.

## Storage (work ledger protocol 2, schema 3)

Initialization creates schema metadata and sixteen work-model tables (17 tables total including `schema_meta`). Protocol 2 distinguishes this ledger from historical databases even if their numeric schema versions coincide. A caller can initialize an empty target or attach the same compatible database. An existing database with an older protocol is rejected before DDL. `db upgrade` migrates protocol-2 schema-1/2 ledgers to schema 3, losslessly backfilling `work_artifacts` and `work_experiment_plans` from legacy `work_intents` records.

- Aggregate and domain tables: `work_definitions`, `work_revisions`, `work_works`, `work_task_runs`, `work_sandboxes`, `work_executions`, `work_gradings`, `work_experiment_runs` (members in `work_experiment_members`), `work_artifacts`, `work_experiment_plans`, `work_evidence` / `work_evidence_chunks` (backing `SqlBlobStore`), `work_intents`, `work_completion_events`, `work_counters`.
- Each aggregate row has `id`, `version`, `record_digest` and `body_json` (canonical JSON of the aggregate). What a rule needs the database to enforce is also a column: one live sandbox per runtime instance (`live_instance_id`, null once released), one task run per managed worker execution, one grading per evaluator execution, a ledger-assigned request order for gradings, one task run per experiment member.
- Writes are optimistic: `save(state, expectedVersion)` succeeds only for the version the caller read, otherwise `StorageFailure("stale")`. A state that breaks its invariants is refused (`"invalid"`); a stored row whose digest, identity or invariants do not hold is refused on read (`"integrity"`).
- Foreign keys exist only between a revision and its definition. Aggregates refer to each other by identity; the application owns cross-aggregate consistency.
- Lookups rely on composite UNIQUE constraints ending in the identity column instead of secondary indexes, because MySQL has no `CREATE INDEX IF NOT EXISTS`.
- A request identity is registered in `work_intents` (unique `request_id` plus a hash of the input); the same identity with different input raises `RequestConflict`.
- `SqlWorkUnitOfWork.run("read" | "write", ...)` runs repositories in one transaction through `SQLStore.transaction`, which shares the store's retry, compatibility check and error mapping. A read unit rejects writes.

## Use cases (`work/application/`)

`TaskExecution` admits external, human-supplied and managed work. For managed work it freezes the agent revision and records the worker intent in the same transaction as the run and its execution.

Linux host process scopes persist the kernel boot ID, namespace identities and elapsed boot time. Observation compares process birth ticks in that same clock domain. Older scopes undergo a conservative same-user census. An unavailable clock or mismatched boot identity leaves the stop observation unknown.

Each data root has a scheduler and a persistent Agent slot limit (default 20). Workers and Agent evaluators share this limit. Command-only graders have supervised jobs with their own stop and recovery records and consume no Agent slots. The scheduler reads the current limit at admission and counts an older ticket using its recorded job request. Each admitted job has its own runner process, database connection and CLI environment. A runner can outlive the CLI that admitted it. A lost runner continues to occupy its slot until observation verifies stop. The scheduler starts read-only reconciliation for orphaned slots. A status query can wake the scheduler after a machine restart.

The provider collector inherits a dispatch lock from its parent at spawn. Observation can detect the collector before the parent has written its PID receipt. A delayed collector also revalidates the launch plan under the sandbox lifetime lock before touching its spool. A forced stop revokes unstarted worker and export plans before releasing the execution. If an old dispatch has neither a live owner nor a start receipt, recovery fences it before classifying the interruption. Cleanup replaces a legacy command sandbox with a small regular-file marker so an old collector cannot recreate a checkout after release.

At admission, the CLI resolves the selected repository path, baseline commit and publication endpoint. For a managed coding task, the runner prepares the selected devcontainer and reserves its sandbox for the execution. It persists the Docker exec identity before dispatching the provider. A detached collector records the attempt before sending the prompt, drains stdout and stderr separately, and observes the exit code. The host checks the container and daemon identity when reconciling. When the collector disappears after dispatch without a complete result, the host stops the sandbox before recording an interruption.

The worker returns the full candidate commit ID in its final message. The host imports a bundle into a temporary bare repository, checks the declared commit and its ancestry against the run baseline, then pushes and reads back the delivery tag. The temporary repository is retained until archiving finishes. Before publication, the runner checks for surviving provider processes and records the output, trajectory and stderr. A failed push leaves the execution in `archive_blocked` with its evidence available. Replaying the admission checks existing receipts. An explicit resume can publish the frozen candidate.

A managed refinement can retain the parent workspace. Continuing the head selects its retained sandbox by default. A branch can request it explicitly. The admission transaction reserves the transfer, attaches the receiving run and records the new owner and inherited environment. The runner checks the recorded daemon, setup receipt and container identity before resuming. For an interrupted setup it retains the checkout and journals a new setup attempt for the receiving run. Cancellation settles the recorded transfer against the observed container state.


- Writes: `startWork`, `continueWork`, `addBranch`, `selectHead`, `closeWork`, `registerExternalWorker`, `importTranscript`, `submit`, `declareStop`, `cancel`. Queries: `getRun`, `getWork`. Each write takes a caller-chosen request identity.
- **Requests** (`requests.ts`): a request is applied once. The same identity with the same input returns the first answer, with other input it is `request-conflict`. The intent is written in the same transaction as the effect, so a request is applied and remembered together or not at all. A refusal writes nothing and does not use the identity up.
- **Outcomes** (`outcome.ts`): refusals the caller can act on (`invalid`, `conflict`, `forbidden`, `unsupported`, `not-found`, `stale`, `request-conflict`) are returned, not thrown; damaged data and bugs are thrown.
- **Linearization**: a refinement moves the head only if the caller still sees the head it expected (`conflict` otherwise; concurrent refinements from one head have exactly one winner). `submit` checks the archive outside any transaction (`DeliveryReceiptPort`), then in one step freezes the manifest, fails the round, holds it open (`unavailable`) or lets an earlier cancellation win.
- The work's conclusion and a run's acceptance are derived from the head run and the recorded gates when read, never stored.

`Grading` is the module for gates judged by an external evaluator (a fresh session of the caller's own agent). Command-based suite measurements use a fresh evaluator sandbox, a frozen environment revision and a lease per grading command. The local scheduler reconciles durable Docker setup and command launches. Each confirmed stop returns its lease; command exit codes determine the category only after all steps stop. A lost exit result faults the grading, and cancellation takes precedence. Bounded command output is archived in SQL before sandbox release.

- `requestGate` binds a gate to the exact task revision, criteria digest, manifest, grader revision and materials, and numbers it from a ledger counter; the latest request over the same subject is the one that counts. Only a delivered run can be accepted. The one grader behind it (`builtin.independent-verification`) is created on first use with stable built-in definition and revision identities.
- `registerExternalEvaluator` issues a fresh session now (after the delivery was frozen); it must differ from the worker's session. Only that session may record protocol stages and observed commands or submit the verdict.
- The protocol is blind, freeze, reconcile, handoff, submit, in order. The freeze records the digest of the blind result and nothing afterwards may change it; a verdict is refused until the blind result was frozen. A verdict must judge exactly the task's criteria.
- A cancelled grading ends once the evaluator declares it stopped; a verdict that arrives after cancellation is only recorded.

`TaskDefinitions` creates and revises tasks (a coding task: summary, criteria with stable identities, optional context and the repository and baseline the work starts from). A revision never edits an earlier one: a run stays tied to the wording it was done against, and a refinement starts from the latest revision unless the caller pins one.

## Deliveries and archive receipts

A code delivery is a commit archived as a tag on the repository's remote (`adapters/git/tag-archive.ts`, D147). `archive` pushes `refs/tags/grounds/deliveries/<id>` without force and reads it back; the same commit again is harmless, another commit under the same identity is a conflict. The receipt is self-describing (remote, tag, commit, tree, parents) and is a delivery item's `receipt`; nothing is written to the old `candidates` table. `check` implements `DeliveryReceiptPort` by asking the remote now: a moved or removed tag or a receipt for another identity is `rejected`, an unreachable remote is `unavailable` and proves nothing.

Crash safety needs no intent log here: every use case is one transaction, and the only external effect, pushing the tag, is idempotent. If a command stops after the push and before `submit`, running it again finds the tag already in place and submits.

`CodeDelivery` ties the archive to the ledger. `deliver` resolves the commit, archives it under a delivery identity that follows the run and the commit (so running it again archives the same tag and submits the same manifest), then submits. `prepareWorkspace` gives a run a private git worktree under the repository's data directory: a first run starts at the task's baseline, a refinement at the commit the run it refines delivered, fetched back from its archive and checked against its receipt, never from what the earlier worker left on disk.

Each explicit archive repair first registers its request in `work_intents`. Its identity determines a new tag at the original remote. Readback of that exact tag can finish an interrupted request. The completed intent retains the new receipt; queries inspect it alongside the original, and workspace preparation uses the best verified archive of the frozen commit.

## Command line (`work/entry/`, `work/composition.ts`)

Five groups, each action mapping to one use case or driver workflow: `task` (create, revise, show, list), `work` (define-oci-environment, define-host-environment, define-environment, build-environment, environment, runtime-select, define-agent, quick-run, run-v2, start, start-run, continue, branch, select, close, show, run, register, transcript, import-trace, trace, workspace, deliver, reconcile, repair, save-artifact, artifact, artifacts, artifact-file, submit-artifacts, prepare-sandbox, reconcile-sandbox, pause-sandbox, release-sandbox, interventions, intervene, end-intervention, steer, stop, cancel), `grade` (define-pi-judge, run-pi-judge, define-agent, define-test, define-rule, measure, request, register, stage, command, submit, stop, cancel, show, list), `suite` (publish, import, show, list, measure), and `experiment` (define, launch, show, list, results, compare, member, resume, cancel, regrade); `grounds work help` lists the options. The operation id every write prints is its request identity: repeating a call with `--operation-id` is safe. `composition.ts` is the only place that wires the SQL repositories, runtimes, git and the real clock together; the entry layer calls application classes and drivers and never adapters. Task text is passed as `--title` (`--summary` is an existing boolean option). A grade is a JSON file of criterion verdicts (`criterion_id`, `independent`, `reconciliation`, `final`, `rationale`, `evidence`).

## SandboxRuntime v2, RuntimeRouter & ContainerIntervention

- **`SandboxRuntimeV2`** (`ports/sandbox-runtime-v2.ts`) is the deep runtime contract behind three concrete adapters:
  - `MicrosandboxAdapter` (`adapters/microsandbox/runtime.ts`): libkrun hardware microVMs (`isolation: "microvm"`, `supportsLiveFork: true`, `supportsSecretProxy: true`, `supportsDevcontainer: false`), canonicalizing mount paths with `realpathSync`, injecting `secretSlots` through the host TLS proxy, and feeding `stdinNull()` or bounded `stdinBytes` for headless jobs.
  - `DockerRuntimeV2Adapter` (`adapters/docker/runtime-v2.ts`): local Docker OCI fallback (`isolation: "shared-kernel"`, `supportsSecretProxy: false`, `supportsDevcontainer: false`; `.devcontainer.json` stays on legacy `DevcontainerRuntime`).
  - `HostRuntimeAdapter` (`adapters/host/runtime.ts`): explicit opt-in host execution (`grounds.host/v1`, `isolation: "host"`) for QA, Skill, and MCP evaluations; refuses `secretSlots`, `network.mode !== "default"`, and `grounds.devcontainer/v1`.
- **`RuntimeRouter`** (`application/runtime-router.ts`) enforces policy routing: `auto` prefers Microsandbox for `grounds.oci/v1`, explicitly falls back to Docker only when security guarantees (secret proxy, domain allowlist) are preserved (tagging `isolation: "shared-kernel"` + `fallbackFrom`), and never silently downgrades to `host`. `EnvironmentDefinitions.selectRuntime` exposes dry-run routing for any published environment revision.
- **`SandboxV2TaskRunner`** & **`QuickRunWorkflow`** (`driver/sandbox-v2-task-runner.ts`, `driver/quick-run.ts`) drive `grounds.oci/v1` and `grounds.host/v1` runs end-to-end (including `codex`/`claude-code` stdin prompts, `pi` positional prompts, `final-message` / `files` working artifacts, and self-contained coding Git clone + `GitTagArchive` publication). Background job dispatch (`managed-job-main.ts`) auto-routes v2 environments to `SandboxV2TaskRunner` and `builtin-pi-judge` gradings to `PiJudgeService`.
- **`ContainerIntervention`** (`application/container-intervention.ts`) separates read-only log streaming (which leaves `autonomy: "autonomous"`) from write interventions (`container-shell`, `stop-and-steer`, `agent-takeover`), hard-rejecting experiment and evaluator runs before touching any container and recording an append-only audit trail on `AgentExecution.interventions`.

## Universal evaluation, Built-in Pi Agent Judge & comparison

- **Direct suite import (`grounds.evaluation-suite/v2`)**: `grounds suite import <yaml|json>` (`entry/suite-import.ts`, `EvaluationSuites.importSuite`) freezes coding and non-Git working cases directly in one transaction, supporting `OutputSlot.capture: "final-message" | "files"`, inline or file-backed materials, and per-binding `includeTrace: "none" | "events" | "raw"`.
- **Built-in Pi Agent Judge (`PiJudgeService` + `PiJudgeRunner`)**: runs two-tier evaluation — `text-no-tools` (`pi --no-tools`) for pure-text answers and `container-readonly` (RO mounts `/grounds-delivery` + `/grounds-grader` + `--tools read,grep,find,ls`) for coding candidate checkouts and file-backed working tasks. Resolves Pi CLI via three-tier policy (`override` / `image` / `bundled`), injects `secretSlots` through TLS proxy when configured, binds worker trace digests into `GradingRecord.materials` when `includeTrace !== "none"`, and persists `JudgeMetadata` (`piSource`, `piVersion`, `traceIncluded`, `metrics`, `rationale`, `evidence`, `traceDigest`).
- **Cross-batch comparison (`ExperimentComparison`)**: `grounds experiment compare` validates strict comparability across `suiteRevisionId` and `graderRevisionIds`, surfaces `repeatCount` and worker/judge `isolation` warnings (`workerIsolationTags` + `isolationTags`), aggregates quality category rates, wall-clock duration (`mean`/`P50`/`P95`), and token usage with explicit coverage denominators, and builds per-case diff rows.

## Local Web Workbench (`grounds ui`, `work/entry/ui/`, `ui/`)

- **Security boundary ([ADR 0011](decisions/0011-local-web-ui-boundary.md))**: `grounds ui [--port N] [--no-open] [--config FILE]` binds strictly to `127.0.0.1` (default port `4317`), generates a 32-byte random session token exchanged via `GET /?token=<token>` into an `HttpOnly; SameSite=Strict` cookie (302-redirecting to `/`), and rejects invalid `Host` headers or cross-origin `Origin` headers with `403` before servicing HTTP or WebSocket upgrades.
- **Thin entry shell (`work/entry/ui/`)**: `server.ts`, `security.ts`, `api-routes.ts`, `git-diff.ts`, and `pty-ws.ts` delegate exclusively to `WorkApplication` (including read-side aggregator `WorkbenchQueries`), `QuickRunWorkflow`, and `ContainerIntervention`, never accessing SQL repositories directly.
  - Read-only SSE logs (`GET /api/runs/:runId/logs/stream`) stream `SandboxRuntimeV2.streamLogs` without creating interventions or altering `autonomy`.
  - Interactive container shells (`WS /ws/runs/:runId/shell`) hard-reject evaluation/experiment runs with `403` before WebSocket upgrade, open dev-run shells via `ContainerIntervention.openShell`, and close the intervention audit record on `detach()` without killing the container.
  - Coding diff previews (`GET /api/runs/:runId/diff`) run read-only `git diff` against frozen `git-delivery:v1:` commits.
- **Static SPA bundle (`ui/` -> `typescript/dist/ui/`)**: React 19 + Vite 6 + Tailwind v4 + lazy-loaded `@xterm/xterm` workspace compiled into `typescript/dist/ui/` by `typescript/scripts/build-ui.mjs` and distributed inside the `@maybell/grounds` npm package (verified by `typescript/scripts/package-test.mjs`). Covers Overview concurrent container board, Work/Run detail (refinement chain, Git diff, artifacts, gates, SSE logs, xterm shell, Stop & Steer), Evaluations (YAML/JSON suite import, experiments, batches), Compare Lab (comparability warnings, SVG stacked quality/duration/token charts with explicit coverage denominators, per-case diff & Pi Judge evidence drill-down), Quick Run drawer, and Assets & Runtime route probe diagnostics.

The CLI `--json` envelope uses `{ format: "patchledger.cli/v1", ok: true, operation_id?, data, warnings }` on success and `{ format: "patchledger.cli/v1", ok: false, operation_id?, error: { code, message, retryable, details } }` on failure. Stable exit codes map from `error.code`: `VALIDATION_ERROR` (2), `NOT_FOUND` (3), `STATE_CONFLICT` / `AUTH_FAILED` / `VERSION_CONFLICT` / `IDEMPOTENCY_CONFLICT` (4), `SCHEMA_INCOMPATIBLE` / `MIGRATION_DIRTY` / `DATABASE_ID_MISMATCH` (5), `BASELINE_UNAVAILABLE` / `WORKTREE_MISMATCH` / `ARTIFACT_INTEGRITY_ERROR` (6), `STORAGE_TRANSIENT` (7, retryable), and `INTERNAL` / environment capability/setup errors (1). TypeScript source types, `grounds work help --json`, and CLI tests are the authoritative interface definition; the historical hand-maintained `docs/contracts/v1/` JSON Schema mirrors have been retired.

## Legacy retirement

The old Requirement, Issue, DevRun, Candidate and Verification services and their ledger tables are retired. The standalone environment still checks repository grants, ownership and stop evidence before releasing resources. Historical runtime directories and databases remain under the owner's control.

## Verifying a storage change

`node --import tsx --test test/work-storage.test.ts` runs SQLite. Skipped backends are reported as `SKIP ... NOT verified`; a skip is not a pass. To run the other two against real servers, use the scripts that start an isolated TLS server in Docker:

```sh
node scripts/test-runtime-postgres.mjs node --import tsx --test --test-concurrency=1 --test-name-pattern="^postgres" test/work-storage.test.ts
node scripts/test-runtime-mysql.mjs node --import tsx --test --test-concurrency=1 --test-name-pattern="^mysql" test/work-storage.test.ts
```

They need Docker and OpenSSL. Tests that touch local data layout need an isolated `HOME` (the parallel runner provides one).


## Native host support

The package carries a Node-API binary for each supported operating system and architecture. It implements nonblocking shared and exclusive file locks and inspects host process identity. Grounds loads it on the first operation that needs these capabilities. Lock contention is retried by the caller, and missing host support leaves ownership and release checks in effect. The release workflow collects binaries built and tested on their respective platforms.

### Evaluation suites and historical measurements

`EvaluationSuites` resolves each selected TaskRun and frozen Candidate, checks current archive integrity (including repairs), then reads regular Git blobs from a verified tree. The suite revision stores each case's stable key, exact TaskRevision and GraderRevision, source delivery and manifest digest, answer path, and grader-only material bytes with SHA-256 digests. Git reads precede the transaction. One transaction publishes the definition revision and records the operation receipt. Replaying it does not require Git.

Each case supports independently keyed bindings to exact grader revisions. A curator can select another frozen delivery to supply later corrections or private tests. Its original and active archive receipts are stored independently of the historical source. User-defined rules fix their operation and two ordered category labels. The built-in exact-file rule compares the target delivery's file bytes against the case's reference answer. A verified tree lacking the answer file produces a mismatch. Unreadable archives cannot supply an observation. Measurements use standalone GradingRecords with their historical task run, suite revision and case key. They preserve the independent gate and original run. Historical suite queries expose material metadata. Hidden tests are stored for a sandbox evaluator in P4.

Standalone rule measurements can bind a grader revision and optional reference from a frozen delivery directly. They share rule execution and grading persistence with suite-based scoring. Their origin records the actual answer digest and reference path, run, delivery and digest without creating a suite, Work or TaskRun.

### Versioned task environments and devcontainers

A TaskRevision can name an environment definition. Starting or refining a run resolves the current revision, or a caller-specified revision of that definition, inside the run-creation transaction. The published environment stores the operator's devcontainer configuration, optional feature lockfile and expected image digest. The task's working tree supplies code. The operator's published configuration controls how the container is created.

A repository environment build reserves a publication identity before invoking the devcontainers CLI. The builder exports and verifies a fixed Git tree, reads the source configuration and adjacent lockfile, and uses the reserved identity in the image tag and Docker build label. An existing image is eligible for recovery only when the label matches. The published environment revision keeps the original configuration alongside the effective image-based launch config and image ID.

An external run that requests a devcontainer mounts its own coding worktree or working output directory. The host session resolves a direct exec command from the completed launch record after verifying the active external registration, container owner, runtime location, image and mounts. Its shell uses the returned argument vector. The host owns Git operations for linked worktrees.

`SandboxProvisioning` attaches a preparing sandbox to its TaskRun and records its frozen base. Its workspace adapter fetches only that commit into a private shallow repository. The devcontainer configuration and the local completion receipt live outside the workspace. A registered launch intent identifies a detached local helper. Its durable attempt marker and file lock authorize one invocation of the devcontainers CLI, which inherits the lock until it exits. The helper verifies the running image and bind mount before writing its completion receipt. Reconciliation requires the local completion receipt and the running Docker instance with the matching ledger and sandbox labels. An unresolved launch remains visible in the ledger.

Terminal task retention pauses or releases the owned resource. Lifecycle operations check the persisted runtime host and Docker daemon and serialize inspection and changes under a sandbox lock. Work closure reserves releases for its owned sandboxes in its closing transaction and checks the releases before returning success. Release retains the local workspace and records its disposition.


### Provider trajectory evidence

The Claude Code and Codex adapters map observed JSONL records to common session, message, tool call, tool result, error and provider completion events. A normalized event stores its input line and part. Unknown, malformed and oversized records remain in the raw archive. Conversion reports partial coverage and its actual record counts.

An external session can archive a generic transcript as immutable bytes. A reported reference records the session's claim. For gate admission the ledger verifies the archived streams and includes their descriptors in the binding. Reuse requires the same archived evidence fingerprint, so a historical claim-only verdict cannot stand in for a verified archive.

Raw and normalized streams use separate SHA-256 receipts. In the port layer, non-Git delivery Artifacts, Agent Traces, and test/evaluator logs share a general content-addressed `BlobStore` port (`typescript/src/work/ports/blob-store.ts`), keeping domain `evidence` reserved for grading/acceptance citations. To preserve full schema compatibility with v0.3.0 ledgers, `SqlBlobStore` stores blobs in the existing `work_evidence` and `work_evidence_chunks` tables (Schema 3; migrated seamlessly from Schema 1/2). An import writes both streams and the session binding in one transaction. `db status` checks each chunk and the digest of the whole stream. `db upgrade` upgrades configured protocol-2 schema-1/2 ledgers to schema 3 under the migration and database identity checks.

For external and caller-supplied deliveries, the ledger reserves the candidate and its attachments before the Git push. Submission records the manifest proposal and the external session’s stop before checking receipts. Reconciliation reads the original proposal and observes the remote tag. If the push cannot be confirmed, the original delivery request can retry publication.

## Experiments

ExperimentPlans stores the immutable plan in the ledger alongside its creation request. It resolves Git sources before the write transaction and freezes the environment resolution table in that transaction. Launch verifies the historical sources are still reproducible and registers the complete repeated member list. A batch row lock serializes cancellation and admission. Each admitted member has its own managed execution, task run and derived request identity, without a Work head.

The host monitors batch controllers separately from its execution slots. The controller uses the same worker and grader hosts as standalone jobs. Observation after controller loss reconciles admitted children. Explicit resume authorizes further task and grading admission. Rule gradings receive their request sequence before archive I/O. Result queries join frozen members to runs and gradings, select the latest normal completion with the same bindings, and report subsequent grader faults alongside the adopted record.
