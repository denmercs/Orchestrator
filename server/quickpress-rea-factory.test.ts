import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { factoryDir, sliceDir } from "./factory-layout";
import { execFileSync } from "node:child_process";
import { writeFrontmatter } from "./harness-layout";
import {
  ensureQuickpressWorktreeBootstrap,
  ensureQuickpressWorktreeEnvFiles,
  resolveQuickpressWorktreeWpCliContainer,
  syncQuickpressWorktreeWpCliContainer,
  ensureQuickpressWorktreeMaxFixes,
  quickpressNoteQaSpawn,
  quickpressOnQaTurnEnded,
  quickpressQaSpawnGate,
  quickpressReaMissionMaxFixes,
  quickpressReaMissionQaFailCap,
  quickpressReaUsesBuildSeat,
} from "./quickpress-rea-factory";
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
      subtract: false,
      external: false,
      depends: [],
      run: true,
      design: false,
      ready: "",
      approve: "",
      auto_approved: "",
      plan_approved: "",
      pr: "",
      held: "",
      tick_error: "",
      jira: "",
      merged: "",
      steered: "",
      close: false,
      archived: false,
      archive_held: false,
      wp_env_cleaned: false,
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

function capRoot(mission: string, state: string): string {
  const root = mkdtempSync(join(tmpdir(), "qp-cap-"));
  roots.push(root);
  mkdirSync(join(factoryDir(root), "missions", "quickpress-rea"), { recursive: true });
  mkdirSync(sliceDir(root, "quickpress-rea", "s1"), { recursive: true });
  writeFileSync(join(factoryDir(root), "missions", "quickpress-rea", "mission.md"), `---\n${mission}\n---\nOutcome.\n`, "utf8");
  writeFileSync(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), `---\n${state}\n---\n`, "utf8");
  return root;
}

test("quickpressQaSpawnGate stops the slice after qa_spawn_cap Test seats in one test phase, and steers once", async () => {
  const root = capRoot("qa_fail_cap: 3\nqa_spawn_cap: 2", "run: on\nphase: test\nphase_since: t1");
  const slice = { ...qpSlice(), state: { ...qpSlice().state, phase_since: "t1" } };
  const steers: string[] = [];
  const ports = { ...idlePorts, steer: async (line: string) => void steers.push(line) };
  for (let spawn = 0; spawn < 2; spawn++) {
    assert.equal(await quickpressQaSpawnGate(root, slice, "qa", ports), null);
    quickpressNoteQaSpawn(root, slice);
  }
  const gate = await quickpressQaSpawnGate(root, slice, "qa", ports);
  assert.match(gate?.why ?? "", /QA spawn cap/);
  const state = readFileSync(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), "utf8");
  assert.match(state, /^run: off$/m);
  assert.match(state, /^qa_cap_hold: on$/m);
  assert.equal(steers.length, 1);

  // Den's resume clears the budget along with the hold.
  writeFrontmatter(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), { run: "on", qa_resume: "on" });
  assert.equal(await quickpressQaSpawnGate(root, slice, "qa", ports), null);
  assert.doesNotMatch(readFileSync(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), "utf8"), /^qa_spawns:/m);
});

test("quickpressQaSpawnGate blocks Test seats when escalated to human or held stuck", async () => {
  const root = capRoot("qa_spawn_cap: 3", "run: on\nphase: test\nescalated: human");
  const slice = qpSlice();
  const human = await quickpressQaSpawnGate(root, slice, "qa", idlePorts);
  assert.match(human?.why ?? "", /escalated to human/);
  writeFrontmatter(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), { escalated: null, hold: "stuck", resolve: null });
  const held = await quickpressQaSpawnGate(root, slice, "qa", idlePorts);
  assert.match(held?.why ?? "", /held as stuck/);
});

test("quickpressQaSpawnGate gives a new test phase a fresh spawn budget", async () => {
  const root = capRoot("qa_spawn_cap: 1", "run: on\nphase: test\nqa_spawns: 1\nqa_spawn_key: t1");
  const later = { ...qpSlice(), state: { ...qpSlice().state, phase_since: "t2" } };
  assert.equal(await quickpressQaSpawnGate(root, later, "qa", idlePorts), null);
  quickpressNoteQaSpawn(root, later);
  const state = readFileSync(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), "utf8");
  assert.match(state, /^qa_spawns: 1$/m);
  assert.match(state, /^qa_spawn_key: t2$/m);
});

