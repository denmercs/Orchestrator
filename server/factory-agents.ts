import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { FACTORY_AGENTS_FILE, type FactoryAgentRole } from "./context-telemetry";
import { readFactory } from "./factory-layout";

// The factory's managers by agent id: the factory-wide manager (`manager.md`) and each mission's own (`manager:` in its
// mission.md). Their sessions carry no seat labels, so without this their turns land in telemetry under no story.
export function factoryAgentRoles(root: string): Record<string, FactoryAgentRole> {
  const roles: Record<string, FactoryAgentRole> = {};
  const factory = readFactory(root);
  if (factory.manager.agent) roles[factory.manager.agent] = { role: "manager", mission: null };
  for (const mission of factory.missions) if (mission.manager) roles[mission.manager] = { role: "manager", mission: mission.id };
  return roles;
}

// Merges this factory's managers into the shared file, only when something changed. Other repos' entries stay.
export function noteFactoryAgents(root: string, file: string = FACTORY_AGENTS_FILE): void {
  const ours = factoryAgentRoles(root);
  if (!Object.keys(ours).length) return;
  const current = readRoles(file);
  const merged = { ...current, ...ours };
  if (JSON.stringify(merged) === JSON.stringify(current)) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

function readRoles(file: string): Record<string, FactoryAgentRole> {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, FactoryAgentRole>) : {};
  } catch {
    return {};
  }
}

// A reader that re-reads the file only when it changed, for the context watch's every turn end.
export function factoryAgentLookup(file: string = FACTORY_AGENTS_FILE): (agentId: string) => FactoryAgentRole | null {
  let stamp = -1;
  let roles: Record<string, FactoryAgentRole> = {};
  return (agentId) => {
    const mtime = existsSync(file) ? statSync(file).mtimeMs : 0;
    if (mtime !== stamp) {
      stamp = mtime;
      roles = mtime ? readRoles(file) : {};
    }
    return roles[agentId] ?? null;
  };
}
