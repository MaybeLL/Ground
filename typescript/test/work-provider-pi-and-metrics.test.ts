import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acceptExecution,
  aggregateUsageEvents,
  executionViolations,
  metricsViolations,
  recordExecutionMetrics,
  type RevisionRef,
} from "../src/work/domain/index.js";
import {
  claudeCodeProvider,
  codexProvider,
  commandLineProviders,
  piProvider,
  piTextJudgeCommand,
} from "../src/work/adapters/providers/command-line.js";
import { ProviderTraceCapture } from "../src/work/adapters/providers/trace-capture.js";
import { MicrosandboxAdapter, probeMicrosandbox } from "../src/work/adapters/microsandbox/index.js";

const T0 = "2026-12-07T02:00:00.000Z";
const D_A = `sha256:${"a".repeat(64)}`;
const agentRef: RevisionRef = { kind: "agent", definitionId: "agent-pi", revisionId: "agent-rev-1", seq: 1, digest: D_A };

test("domain/metrics: honest aggregation never fabricates zeros and flags invalid metrics", () => {
  assert.deepEqual(aggregateUsageEvents([]), { usageCoverage: "unavailable", reportedTurns: 0 });
  assert.deepEqual(aggregateUsageEvents([{}, { model: "mock" }]), { usageCoverage: "unavailable", reportedTurns: 0, model: "mock" });

  const full = aggregateUsageEvents([
    { inputTokens: 120, outputTokens: 25, cacheReadTokens: 10, costUsd: 0.001, model: "gpt-test" },
    { inputTokens: 180, outputTokens: 15, cacheReadTokens: 20, costUsd: 0.002, model: "gpt-test" },
  ], 2);
  assert.deepEqual(full, {
    usageCoverage: "complete",
    reportedTurns: 2,
    inputTokens: 300,
    outputTokens: 40,
    cacheReadTokens: 30,
    totalTokens: 370,
    costUsd: 0.003,
    model: "gpt-test",
  });

  const partial = aggregateUsageEvents([{ inputTokens: 100, outputTokens: 20 }], 2);
  assert.equal(partial.usageCoverage, "partial");
  assert.equal(partial.reportedTurns, 1);
  assert.equal(partial.totalTokens, 120);

  // Guardrail: unavailable coverage cannot claim token totals
  assert.ok(metricsViolations({ usageCoverage: "unavailable", reportedTurns: 0, totalTokens: 0 }).length > 0);
  assert.ok(metricsViolations({ usageCoverage: "complete", reportedTurns: 1, wallDurationMs: -1 }).length > 0);

  // Record valid metrics onto AgentExecution
  const acc = acceptExecution({
    id: "exec-m1",
    owner: { type: "task_run", id: "run-1" },
    role: "worker",
    agentRevision: agentRef,
    capabilities: { resume: false, verifiableStop: true, events: "partial" },
    at: T0,
  });
  assert.ok(acc.ok);
  const recorded = recordExecutionMetrics(acc.value.state, { metrics: { ...full, wallDurationMs: 499 }, at: T0 });
  assert.ok(recorded.ok);
  assert.equal(recorded.value.state.metrics?.wallDurationMs, 499);
  assert.deepEqual(executionViolations(recorded.value.state), []);
});

test("providers/pi: command vectors enforce offline isolation and read-only / no-tools judge restrictions", () => {
  assert.equal(commandLineProviders.pi, piProvider);

  const workerCmd = piProvider.command("anthropic/claude-sonnet-4");
  assert.ok(workerCmd.includes("--print") && workerCmd.includes("--offline") && workerCmd.includes("--no-extensions") && workerCmd.includes("--no-mcp") && workerCmd.includes("--no-skills") && workerCmd.includes("--no-context-files"));
  assert.ok(workerCmd.includes("--model") && workerCmd.includes("anthropic/claude-sonnet-4"));
  assert.equal(workerCmd.includes("--tools"), false);

  const evalCmd = piProvider.command("openai/gpt-5", "evaluator");
  const toolsIdx = evalCmd.indexOf("--tools");
  assert.ok(toolsIdx > 0);
  assert.equal(evalCmd[toolsIdx + 1], "read,grep,find,ls");

  const textJudgeCmd = piTextJudgeCommand("openai/gpt-5");
  assert.ok(textJudgeCmd.includes("--no-tools"));
  assert.equal(textJudgeCmd.includes("--tools"), false);
});

