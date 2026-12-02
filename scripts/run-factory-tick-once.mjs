#!/usr/bin/env node
/**
 * Request one factory tick via ~/.orchestrator/factory-tick.json (plugin polls every 5s).
 *
 * Requires Paseo Desktop with the Orchestrator plugin loaded (same as the in-app 30s tick).
 *
 * Usage (from repo root): node scripts/run-factory-tick-once.mjs [repo-path]
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = join(homedir(), ".orchestrator", "factory-tick.json");
const resultFile = join(homedir(), ".orchestrator", "factory-tick.result.json");

const repoArg = process.argv[2];
let repo = repoArg;
if (!repo) {
  try {
    const harness = JSON.parse(
      readFileSync(join(homedir(), ".paseo", "plugin-settings", "orchestrator", "harness.json"), "utf8"),
    );
    repo = harness?.values?.repo ?? repoRoot;
  } catch {
    repo = repoRoot;
  }
}

mkdirSync(dirname(file), { recursive: true });
rmSync(resultFile, { force: true });
writeFileSync(file, JSON.stringify({ action: "tick", repo }, null, 2) + "\n");

const deadline = Date.now() + 45_000;
while (Date.now() < deadline) {
  if (existsSync(resultFile)) {
    const body = JSON.parse(readFileSync(resultFile, "utf8"));
    console.log(JSON.stringify(body, null, 2));
    process.exit(body.ok ? 0 : 1);
  }
  await new Promise((r) => setTimeout(r, 500));
}

console.error(`Timed out waiting for ${resultFile}. Is Paseo Desktop running with the Orchestrator plugin?`);
process.exit(1);