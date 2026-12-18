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
import { resolvePaseoSpawn } from "./paseo-cli.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliArgs = process.argv.slice(2);
const missionId = cliArgs[0];
if (!missionId || missionId.startsWith("--")) {
  console.error("Usage: node scripts/spawn-factory-mission-manager.mjs <mission-id> [--workspace <wks_id>] [--provider <provider/model>]");
  process.exit(1);
}

const flagValue = (flag) => {
  const idx = cliArgs.indexOf(flag);
  return idx >= 0 ? cliArgs[idx + 1] : undefined;
};
const workspace = flagValue("--workspace");
const providerFlag = flagValue("--provider");

const missionFile = join(repoRoot, ".harness", "factory", "missions", missionId, "mission.md");
if (!existsSync(missionFile)) {
  console.error(`Missing ${missionFile}. Copy templates/factory/missions/${missionId} first.`);
  process.exit(1);
}

const bannedManagerModel = (provider) => /sonnet/i.test(provider ?? "");

function resolveManagerModel() {
  if (providerFlag?.trim()) return { provider: providerFlag.trim() };
  const pipelineFile = join(repoRoot, ".harness", "factory", "missions", missionId, "pipeline.json");
  if (existsSync(pipelineFile)) {
    try {
      const pipeline = JSON.parse(readFileSync(pipelineFile, "utf8").replace(/^\uFEFF/, ""));
      const entry = pipeline?.seats?.manager ?? pipeline?.steps?.plan;
      if (entry?.provider?.trim() && !bannedManagerModel(entry.provider)) {
        return {
          provider: entry.provider.trim(),
          ...(typeof entry.modeId === "string" ? { modeId: entry.modeId } : {}),
          ...(typeof entry.thinkingOptionId === "string" ? { thinkingOptionId: entry.thinkingOptionId } : {}),
        };
      }
    } catch {
      // fall through to manager.md
    }
  }
  const managerFile = join(repoRoot, ".harness", "factory", "manager.md");
  if (existsSync(managerFile)) {
    const match = /^model:\s*(.+?)\s*$/m.exec(readFileSync(managerFile, "utf8"));
    const model = match?.[1]?.trim();
    if (model && !bannedManagerModel(model)) return { provider: model };
  }
  return null;
}

function paseo(args) {
  const invocation = resolvePaseoSpawn(args);
  return spawnSync(invocation.command, invocation.args, {
    env: invocation.env,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
}

const model = resolveManagerModel();
if (!model) {
  console.error(`No non-Sonnet manager model found. Set --provider, pipeline.json (seats.manager/steps.plan), or manager.md model:.`);
  process.exit(1);
}
if (bannedManagerModel(model.provider)) {
  console.error(`Refused banned Sonnet manager model: ${model.provider}`);
  process.exit(1);
}
const prefix = model.provider.split("/")[0];
const modeId = model.modeId ?? (prefix === "antigravity" ? "full-access" : prefix === "claude" ? "auto" : undefined);

const args = [
  "run",
  "--no-wait",
  "--json",
  "--cwd",
  repoRoot,
  "--title",
  `Factory manager (${missionId})`,
  "--provider",
  model.provider,
  ...(modeId ? ["--mode", modeId] : []),
  ...(model.thinkingOptionId ? ["--thinking", model.thinkingOptionId] : []),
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