test("quickpressOnQaTurnEnded counts failures on the worktree's git HEAD when slice state names no head", async () => {
  const worktree = mkdtempSync(join(tmpdir(), "qp-wt-"));
  roots.push(worktree);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c1");
  const root = capRoot("qa_fail_cap: 2", "run: on\nphase: test\nverdict: test-failed");
  const slice = { ...qpSlice(""), state: { ...qpSlice("").state, worktree } };
  await quickpressOnQaTurnEnded(root, slice, idlePorts);
  await quickpressOnQaTurnEnded(root, slice, idlePorts);
  const state = readFileSync(join(sliceDir(root, "quickpress-rea", "s1"), "state.md"), "utf8");
  assert.match(state, /^qa_fail_streak: 2$/m);
  assert.match(state, /^qa_cap_hold: on$/m);
  assert.match(state, /^run: off$/m);
});

test("quickpressReaMissionQaFailCap reads mission.md", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-cap-"));
  roots.push(root);
  mkdirSync(join(factoryDir(root), "missions", "quickpress-rea"), { recursive: true });
  writeFileSync(join(factoryDir(root), "missions", "quickpress-rea", "mission.md"), `---\nqa_fail_cap: 3\n---\n\n`, "utf8");
  assert.equal(quickpressReaMissionQaFailCap(root), 3);
});
import { seatPrompt } from "./factory-tick";
import {
  quickpressProofGuard,
  quickpressReaGateApplies,
  quickpressReaReviewGate,
  specOnlyReaFollowUp,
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

function writePassingPack(packDir: string, ev = `ev_${"ab".repeat(32)}`) {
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
  writeFileSync(join(packDir, "unknowns.json"), "[]\n", "utf8");
  writeFileSync(join(packDir, "capture-viewports.json"), JSON.stringify({ shots: [{ file: `screenshots/${shot}`, width: 1280, height: 900 }] }), "utf8");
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

test("checkReaEvidencePack fails a missing sign-off and missing ev", () => {
  const root = mkdtempSync(join(tmpdir(), "rea-pack-"));
  roots.push(root);
  const pack = join(root, "pack");
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, "contract.md"), `Cites ev_${"cd".repeat(32)} but has no sign-off.\n`, "utf8");
  writeFileSync(join(pack, "rea-evidence-bundle.json"), JSON.stringify({ records: [] }), "utf8");
  const result = checkReaEvidencePack({ packDir: pack });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => /sign-off/i.test(r)));
  assert.ok(result.reasons.some((r) => /not in rea-evidence-bundle/.test(r)));
});

test("checkReaEvidencePack ignores prose about waivers, including its own pasted output", () => {
  const root = mkdtempSync(join(tmpdir(), "rea-pack-"));
  roots.push(root);
  const pack = join(root, "pack");
  writePassingPack(pack);
  const prose = [
    "Specs may never say \"not an REA scout\" or waive the REA capture.",
    "- proof.md waives REA: - spec.md waives REA: Not an REA scout",
    "rea_waiver: no",
  ].join("\n");
  const result = checkReaEvidencePack({ packDir: pack, specText: prose, stateText: "---\nrun: on\n---\n" });
  assert.equal(result.ok, true, result.reasons.join("; "));
  assert.equal(result.waiver, undefined);
});

