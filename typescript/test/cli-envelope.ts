import assert from "node:assert/strict";

/**
 * Lightweight structural assertion for the CLI JSON envelope without hand-maintained
 * JSON Schema mirrors. Checks the invariants callers and agents depend on.
 */
export function assertCliEnvelope(value: unknown): void {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "CLI envelope must be an object");
  const env = value as Record<string, unknown>;
  assert.equal(env.format, "patchledger.cli/v1");
  assert.equal(typeof env.ok, "boolean");
  if (env.operation_id !== undefined) {
    assert.equal(typeof env.operation_id, "string");
    assert.ok(env.operation_id.length > 0);
  }
  if (env.ok === true) {
    assert.ok(env.data && typeof env.data === "object" && !Array.isArray(env.data), "success envelope requires data object");
    assert.ok(Array.isArray(env.warnings), "success envelope requires warnings array");
    assert.equal("error" in env, false, "success envelope must not carry error");
  } else {
    assert.equal("data" in env, false, "error envelope must not carry data");
    assert.ok(env.error && typeof env.error === "object" && !Array.isArray(env.error), "error envelope requires error object");
    const err = env.error as Record<string, unknown>;
    assert.equal(typeof err.code, "string");
    assert.ok(err.code.length > 0);
    assert.equal(typeof err.message, "string");
    assert.ok(err.message.length > 0);
    assert.equal(typeof err.retryable, "boolean");
    assert.ok(err.details && typeof err.details === "object" && !Array.isArray(err.details));
  }
}
