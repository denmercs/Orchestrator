import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { factoryAgentLookup, factoryAgentRoles, noteFactoryAgents } from "./factory-agents";
import { factoryDir } from "./factory-layout";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

function setup() {
  const root = mkdtempSync(join(tmpdir(), "agents-"));
  roots.push(root);
  put(join(factoryDir(root), "project.md"), "Ship it.\n");
  put(join(factoryDir(root), "manager.md"), "---\nagent: top-manager\n---\n");
  put(join(factoryDir(root), "missions", "m1", "mission.md"), "---\nmanager: m1-manager\n---\nOutcome: x.\n");
  put(join(factoryDir(root), "missions", "m2", "mission.md"), "Outcome: y.\n");
  return root;
}

test("the factory's managers and supervisors are listed by agent id, with their mission", () => {
  // Arrange + Act
  const root = setup();
  put(join(factoryDir(root), "manager.md"), "---\nagent: top-manager\nsupervisor: top-supervisor\n---\n");
  put(join(factoryDir(root), "missions", "m1", "mission.md"), "---\nmanager: m1-manager\nsupervisor: m1-supervisor\n---\nOutcome: x.\n");
  const roles = factoryAgentRoles(root);
  // Assert: factory-wide entries have no mission; mission entries name it
  assert.deepEqual(roles, {
    "top-manager": { role: "manager", mission: null },
    "top-supervisor": { role: "supervisor", mission: null },
    "m1-manager": { role: "manager", mission: "m1" },
    "m1-supervisor": { role: "supervisor", mission: "m1" },
  });
});

test("noting merges into the shared file and keeps other repos' entries; the lookup reads it", () => {
  // Arrange: a file that already lists another repo's manager
  const root = setup();
  const file = join(root, "factory-agents.json");
  writeFileSync(file, JSON.stringify({ other: { role: "manager", mission: "x" } }));
  // Act
  noteFactoryAgents(root, file);
  const lookup = factoryAgentLookup(file);
  // Assert
  const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(saved).sort(), ["m1-manager", "other", "top-manager"]);
  assert.deepEqual(lookup("m1-manager"), { role: "manager", mission: "m1" });
  assert.equal(lookup("nobody"), null);
});
