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
import { readFileSync } from "node:fs";
import {
  checkSliceReaPack,
  quickpressReaGateApplies,
  quickpressReaReviewGate,
  quickpressReaStartGate,
} from "./quickpress-rea-factory";
import { checkReaEvidencePack } from "./quickpress-rea-pack-check";

function writeFactoryRoot(root: string, mission: string) {
  mkdirSync(join(factoryDir(root), "missions", mission), { recursive: true });
  writeFileSync(join(factoryDir(root), "project.md"), "Project.\n", "utf8");
  writeFileSync(join(factoryDir(root), "manager.md"), "---\nagent: mgr\n---\n", "utf8");
  writeFileSync(join(factoryDir(root), "culture.md"), "Culture.\n", "utf8");
  writeFileSync(join(factoryDir(root), "missions", mission, "mission.md"), `---\nqa_fail_cap: 3\n---\nOutcome.\n`, "utf8");
}

function writeSlice(
  root: string,
  mission: string,
  id: string,
  fields: Record<string, string>,
  files: { spec?: string; proof?: string } = {},
) {
  const dir = sliceDir(root, mission, id);
  mkdirSync(dir, { recursive: true });
  const fm = Object.entries({ run: "off", phase: "spec", ...fields })
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  writeFileSync(join(dir, "state.md"), `---\n${fm}\n---\n`, "utf8");
  writeFileSync(join(dir, "spec.md"), files.spec ?? "# spec\n", "utf8");
  writeFileSync(join(dir, "proof.md"), files.proof ?? "", "utf8");
}

function writePassingPack(packDir: string, ev = "ev_" + "ab".repeat(32)) {
  mkdirSync(join(packDir, "screenshots"), { recursive: true });
  const shot = `${ev}__builder-ready.png`;
  writeFileSync(join(packDir, "screenshots", shot), "png", "utf8");
  writeFileSync(
    join(packDir, "contract.md"),
    `# Contract\n\nCite \`${ev}\` and screenshot \`screenshots/${shot}\`.\n\n## REA sign-off (phase 1c exit)\n\n| Check | Result | Evidence / notes |\n|-------|--------|------------------|\n| A1 post identity | pass | ${ev} |\n| B1 meta vs harness | pass | ${ev} |\n| C1 VF-REF-EDITOR shows slice | pass | ${ev} |\n| D1 static vs runtime | pass | ${ev} |\n| Open unknowns | count 0 | none |\n\n**Reviewer:** test, 2026-11-28.\n`,
    "utf8",
  );
  writeFileSync(
    join(packDir, "rea-evidence-bundle.json"),
    JSON.stringify({ records: [{ evidence_id: ev, operation: "capture_browser_scenario" }] }),
    "utf8",
  );
}

function sliceFor(mission: string, id: string, extra: Partial<FactorySlice["state"]> = {}): FactorySlice {
  const base = qpSlice();
  return {
    ...base,
    id,
    mission,
    state: {
      ...base.state,
      phase: "spec",
      kind: extra.kind ?? "ship",
      depends: extra.depends ?? [],
      run: extra.run ?? true,
      ready: extra.ready ?? "",
      worktree: extra.worktree ?? "/tmp/qp",
      head: extra.head ?? "deadbeef",
    },
    proof: extra.ready ? "done" : "",
  };
}

const idlePorts = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle" } }) }) } };

test("checkReaEvidencePack passes a complete pack", () => {
  const root = mkdtempSync(join(tmpdir(), "rea-pack-"));
  roots.push(root);
  const pack = join(root, "pack");
  writePassingPack(pack);
  const result = checkReaEvidencePack({ packDir: pack });
  assert.equal(result.ok, true, result.reasons.join("; "));
});