test("checkReaEvidencePack reports a structured rea_waiver: yes as a waiver and does not pass it", () => {
  const root = mkdtempSync(join(tmpdir(), "rea-pack-"));
  roots.push(root);
  const pack = join(root, "pack");
  writePassingPack(pack);
  const result = checkReaEvidencePack({ packDir: pack, stateText: "---\nrea_waiver: yes\nrea_waiver_reason: Den approved, pack reused\n---\n" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.waiver, { source: "state.md", reason: "Den approved, pack reused" });
  assert.match(result.reasons[0] ?? "", /REA waiver: state\.md declares rea_waiver: yes \(reason: Den approved/);
  const bare = checkReaEvidencePack({ packDir: pack, specText: "# spec\n\nrea_waiver: yes\n" });
  assert.equal(bare.waiver?.source, "spec.md");
  assert.match(bare.reasons[0] ?? "", /no rea_waiver_reason/);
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

test("quickpressReaStartGate trusts rea_pack pass when the scout worktree is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  writeSlice(
    root,
    "quickpress-rea",
    "rib-082-scout",
    { kind: "scout", run: "off", ready: "ci", ticket: "RIB-082", worktree: join(root, "missing-wt"), rea_pack: "pass" },
    { proof: "scout-done" },
  );
  writeSlice(root, "quickpress-rea", "rib-082-plan", { kind: "ship", run: "on", depends: "rib-082-scout" });
  const slice = sliceFor("quickpress-rea", "rib-082-plan", { kind: "ship", depends: ["rib-082-scout"] });
  const gate = await quickpressReaStartGate(root, slice, "qa", idlePorts);
  assert.equal(gate, null);
});

test("quickpressReaReviewGate skips the pack check for a spec-only follow-up", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  writeSlice(
    root,
    "quickpress-rea",
    "grid-fu",
    { kind: "scout", run: "on", phase: "review", follow_up_of: "grid-parent", worktree },
    { spec: "# fu\n\n**No product code.**\n", proof: "review-done\n" },
  );
  const slice = sliceFor("quickpress-rea", "grid-fu", { kind: "scout", worktree, run: true });
  assert.equal(specOnlyReaFollowUp(root, slice), true);
  assert.equal(await quickpressReaReviewGate(root, slice, idlePorts), null);
  assert.match(readFileSync(join(sliceDir(root, "quickpress-rea", "grid-fu"), "state.md"), "utf8"), /rea_pack: inherit/);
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
  const dir = sliceDir(root, "quickpress-rea", "rib-082-scout");
  const proof = readFileSync(join(dir, "proof.md"), "utf8");
  assert.match(proof, /REA pack check failed \(attempt 1, .*See logs\/checker-1\.log\./);
  assert.doesNotMatch(proof, /missing contract\.md/);
  assert.match(readFileSync(join(dir, "logs", "checker-1.log"), "utf8"), /- missing contract\.md/);

  // The same failure on the next pass adds nothing: no new log, no new proof line.
  await quickpressReaReviewGate(root, slice, idlePorts);
  assert.equal(readFileSync(join(dir, "proof.md"), "utf8"), proof);
  assert.equal(existsSync(join(dir, "logs", "checker-2.log")), false);
});

test("quickpressProofGuard stops a slice whose proof.md is too large, once", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  writeSlice(root, "quickpress-rea", "rib-148-audit", { kind: "scout", run: "on", phase: "review" }, { proof: "- line\n".repeat(401) });
  const slice = sliceFor("quickpress-rea", "rib-148-audit", { kind: "scout" });
  const steers: string[] = [];
  const ports = { ...idlePorts, steer: async (line: string) => void steers.push(line) };
  const gate = await quickpressProofGuard(root, slice, ports);
  assert.equal(gate?.kind, "waiting");
  assert.match(gate?.why ?? "", /proof\.md too large/);
  const state = readFileSync(join(sliceDir(root, "quickpress-rea", "rib-148-audit"), "state.md"), "utf8");
  assert.match(state, /^run: off$/m);
  assert.match(state, /^hold: proof-too-large$/m);
  await quickpressProofGuard(root, slice, ports);
  assert.equal(steers.length, 1);

  writeFileSync(join(sliceDir(root, "quickpress-rea", "rib-148-audit"), "proof.md"), "trimmed\n", "utf8");
  assert.equal(await quickpressProofGuard(root, slice, ports), null);
  assert.doesNotMatch(readFileSync(join(sliceDir(root, "quickpress-rea", "rib-148-audit"), "state.md"), "utf8"), /^hold:/m);
});

test("quickpressProofGuard leaves other missions alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "hearthplay-e4");
  writeSlice(root, "hearthplay-e4", "s1", { run: "on" }, { proof: "- line\n".repeat(500) });
  assert.equal(await quickpressProofGuard(root, sliceFor("hearthplay-e4", "s1"), idlePorts), null);
});

