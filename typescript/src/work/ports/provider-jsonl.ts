import { aggregateUsageEvents, type ExecutionMetrics, type JsonValue, type UsageEventData } from "../domain/index.js";
import type { AgentProvider } from "./agent-provider.js";

export interface DecodedProviderJsonl {
  readonly finalMessage: string;
  readonly providerFailed: boolean;
  readonly normalizedLines: readonly string[];
  readonly usage: Omit<ExecutionMetrics, "wallDurationMs">;
  readonly observedModel?: string;
  readonly observedToolCalls: number;
  readonly records: number;
  readonly convertedRecords: number;
  readonly eventCount: number;
  readonly invalidJson: number;
  readonly unknownRecords: number;
  readonly unknownParts: number;
}

/**
 * Pure JSONL decoder shared across `SandboxV2TaskRunner` and `PiJudgeRunner`.
 * Parses provider stdout lines through `provider.decode`, aggregating usage
 * metrics, assistant final message, tool-call count, and omission counters.
 */
export function decodeProviderJsonl(provider: AgentProvider, text: string): DecodedProviderJsonl {
  const lines = text.split(/\r?\n/);
  const normalizedLines: string[] = [];
  const usageEvents: UsageEventData[] = [];
  let finalMessage = "";
  let providerFailed = false;
  let observedModel: string | undefined;
  let observedToolCalls = 0;
  let records = 0;
  let convertedRecords = 0;
  let eventCount = 0;
  let invalidJson = 0;
  let unknownRecords = 0;
  let unknownParts = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    records++;
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(trimmed) as JsonValue;
    } catch {
      invalidJson++;
      continue;
    }
    const decoded = provider.decode(parsed);
    unknownParts += decoded.unknownParts;
    if (!decoded.events.length) {
      unknownRecords++;
      continue;
    }
    convertedRecords++;
    for (const { event } of decoded.events) {
      eventCount++;
      normalizedLines.push(JSON.stringify(event));
      if (event.kind === "message" && event.role === "assistant") {
        finalMessage = event.text;
      } else if (event.kind === "tool-call") {
        observedToolCalls++;
      } else if (event.kind === "error") {
        providerFailed = true;
      } else if (event.kind === "provider-ended" && event.outcome === "failed") {
        providerFailed = true;
      } else if (event.kind === "usage") {
        usageEvents.push(event);
        if (event.model) observedModel = event.model;
      }
    }
  }

  return {
    finalMessage,
    providerFailed,
    normalizedLines,
    usage: aggregateUsageEvents(usageEvents),
    ...(observedModel ? { observedModel } : {}),
    observedToolCalls,
    records,
    convertedRecords,
    eventCount,
    invalidJson,
    unknownRecords,
    unknownParts,
  };
}