test("checkReaEvidencePack fails a missing sign-off, missing ev, and a waiver", () => {
  const root = mkdtempSync(join(tmpdir(), "rea-pack-"));
  roots.push(root);
  const pack = join(root, "pack");
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, "contract.md"), "Cites ev_" + "cd".repeat(32) + " but has no sign-off.\n", "utf8");
  writeFileSync(join(pack, "rea-evidence-bundle.json"), JSON.stringify({ records: [] }), "utf8");
  const result = checkReaEvidencePack({
    packDir: pack,
    specText: "Not an REA scout — survey QuickPress only.\n",
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => /sign-off/i.test(r)));
  assert.ok(result.reasons.some((r) => /not in rea-evidence-bundle/.test(r)));
  assert.ok(result.reasons.some((r) => /waives REA/.test(r)));
});

test("quickpressReaStartGate does not block a non-QuickPress mission", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "hearthplay-e4");
  writeSlice(root, "hearthplay-e4", "other-plan", { kind: "plan", run: "on", depends: "" });
  const slice = sliceFor("hearthplay-e4", "other-plan", { kind: "scout", depends: [] });
  assert.equal(quickpressReaGateApplies(root, slice), false);
  const gate = await quickpressReaStartGate(root, slice, "implement", idlePorts);
  assert.equal(gate, null);
});

test("quickpressReaStartGate blocks a QuickPress plan with no REA scout in depends", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  writeSlice(root, "quickpress-rea", "rib-082-plan", { kind: "plan", run: "on", depends: "rib-090-plan" });
  writeSlice(root, "quickpress-rea", "rib-090-plan", { kind: "ship", run: "off", ready: "ci" }, { proof: "merged" });
  const slice = sliceFor("quickpress-rea", "rib-082-plan", { kind: "scout", depends: ["rib-090-plan"] });
  const gate = await quickpressReaStartGate(root, slice, "implement", idlePorts);
  assert.equal(gate?.kind, "waiting");
  assert.match(gate?.why ?? "", /does not include an REA scout/);
});

test("quickpressReaStartGate allows a QuickPress plan when its scout is done and the pack passes", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  const worktree = join(root, "wt");
  const pack = join(worktree, ".harness", "initiatives", "bricks-parity-rea-rework", "evidence", "RIB-082");
  writePassingPack(pack);
  writeSlice(root, "quickpress-rea", "rib-082-scout", {
    kind: "scout",
    run: "off",
    ready: "review",
    ticket: "RIB-082",
    worktree,
  }, { proof: "scout-done" });
  writeSlice(root, "quickpress-rea", "rib-082-plan", { kind: "plan", run: "on", depends: "rib-082-scout", worktree });
  const slice = sliceFor("quickpress-rea", "rib-082-plan", { kind: "scout", depends: ["rib-082-scout"], worktree });
  const gate = await quickpressReaStartGate(root, slice, "implement", idlePorts);
  assert.equal(gate, null);
});

test("quickpressReaReviewGate keeps a QuickPress scout in review when the pack fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness", "initiatives", "bricks-parity-rea-rework", "evidence", "RIB-082"), { recursive: true });
  writeSlice(root, "quickpress-rea", "rib-082-scout", {
    kind: "scout",
    run: "on",
    phase: "review",
    ticket: "RIB-082",
    worktree,
  }, { proof: "not done" });
  const slice = sliceFor("quickpress-rea", "rib-082-scout", { kind: "scout", worktree, run: true });
  const gate = await quickpressReaReviewGate(root, slice, idlePorts);
  assert.equal(gate?.kind, "waiting");
  assert.match(gate?.why ?? "", /pack check failed/);
  const proof = readFileSync(join(sliceDir(root, "quickpress-rea", "rib-082-scout"), "proof.md"), "utf8");
  assert.match(proof, /REA pack check failed/);
});

test("quickpressReaReviewGate does not hold a non-QuickPress scout", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "hearthplay-e4");
  writeSlice(root, "hearthplay-e4", "other-scout", { kind: "scout", run: "on", phase: "review" });
  const slice = sliceFor("hearthplay-e4", "other-scout", { kind: "scout" });
  const gate = await quickpressReaReviewGate(root, slice, idlePorts);
  assert.equal(gate, null);
});