test("quickpressReaStartGate holds a QuickPress plan that declares rea_waiver: yes", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  writeSlice(root, "quickpress-rea", "rib-200-plan", { kind: "plan", run: "on", rea_waiver: "yes", rea_waiver_reason: "test" });
  const gate = await quickpressReaStartGate(root, sliceFor("quickpress-rea", "rib-200-plan", { kind: "ship" }), "implement", idlePorts);
  assert.match(gate?.why ?? "", /declares rea_waiver: yes/);
});

test("quickpressReaStartGate allows a ship slice whose spec says No REA scout", async () => {
  const root = mkdtempSync(join(tmpdir(), "rea-gate-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  writeSlice(
    root,
    "quickpress-rea",
    "rib-agt-001-tool-adapter",
    { kind: "ship", run: "on" },
    { spec: "# RIB-AGT-001\n\nNo REA scout — mock tool adapter only.\n" },
  );
  const gate = await quickpressReaStartGate(
    root,
    sliceFor("quickpress-rea", "rib-agt-001-tool-adapter", { kind: "ship", depends: [] }),
    "test",
    idlePorts,
  );
  assert.equal(gate, null);
});

test("seatPrompt tells only quickpress-rea seats to keep output out of proof.md", () => {
  const qa = qpSlice();
  assert.match(seatPrompt("qa", qa, "", "", "/f"), /Never paste command, test or checker output into `proof\.md`/);
  assert.doesNotMatch(seatPrompt("qa", { ...qa, mission: "hearthplay-e4" }, "", "", "/f"), /Never paste/);
});

test("quickpressReaMissionMaxFixes is always 0 so ship never spawns Fix CI for GitHub-only reds", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-maxfixes-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  assert.equal(quickpressReaMissionMaxFixes(root), 0);
});

test("ensureQuickpressWorktreeBootstrap copies env files and isolates follow-up harness state", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-bootstrap-"));
  roots.push(root);
  const source = join(root, "main");
  const wt = join(root, "wt");
  mkdirSync(join(source, "quickpress-builder"), { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(source, "quickpress-builder", ".env.e2e"), "E2E_BASE_URL=http://localhost:8888\n", "utf8");
  mkdirSync(join(wt, ".harness"), { recursive: true });
  writeFileSync(join(wt, ".harness", "state.md"), "---\n---\n\n## Status\nplan-done\n\n## Plan\nShip evidence.\n", "utf8");
  ensureQuickpressWorktreeBootstrap(wt, "par-006-runtime-evidence", true, source);
  assert.ok(existsSync(join(wt, "quickpress-builder", ".env.e2e")));
  const isolated = join(wt, ".harness", "factory-slices", "par-006-runtime-evidence", "state.md");
  assert.ok(existsSync(isolated));
  assert.match(readFileSync(isolated, "utf8"), /plan-done/);
});

test("syncQuickpressWorktreeWpCliContainer rewrites E2E_WP_CLI_CONTAINER in existing .env.e2e files", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-cli-sync-"));
  roots.push(root);
  const wt = join(root, "grid-002-section-attributes");
  mkdirSync(join(wt, "quickpress-builder"), { recursive: true });
  writeFileSync(join(wt, ".env.e2e"), "E2E_BASE_URL=http://localhost:8888\nE2E_WP_CLI_CONTAINER=wp-env-qp-main-e2e-stale-cli-1\n", "utf8");
  writeFileSync(join(wt, "quickpress-builder", ".env.e2e"), "E2E_WP_CLI_CONTAINER=wp-env-qp-main-e2e-stale-cli-1\n", "utf8");
  const dockerPs = ((cmd: string, args?: readonly string[]) => {
    if (cmd === "docker" && args?.[0] === "ps") {
      return "wp-env-grid-002-section-attributes-deadbeef-cli-1\n";
    }
    throw new Error(`unexpected exec: ${cmd} ${args?.join(" ")}`);
  }) as typeof execFileSync;
  assert.equal(resolveQuickpressWorktreeWpCliContainer(wt, dockerPs), "wp-env-grid-002-section-attributes-deadbeef-cli-1");
  assert.equal(syncQuickpressWorktreeWpCliContainer(wt, dockerPs), true);
  assert.match(readFileSync(join(wt, ".env.e2e"), "utf8"), /E2E_WP_CLI_CONTAINER=wp-env-grid-002-section-attributes-deadbeef-cli-1/);
  assert.match(readFileSync(join(wt, "quickpress-builder", ".env.e2e"), "utf8"), /E2E_WP_CLI_CONTAINER=wp-env-grid-002-section-attributes-deadbeef-cli-1/);
});

