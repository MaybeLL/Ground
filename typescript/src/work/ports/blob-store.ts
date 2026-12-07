/**
 * Content-addressed binary storage port backing non-Git delivery Artifacts,
 * Agent Traces (raw and normalized streams), and test/evaluator logs.
 *
 * Distinct from domain `evidence`, which refers to citations/rationales inside
 * acceptance and grading verdicts.
 */
export const blobChunkBytes = 64 * 1024;

export type BlobRef = { digest: string; byteLength: number; chunkCount: number };

/** A source can be opened again if a storage transaction retries. */
export type BlobSource = { digest: string; byteLength: number; open(): AsyncIterable<Uint8Array> };

export interface BlobStore {
  put(source: BlobSource): Promise<BlobRef>;
  describe(digest: string): Promise<BlobRef | undefined>;
  chunk(digest: string, ordinal: number): Promise<Uint8Array | undefined>;
  verify(digest: string): Promise<void>;
}
