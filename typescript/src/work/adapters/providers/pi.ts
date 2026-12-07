import type { JsonValue, UsageEventData } from "../../domain/index.js";
import type { AgentProvider, ProviderEvent } from "../../ports/index.js";

type ObjectValue = { [key: string]: JsonValue };
const object = (v: JsonValue | undefined): ObjectValue | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as ObjectValue) : undefined;
const num = (v: JsonValue | undefined): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const capabilities = { resume: false, verifiableStop: false, events: "partial" } as const;

const PI_BASE_FLAGS = [
  "pi",
  "--print",
  "--mode", "json",
  "--offline",
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-context-files",
] as const;

/** Command vector for lightweight `--no-tools` pure-text Pi Agent Judge (ADR 0006). */
export function piTextJudgeCommand(model?: string): readonly string[] {
  return [...PI_BASE_FLAGS, "--no-tools", ...(model ? ["--model", model] : [])];
}

function parsePiUsage(message: ObjectValue): UsageEventData | undefined {
  const usage = object(message.usage);
  if (!usage) return undefined;
  const inputTokens = num(usage.input);
  const outputTokens = num(usage.output);
  const cacheReadTokens = num(usage.cacheRead);
  const cacheWriteTokens = num(usage.cacheWrite);
  const totalTokens = num(usage.totalTokens);
  const cost = object(usage.cost);
  const costUsd = num(cost?.total);
  const model = typeof message.model === "string" && message.model.length > 0 ? message.model : undefined;
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

/**
 * First-class `pi` CLI provider adapter (verified against `@earendil-works/pi-coding-agent` 1.1.0).
 *
 * - Runs strictly offline without implicit extensions, MCP servers, skills, or context files
 *   to keep evaluation baselines uncontaminated.
 * - When `role === "evaluator"`, restricts tools to read-only inspection (`read,grep,find,ls`).
 * - Extracts authoritative assistant messages, tool executions, errors, and per-turn token usage.
 */
export const piProvider: AgentProvider = {
  name: "pi",
  capabilities,
  promptInput: "arg",
  command(model, role) {
    return [
      ...PI_BASE_FLAGS,
      ...(role === "evaluator" ? ["--tools", "read,grep,find,ls"] : []),
      ...(model ? ["--model", model] : []),
    ];
  },
  decode(record) {
    const events = this.events(record).map((event, part) => ({ part, event }));
    return { events, unknownParts: events.length ? 0 : 1 };
  },
  events(value) {
    const row = object(value);
    if (!row || typeof row.type !== "string") return [];
    if (row.type === "session" && typeof row.id === "string") {
      return [{ kind: "session", sessionId: row.id }];
    }
    if (row.type === "tool_execution_start" && typeof row.toolCallId === "string" && typeof row.toolName === "string") {
      return [{
        kind: "tool-call",
        callId: row.toolCallId,
        tool: row.toolName,
        ...(row.args !== undefined ? { input: row.args } : {}),
      }];
    }
    if (row.type === "tool_execution_end" && typeof row.toolCallId === "string") {
      return [{
        kind: "tool-result",
        callId: row.toolCallId,
        ...(row.result !== undefined ? { output: row.result } : {}),
        ...(typeof row.isError === "boolean" ? { failed: row.isError } : {}),
      }];
    }
    if (row.type === "message_end") {
      const message = object(row.message);
      if (!message || message.role !== "assistant") return [];
      const events: ProviderEvent[] = [];
      if (typeof message.content === "string" && message.content.length > 0) {
        events.push({ kind: "message", role: "assistant", text: message.content });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          const block = object(part);
          if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
            events.push({ kind: "message", role: "assistant", text: block.text });
          }
        }
      }
      const usage = parsePiUsage(message);
      if (usage) events.push({ kind: "usage", ...usage });
      if ((message.stopReason === "error" || message.stopReason === "aborted") && typeof message.errorMessage === "string") {
        events.push({ kind: "error", message: message.errorMessage });
      }
      return events;
    }
    if (row.type === "agent_settled") {
      return [{ kind: "provider-ended", outcome: row.aborted === true ? "failed" : "succeeded" }];
    }
    return [];
  },
};
