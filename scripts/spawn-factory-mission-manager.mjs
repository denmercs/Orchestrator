#!/usr/bin/env node
/**
 * Create or refresh a per-mission factory manager on the Orchestrator factory home.
 *
 * Usage (from repo root):
 *   node scripts/spawn-factory-mission-manager.mjs <mission-id> [--workspace <wks_id>]
 *
 * Requires Paseo Desktop daemon. Writes `manager:` on .harness/factory/missions/<id>/mission.md.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const missionId = process.argv[2];
if (!missionId) {
  console.error("Usage: node scripts/spawn-factory-mission-manager.mjs <mission-id>");
  process.exit(1);
}

const wsFlag = process.argv.indexOf("--workspace");
const workspace = wsFlag >= 0 ? process.argv[wsFlag + 1] : undefined;

const missionFile = join(repoRoot, ".harness", "factory", "missions", missionId, "mission.md");
if (!existsSync(missionFile)) {
  console.error(`Missing ${missionFile}. Copy templates/factory/missions/${missionId} first.`);
  process.exit(1);
}

const PASEO_EXE = process.env.PASEO_EXE || "C:/Program Files (x86)/Paseo/Paseo.exe";
const NODE_RUNNER =
  "C:/Program Files (x86)/Paseo/resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.js";
const CLI_ENTRY =
  "C:/Program Files (x86)/Paseo/resources/app.asar/node_modules/@getpaseo/cli/dist/index.js";

function paseo(args) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" };
  return spawnSync(
    PASEO_EXE,
    ["--disable-warning=DEP0040", NODE_RUNNER, "node-script", CLI_ENTRY, ...args, "--json"],
    { env, encoding: "utf8", timeout: 120_000, windowsHide: true },
  );
}

const args = [
  "run",
  "--no-wait",
  "--json",
  "--cwd",
  repoRoot,
  "--title",
  `Factory manager (${missionId})`,
  "--provider",
  "cursor/claude-sonnet-5-5",
  "--env",
  "ORCHESTRATOR_FACTORY_MANAGER=1",
  "--label",
  "kind=factory-manager",
  "--label",
  `factory-mission=${missionId}`,
];
if (workspace) args.push("--workspace", workspace);

args.push(
  `Factory manager for mission ${missionId}. Factory home: ${repoRoot}. Read .harness/factory/missions/${missionId}/mission.md.`,
);

const result = paseo(args);
const out = (result.stdout || "").trim();
let created;
try {
  created = JSON.parse(out);
} catch {
  console.error(result.stderr || out || "Paseo run failed");
  process.exit(result.status ?? 1);
}

const agentId = created.agentId;
if (!agentId) {
  console.error("No agentId in response", created);
  process.exit(1);
}

const text = readFileSync(missionFile, "utf8");
const next = text.replace(/^manager:.*$/m, `manager: ${agentId}`);
if (next === text) {
  console.error("mission.md has no `manager:` line to update");
  process.exit(1);
}

writeFileSync(missionFile, next, "utf8");

console.log(JSON.stringify({ missionId, agentId, cwd: created.cwd }, null, 2));