import type { RuntimeOwner } from "./sandbox-runtime.js";
import type { JobObservation, SandboxRuntimeV2 } from "./sandbox-runtime-v2.js";

export interface CollectedJobOutput {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly observation: JobObservation;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Follow a detached `SandboxRuntimeV2` job's log stream to completion and wait
 * for its terminal `JobObservation` (bounded by `timeoutMs`).
 */
export async function collectJobOutput(
  runtime: SandboxRuntimeV2,
  owner: RuntimeOwner,
  instanceId: string,
  jobId: string,
  timeoutMs = 60_000,
): Promise<CollectedJobOutput> {
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  for await (const chunk of runtime.streamLogs(owner, instanceId, jobId, { follow: true })) {
    if (chunk.source === "stderr") stderrChunks.push(chunk.data);
    else stdoutChunks.push(chunk.data);
  }

  const deadline = Date.now() + timeoutMs;
  let observation = await runtime.inspectJob(owner, instanceId, jobId);
  while ((observation.state === "starting" || observation.state === "running") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    observation = await runtime.inspectJob(owner, instanceId, jobId);
  }

  return {
    stdout: concatBytes(stdoutChunks),
    stderr: concatBytes(stderrChunks),
    observation,
  };
}
