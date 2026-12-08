#!/usr/bin/env node
// Compiles the `ui/` React/Vite/Tailwind workspace into `typescript/dist/ui/`.
// Uses existing `ui/node_modules` locally; installs deterministically via `npm ci`
// when missing (e.g. fresh CI/release checkouts running `npm run build` in `typescript/`).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const uiDir = resolve(here, "../../ui");
const distIndex = resolve(here, "../dist/ui/index.html");

if (!existsSync(resolve(uiDir, "package.json"))) {
  throw new Error(`UI workspace not found at ${uiDir}`);
}

const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
if (!existsSync(resolve(uiDir, "node_modules"))) {
  execFileSync(npmCmd, ["ci", "--registry=https://registry.npmjs.org"], {
    cwd: uiDir,
    stdio: "inherit",
    env: process.env,
  });
}

execFileSync(npmCmd, ["run", "build"], {
  cwd: uiDir,
  stdio: "inherit",
  env: process.env,
});

if (!existsSync(distIndex)) {
  throw new Error(`UI build finished without producing ${distIndex}`);
}
