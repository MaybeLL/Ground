import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCLI } from "../src/cli.js";
import { skillNames } from "../src/skill-assets.js";
import { assertCliEnvelope } from "./cli-envelope.js";

const call = async (args: string[]) => {
  const lines: string[] = [];
  const status = await runCLI([...args, "--json"], { stdout: line => lines.push(line), stderr: () => undefined });
  return { status, result: JSON.parse(lines.at(-1)!) };
};

test("retired eval commands and help are rejected before opening storage or touching supplied files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grounds-retired-eval-"));
  try {
    const config = join(directory, "missing-config.yaml"), input = join(directory, "old-draft.json");
    writeFileSync(input, "historical bytes, not valid JSON\n");
    for (const args of [
      ["eval"], ["eval", "experiment", "list"], ["eval", "run", "start"], ["eval", "grader", "execute"],
      ["eval", "draft", "publish", "old-id", "--file", input], ["eval", "clue", "list"],
    ]) {
      const { status, result } = await call([...args, "--config", config]);
      assert.equal(status, 2);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "VALIDATION_ERROR");
      assert.match(result.error.message + JSON.stringify(result.error.details), /command is not implemented: eval/);
      assertCliEnvelope(result);
    }
    for (const args of [["eval", "--help"], ["eval", "qa", "publish", "--help"], ["help", "eval"]]) {
      const { status, result } = await call(args);
      assert.equal(status, 2);
      assert.equal(result.error.code, "VALIDATION_ERROR");
    }
    assert.equal(readFileSync(input, "utf8"), "historical bytes, not valid JSON\n");
    assert.equal(existsSync(config), false);
    assert.deepEqual(readdirSync(directory), ["old-draft.json"]);
    const help = await call(["help"]);
    assert.equal(help.result.ok, true);
    assert.doesNotMatch(help.result.data.usage, /\beval\b/);
    assert.match(help.result.data.usage, /task \| work \| grade/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("retired evaluation skill names are not advertised", () => {
  for (const name of ["grounds-eval", "grounds-knowledge-improve"]) {
    assert.equal((skillNames as readonly string[]).includes(name), false);
  }
});
