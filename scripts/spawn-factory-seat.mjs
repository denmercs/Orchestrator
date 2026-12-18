#!/usr/bin/env node
/**
 * Spawn one factory seat agent (manager tick fallback when the plugin timer has not started QA).
 * Usage: node scripts/spawn-factory-seat.mjs <mission> <slice> <seat>
 */
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { seatModel } from "./factory-seat-model.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const [mission, slice, seat] = process.argv.slice(2);
if (!mission || !slice || !seat) {
  console.error("Usage: node scripts/spawn-factory-seat.mjs <mission> <slice> <seat>");
  process.exit(1);
}

const sliceDir = join(repoRoot, ".harness", "factory", "missions", mission, "slices", slice);
const metaPath = join(sliceDir, "logs", `${seat}-tick-meta.json`);
const promptPath = join(sliceDir, "logs", `${seat}-tick-prompt.txt`);
if (!existsSync(metaPath) || !existsSync(promptPath)) {
  console.error(`Missing ${metaPath} or ${promptPath}. Generate prompts first.`);
  process.exit(1);
}

const meta = JSON.parse(readFileSync(metaPath, "utf8"));
const prompt = readFileSync(promptPath, "utf8");

const PASEO_EXE = process.env.PASEO_EXE || "C:/Program Files (x86)/Paseo/Paseo.exe";
const NODE_RUNNER =
  "C:/Program Files (x86)/Paseo/resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.js";
const CLI_ENTRY =
  "C:/Program Files (x86)/Paseo/resources/app.asar/node_modules/@getpaseo/cli/dist/index.js";

// quickpress-rea seats take their model from the mission's pipeline.json and refuse any other; other missions keep the table.
const model = seatModel(repoRoot, mission, seat);
if (model.refused) {
  console.error(`Refused to spawn ${mission} ${seat} seat for ${slice}: ${model.refused}`);
  process.exit(1);
}
const provider = model.provider;

const args = [
  "run",
  "--no-wait",
  "--json",
  "--cwd",
  meta.worktree,
  "--title",
  meta.seatTitle,
  "--provider",
  provider,
  ...(model.modeId ? ["--mode", model.modeId] : []),
  ...(model.thinkingOptionId ? ["--thinking", model.thinkingOptionId] : []),
  "--env",
  "PASEO_AUTO_PREVIEW=0",
  "--label",
  "kind=factory-seat",
  "--label",
  `seat=${seat}`,
  "--label",
  `factory-slice=${slice}`,
  "--label",
  `factory-mission=${mission}`,
  prompt,
];

const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" };
const result = spawnSync(
  PASEO_EXE,
  ["--disable-warning=DEP0040", NODE_RUNNER, "node-script", CLI_ENTRY, ...args],
  { env, encoding: "utf8", timeout: 120_000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
);

const out = (result.stdout || "").trim();
let created;
try {
  created = JSON.parse(out);
} catch {
  console.error(result.stderr || out || "Paseo run failed");
  process.exit(result.status ?? 1);
}

const agentId = created.agentId ?? created.id;
if (!agentId) {
  console.error("No agent id in Paseo response:", out.slice(0, 500));
  process.exit(1);
}

console.log(JSON.stringify({ agentId, seat, slice, mission }, null, 2));