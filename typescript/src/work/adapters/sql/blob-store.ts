import { createHash } from "node:crypto";
import type { SQLClient } from "../../../sql-client.js";
import { isDigest } from "../../domain/index.js";
import { blobChunkBytes as chunkSize, StorageFailure, type BlobRef, type BlobSource, type BlobStore } from "../../ports/index.js";

const fingerprint = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const invalid = (reason: string) => new StorageFailure("integrity", reason);

/**
 * SQL-backed content-addressed `BlobStore`.
 *
 * Uses the existing `work_evidence` and `work_evidence_chunks` physical tables
 * to preserve full backward compatibility with v0.3.0 SQLite, MySQL, and
 * PostgreSQL ledgers without requiring a schema migration.
 */
export class SqlBlobStore implements BlobStore {
  constructor(private readonly client: SQLClient, private readonly writable: boolean) {}

  async describe(digest: string): Promise<BlobRef | undefined> {
    const row = await this.client.get("SELECT byte_length, chunk_count FROM work_evidence WHERE digest = ?", [digest]);
    if (!row) return undefined;
    const byteLength = Number(row.byte_length), chunkCount = Number(row.chunk_count);
    if (!isDigest(digest) || !Number.isSafeInteger(byteLength) || byteLength < 0 || chunkCount !== Math.ceil(byteLength / chunkSize)) throw invalid("invalid blob manifest");
    return { digest, byteLength, chunkCount };
  }

  async chunk(digest: string, ordinal: number) {
    const row = await this.client.get("SELECT bytes, chunk_digest FROM work_evidence_chunks WHERE digest = ? AND ordinal = ?", [digest, ordinal]);
    if (!row) return undefined;
    if (!(row.bytes instanceof Uint8Array) || row.bytes.length > chunkSize || !row.bytes.length || fingerprint(row.bytes) !== row.chunk_digest) throw invalid("blob chunk failed its digest check");
    return row.bytes;
  }

  /** Business transactions reuse their own client; gate verification can release its read lock between pages. */
  static async verifyPages(digest: string, read: <T>(fn: (blobs: SqlBlobStore) => Promise<T>) => Promise<T>, expected?: BlobRef) {
    const ref = await read(b => b.describe(digest));
    if (!ref || expected && (ref.byteLength !== expected.byteLength || ref.chunkCount !== expected.chunkCount)) throw invalid("blob manifest missing or inconsistent");
    const hash = createHash("sha256");
    for (let first = 0; first < ref.chunkCount; first += 32) {
      const end = Math.min(first + 32, ref.chunkCount);
      const rows = await read(b => b.client.all("SELECT ordinal, bytes, chunk_digest FROM work_evidence_chunks WHERE digest = ? AND ordinal >= ? AND ordinal < ? ORDER BY ordinal", [digest, first, end]));
      if (rows.length !== end - first) throw invalid("missing or incorrectly sized blob chunk");
      for (const [offset, row] of rows.entries()) {
        const i = first + offset, data = row.bytes;
        if (Number(row.ordinal) !== i || !(data instanceof Uint8Array) || data.length !== Math.min(chunkSize, ref.byteLength - i * chunkSize)) throw invalid("missing or incorrectly sized blob chunk");
        if (fingerprint(data) !== row.chunk_digest) throw invalid("blob chunk failed its digest check");
        hash.update(data);
      }
    }
    const count = await read(b => b.client.get("SELECT COUNT(*) AS total FROM work_evidence_chunks WHERE digest = ?", [digest]));
    if (Number(count?.total) !== ref.chunkCount || "sha256:" + hash.digest("hex") !== digest) throw invalid("blob does not match its manifest");
  }

  verify(digest: string) {
    return SqlBlobStore.verifyPages(digest, fn => fn(this));
  }

  async put(source: BlobSource): Promise<BlobRef> {
    if (!this.writable) throw new StorageFailure("read-only", "a read unit cannot store blobs");
    if (!isDigest(source.digest) || !Number.isSafeInteger(source.byteLength) || source.byteLength < 0) throw new StorageFailure("invalid", "invalid blob source");
    const existing = await this.describe(source.digest);
    if (existing) {
      if (existing.byteLength !== source.byteLength) throw invalid("blob size conflicts with its digest");
      await this.verify(source.digest);
      return existing;
    }
    const ref: BlobRef = { digest: source.digest, byteLength: source.byteLength, chunkCount: Math.ceil(source.byteLength / chunkSize) };
    await this.client.run("INSERT INTO work_evidence (digest, byte_length, chunk_count) VALUES (?, ?, ?)", [ref.digest, ref.byteLength, ref.chunkCount]);
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(chunkSize);
    let ordinal = 0, total = 0, used = 0;
    const flush = async () => {
      const data = buffer.subarray(0, used);
      await this.client.run("INSERT INTO work_evidence_chunks (digest, ordinal, chunk_digest, bytes) VALUES (?, ?, ?, ?)", [ref.digest, ordinal++, fingerprint(data), data]);
      used = 0;
    };
    for await (const bytes of source.open()) {
      total += bytes.byteLength;
      if (total > ref.byteLength) throw invalid("blob source grew during capture");
      hash.update(bytes);
      for (let offset = 0; offset < bytes.length;) {
        const n = Math.min(chunkSize - used, bytes.length - offset);
        buffer.set(bytes.subarray(offset, offset + n), used); offset += n; used += n;
        if (used === chunkSize) await flush();
      }
    }
    if (used) await flush();
    if (total !== ref.byteLength || ordinal !== ref.chunkCount || "sha256:" + hash.digest("hex") !== ref.digest) throw invalid("blob source changed during capture");
    return ref;
  }
}