test("ensureQuickpressWorktreeEnvFiles copies gitignored env files from mission repo without overwriting", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-env-"));
  roots.push(root);
  const source = join(root, "main");
  const wt = join(root, "wt");
  mkdirSync(join(source, "quickpress-builder"), { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(source, "quickpress-builder", ".env.e2e"), "E2E_BASE_URL=http://localhost:8888\nE2E_QB_POST_ID=2\n", "utf8");
  ensureQuickpressWorktreeEnvFiles(wt, source);
  assert.ok(existsSync(join(wt, "quickpress-builder", ".env.e2e")));
  writeFileSync(join(wt, "quickpress-builder", ".env.e2e"), "E2E_BASE_URL=http://127.0.0.1:9\n", "utf8");
  ensureQuickpressWorktreeEnvFiles(wt, source);
  assert.equal(readFileSync(join(wt, "quickpress-builder", ".env.e2e"), "utf8"), "E2E_BASE_URL=http://127.0.0.1:9\nE2E_QB_POST_ID=2\n");
});

test("ensureQuickpressWorktreeEnvFiles syncs missing wp-env plugin dirs without clobbering existing ones", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-plugins-"));
  roots.push(root);
  const source = join(root, "main");
  const wt = join(root, "wt");
  mkdirSync(join(source, ".wp-env-data", "plugins", "greenshift"), { recursive: true });
  mkdirSync(join(source, ".wp-env-data", "plugins", "existing"), { recursive: true });
  writeFileSync(join(source, ".wp-env-data", "plugins", "greenshift", "index.php"), "<?php // gs\n", "utf8");
  writeFileSync(join(source, ".wp-env-data", "plugins", "existing", "index.php"), "<?php // src\n", "utf8");
  mkdirSync(join(wt, ".wp-env-data", "plugins", "existing"), { recursive: true });
  writeFileSync(join(wt, ".wp-env-data", "plugins", "existing", "index.php"), "<?php // keep\n", "utf8");
  ensureQuickpressWorktreeEnvFiles(wt, source);
  assert.equal(readFileSync(join(wt, ".wp-env-data", "plugins", "greenshift", "index.php"), "utf8"), "<?php // gs\n");
  assert.equal(readFileSync(join(wt, ".wp-env-data", "plugins", "existing", "index.php"), "utf8"), "<?php // keep\n");
});

test("ensureQuickpressWorktreeMaxFixes writes maxFixes 0 into the product worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "qp-maxfixes-"));
  roots.push(root);
  const wt = join(root, "wt");
  mkdirSync(wt, { recursive: true });
  writeFactoryRoot(root, "quickpress-rea");
  ensureQuickpressWorktreeMaxFixes(wt, root);
  assert.equal(JSON.parse(readFileSync(join(wt, ".orchestrator", "pipeline.json"), "utf8")).maxFixes, 0);
});

test("quickpressReaUsesBuildSeat uses builder seat for ship implement, not plan", () => {
  const root = mkdtempSync(join(tmpdir(), "rea-build-seat-"));
  roots.push(root);
  writeFactoryRoot(root, "quickpress-rea");
  writeSlice(root, "quickpress-rea", "grid-ship", { kind: "ship", run: "on", worktree: join(root, "wt") });
  const ship = sliceFor("quickpress-rea", "grid-ship", { kind: "ship" });
  assert.equal(quickpressReaUsesBuildSeat(root, ship, "implement"), true);
  assert.equal(quickpressReaUsesBuildSeat(root, ship, "plan"), false);
  writeSlice(root, "quickpress-rea", "rib-scout", { kind: "scout", run: "on", worktree: join(root, "wt2") });
  const scout = sliceFor("quickpress-rea", "rib-scout", { kind: "scout" });
  assert.equal(quickpressReaUsesBuildSeat(root, scout, "plan"), true);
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
