import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { factoryDir, sliceDir } from "./factory-layout";
import { quickpressQaSpawnGate, quickpressReaMissionQaFailCap } from "./quickpress-rea-factory";
import type { FactorySlice } from "../shared/factory";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function qpSlice(head = "deadbeef"): FactorySlice {
  return {
    id: "s1",
    mission: "quickpress-rea",
    state: {
      phase: "test",
      seat: "",
      agent: "",
      attempt: 1,
      worktree: "/tmp/qp",
      workspace: "",
      story: "",
      kind: "ship",
      depends: [],
      run: true,
      design: false,
      ready: "",
      approve: "",
      pr: "",
      held: "",
      jira: "",
      merged: "",
      steered: "",
      close: false,
      archived: false,
      archive_held: false,
      paths: [],
      prompt: "",
      prompt_what: "",
      prompt_since: "",
      prompt_steered: "",
      phase_since: "",
      idle_since: "",
      build_nudged: false,
      stall: "",
      head,
      repo: "",
    },
    spec: "",
    design: "",
    proof: "",
  };
}

test("quickpressQaSpawnGate blocks when authoritative QA is running", async () => {
  const root = mkdtempSync(join(tmpdir(), "qp-cap-"));
  roots.push(root);
  mkdirSync(sliceDir(root, "quickpress-rea", "s1"), { recursive: true });
  writeFileSync(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), `---\nrun: on\nphase: test\nqa_agent_authoritative_1: auth-1\n---\n`, "utf8");
  const ports = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: { status: id === "auth-1" ? "running" : "idle" } }),
      }),
    },
  };
  const gate = await quickpressQaSpawnGate(root, qpSlice(), "qa", ports);
  assert.equal(gate?.kind, "waiting");
  assert.match(gate?.why ?? "", /authoritative QA/);
});

test("quickpressQaSpawnGate blocks after qa_fail_streak reaches cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "qp-cap-"));
  roots.push(root);
  mkdirSync(join(factoryDir(root), "missions", "quickpress-rea"), { recursive: true });
  mkdirSync(sliceDir(root, "quickpress-rea", "s1"), { recursive: true });
  writeFileSync(join(factoryDir(root), "missions", "quickpress-rea", "mission.md"), `---\nqa_fail_cap: 3\n---\nOutcome.\n`, "utf8");
  writeFileSync(
    join(sliceDir(root, "quickpress-rea", "s1"), "state.md"),
    `---\nrun: on\nphase: test\nqa_fail_streak: 3\nqa_fail_head: deadbeef\nhead: deadbeef\n---\n`,
    "utf8",
  );
  const ports = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle" } }) }) } };
  const gate = await quickpressQaSpawnGate(root, qpSlice(), "qa", ports);
  assert.equal(gate?.kind, "waiting");
  assert.match(gate?.why ?? "", /cap/);
});

test("quickpressReaMissionQaFailCap reads mission.md", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-cap-"));
  roots.push(root);
  mkdirSync(join(factoryDir(root), "missions", "quickpress-rea"), { recursive: true });
  writeFileSync(join(factoryDir(root), "missions", "quickpress-rea", "mission.md"), `---\nqa_fail_cap: 3\n---\n\n`, "utf8");
  assert.equal(quickpressReaMissionQaFailCap(root), 3);
});