test("providers/all: decodes usage and events across pi, claude-code, and codex cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grounds-m2a-traces-"));
  const capture = new ProviderTraceCapture();
  try {
    // 1. Pi multi-turn with tool call + usage + settled
    const piPath = join(dir, "pi.jsonl");
    writeFileSync(piPath, [
      JSON.stringify({ type: "session", version: 3, id: "pi-sess-1", timestamp: T0, cwd: "/workspace" }),
      JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "write", args: { path: "a.txt" } }),
      JSON.stringify({ type: "tool_execution_end", toolCallId: "c1", toolName: "write", result: { ok: true }, isError: false }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          model: "mock-coder",
          stopReason: "stop",
          content: [{ type: "text", text: "Done writing a.txt" }],
          usage: { input: 120, output: 30, cacheRead: 10, cacheWrite: 0, totalTokens: 160, cost: { total: 0.002 } },
        },
      }),
      JSON.stringify({ type: "agent_settled", aborted: false }),
    ].join("\n") + "\n");

    const piTrace = await capture.capture("pi", piPath);
    try {
      assert.equal(piTrace.finalMessage, "Done writing a.txt");
      assert.equal(piTrace.descriptor.provider, "pi");
      assert.deepEqual(piTrace.descriptor.usage, {
        usageCoverage: "complete",
        reportedTurns: 1,
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        totalTokens: 160,
        costUsd: 0.002,
        model: "mock-coder",
      });
    } finally {
      await piTrace.dispose();
    }

    // Pi aborted run must NOT yield a finalMessage
    const piAbortedPath = join(dir, "pi-aborted.jsonl");
    writeFileSync(piAbortedPath, [
      JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "aborted", errorMessage: "cancelled", content: [{ type: "text", text: "partial" }] } }),
      JSON.stringify({ type: "agent_settled", aborted: true }),
    ].join("\n") + "\n");
    const piAborted = await capture.capture("pi", piAbortedPath);
    try {
      assert.equal(piAborted.finalMessage, undefined);
      assert.equal(piAborted.descriptor.usage?.usageCoverage, "unavailable");
    } finally {
      await piAborted.dispose();
    }

    // 2. Claude Code result usage
    const claudeEvents = claudeCodeProvider.events({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      model: "claude-sonnet-4",
      total_cost_usd: 0.015,
      usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 50 },
    });
    assert.deepEqual(claudeEvents, [
      { kind: "usage", inputTokens: 500, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 50, costUsd: 0.015, model: "claude-sonnet-4" },
      { kind: "provider-ended", outcome: "succeeded" },
    ]);

    // 3. Codex usage + missing usage honesty
    const codexNoUsage = codexProvider.events({ type: "turn.completed" });
    assert.deepEqual(codexNoUsage, [{ kind: "provider-ended", outcome: "succeeded" }]);
    const codexWithUsage = codexProvider.events({ type: "turn.completed", usage: { input_tokens: 90, cached_input_tokens: 40, output_tokens: 10 } });
    assert.deepEqual(codexWithUsage, [
      { kind: "usage", inputTokens: 90, outputTokens: 10, cacheReadTokens: 40 },
      { kind: "provider-ended", outcome: "succeeded" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const localPiDir = "/Users/jinrong.lai/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent";
const msbProbe = await probeMicrosandbox();
const piRealSkip = !msbProbe.available
  ? `Microsandbox unavailable (${msbProbe.reason})`
  : !existsSync(join(localPiDir, "dist/bundle/cli.js"))
    ? "local pi-coding-agent CLI bundle not installed"
    : undefined;

test("integration: real Pi 1.1.0 inside MicrosandboxAdapter captures structured JSONL trace and aggregated token usage", { skip: piRealSkip }, async () => {
  const baseDir = process.platform === "darwin" ? join(homedir(), ".cache", "grounds-rt-contract") : tmpdir();
  mkdirSync(baseDir, { recursive: true });
  const root = mkdtempSync(join(baseDir, "pi-m2a-"));
  const rwWork = join(root, "workspace");
  mkdirSync(rwWork);
  const adapter = new MicrosandboxAdapter({ namePrefix: `pi${Date.now().toString(36).slice(-4)}` });
  const owner = { ledgerId: "ledger-m2a", sandboxId: "sb-pi-usage" };
  let instId: string | undefined;

  const mockServerJs = `
import http from 'node:http';
http.createServer(async (req, res) => {
  for await (const _ of req) {}
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (o) => res.write('data: ' + JSON.stringify(o) + '\\n\\n');
  send({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-judge', choices: [{ index: 0, delta: { role: 'assistant', content: 'PASS: verified cleanly.' }, finish_reason: null }] });
  send({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-judge', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 210, completion_tokens: 18, total_tokens: 228 } });
  res.write('data: [DONE]\\n\\n');
  res.end();
}).listen(18082, '127.0.0.1');
`;

  try {
    const inst = await adapter.ensureUp(owner, {
      environment: { format: "grounds.oci/v1", image: "node:22-alpine", cpus: 2, memoryMib: 512, workdir: "/workspace", network: { mode: "default" } },
      mounts: [
        { hostPath: realpathSync(localPiDir), guestPath: "/opt/pi", mode: "ro" },
        { hostPath: rwWork, guestPath: "/workspace", mode: "rw" },
      ],
      env: { HOME: "/root", MOCK_LLM_KEY: "sk-local" },
      detached: true,
    });
    instId = inst.instanceId;

    await adapter.writeFiles(owner, instId, [
      {
        guestPath: "/root/.pi/agent/models.json",
        content: new TextEncoder().encode(JSON.stringify({
          providers: { "mock-openai": { baseUrl: "http://127.0.0.1:18082/v1", api: "openai-completions", apiKey: "$MOCK_LLM_KEY", models: [{ id: "mock-judge", contextWindow: 64000, maxTokens: 2048 }] } },
        })),
      },
      { guestPath: "/tmp/mock-llm.mjs", content: new TextEncoder().encode(mockServerJs) },
    ]);

    const mockJob = await adapter.startJob(owner, instId, { argv: ["node", "/tmp/mock-llm.mjs"], mode: "headless" });
    await new Promise(r => setTimeout(r, 350));

    const piCmd = piTextJudgeCommand("mock-openai/mock-judge").slice(1);
    const agentJob = await adapter.startJob(owner, instId, {
      argv: ["node", "/opt/pi/dist/bundle/cli.js", ...piCmd, "--no-session", "Judge this answer"],
      mode: "headless",
      timeoutMs: 20_000,
    });

    let obs = await adapter.inspectJob(owner, instId, agentJob.jobId);
    const deadline = Date.now() + 15_000;
    while ((obs.state === "starting" || obs.state === "running") && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 80));
      obs = await adapter.inspectJob(owner, instId, agentJob.jobId);
    }
    await adapter.killJob(owner, instId, mockJob.jobId, true).catch(() => {});
    assert.equal(obs.state, "exited");
    assert.equal(obs.exitCode, 0);

    const outChunks: Uint8Array[] = [];
    for await (const chunk of adapter.streamLogs(owner, instId, agentJob.jobId)) {
      if (chunk.source === "stdout") outChunks.push(chunk.data);
    }
    const transcriptFile = join(root, "pi-real.jsonl");
    writeFileSync(transcriptFile, Buffer.concat(outChunks.map(c => Buffer.from(c))));

    const captured = await new ProviderTraceCapture().capture("pi", transcriptFile);
    try {
      assert.equal(captured.finalMessage, "PASS: verified cleanly.");
      assert.equal(captured.descriptor.usage?.usageCoverage, "complete");
      assert.equal(captured.descriptor.usage?.inputTokens, 210);
      assert.equal(captured.descriptor.usage?.outputTokens, 18);
      assert.equal(captured.descriptor.usage?.totalTokens, 228);
    } finally {
      await captured.dispose();
    }
  } finally {
    if (instId) await adapter.destroy(owner, instId).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
