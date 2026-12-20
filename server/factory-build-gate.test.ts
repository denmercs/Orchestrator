import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { type FactorySlice, parseSliceState } from "../shared/factory";
import { addedLines, buildGateCheckCommand, buildGateProblems, evidenceGateEnabled, formatCheckCommand, runFormatCheck, skipProblems } from "./factory-build-gate";
import { sliceDir } from "./factory-layout";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { frontmatter } from "./harness-layout";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};
const fields = (file: string) => frontmatter(readFileSync(file, "utf8"));

// A one-slice REA scout in build whose builder wrote build-done and ended its turn.
function factory({ missionMeta = "round_cap: 3", state = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gate-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", "quickpress-rea", "mission.md"), `---\n${missionMeta}\n---\nOutcome: one slice lands.\n`);
  const dir = sliceDir(root, "quickpress-rea", "s1");
  put(join(dir, "spec.md"), "Capture the advanced tab.\n");
  put(join(dir, "proof.md"), "build-done\n");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nkind: scout\nworktree: ${worktree}\nagent: b1\nseat: builder\n${state}\n---\n`);
  return { root, worktree, dir, stateFile: join(dir, "state.md") };
}

function ports(gate: string[]) {
  const sent: string[] = [];
  const paseo: TickPaseo = {
    commit: async () => true,
    send: async (_id, text) => void sent.push(text),
    buildGate: async () => gate,
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle", attentionReason: "finished" } }) }),
      create: async () => ({ id: "new" }),
    } as unknown as TickPaseo["agents"],
  };
  return { paseo, sent };
}

test("a failing build gate keeps the slice in build, writes the fix list and tells the builder; no round is spent", async () => {
  // Arrange: a finished scout build whose format check fails
  const { root, dir, stateFile } = factory();
  const { paseo, sent } = ports(["format check failed (`biome check`)"]);
  // Act
  const result = await runFactoryTick(root, paseo);
  // Assert: waiting in build, the list saved and sent, a new build-done needed, no failed round
  assert.equal(result.kind, "waiting");
  const state = fields(stateFile);
  assert.equal(state.phase, "build");
  assert.equal(state.build_done_seen, "1");
  assert.equal(state.failed_rounds, undefined);
  assert.match(readFileSync(join(dir, "fix-list.md"), "utf8"), /Build gate[\s\S]*format check failed/);
  assert.match(sent.join("\n"), /format check failed[\s\S]*new `build-done`/);
});

test("a passing build gate moves the build to test and clears the last fix list", async () => {
  // Arrange: a fix list left from an earlier gate failure
  const { root, dir, stateFile } = factory();
  put(join(dir, "fix-list.md"), "Build gate: old\n");
  const { paseo } = ports([]);
  // Act
  const result = await runFactoryTick(root, paseo);
  // Assert
  assert.deepEqual(result, { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(fields(stateFile).phase, "test");
  assert.equal(existsSync(join(dir, "fix-list.md")), false);
});

test("the format command comes from the mission; a slice can turn it off", () => {
  // Arrange
  const on = factory({ missionMeta: "format_check: npx biome check --changed --since={base}" });
  const off = factory({ missionMeta: "format_check: npx biome check", state: "format_check: off" });
  const slice = (stateFile: string): FactorySlice => ({ id: "s1", mission: "quickpress-rea", state: parseSliceState(fields(stateFile)), spec: "", design: "", proof: "" });
  // Act + Assert
  assert.equal(formatCheckCommand(on.root, slice(on.stateFile)), "npx biome check --changed --since={base}");
  assert.equal(formatCheckCommand(off.root, slice(off.stateFile)), "");
});

test("the format command passes on exit 0 and reports its output otherwise, with {base} filled in", async () => {
  // Arrange
  const dir = mkdtempSync(join(tmpdir(), "fmt-"));
  roots.push(dir);
  // Act
  const pass = await runFormatCheck(dir, `node -e "process.exit(0)"`, "abc123");
  const fail = await runFormatCheck(dir, `node -e "console.log('since {base}'); process.exit(1)"`, "abc123");
  // Assert
  assert.equal(pass, null);
  assert.match(fail ?? "", /since abc123/);
});

test("ship-proven skips must carry the follow-up tag and must not skip a test that exists on the base branch", () => {
  // Arrange: a diff that adds three skips to a spec file and one to a non-test file
  const diff = [
    "+++ b/e2e/panel.spec.ts",
    `+test.fixme("sticky paints on the canvas TODO(rib-157-e2e)", async () => {`,
    `+test.skip("group position persists", async () => {`,
    `+test.fixme("new sticky witness", async () => {`,
    "+++ b/src/notes.ts",
    `+// test.skip("not a test file")`,
  ].join("\n");
  const base = (file: string) => (file === "e2e/panel.spec.ts" ? `test("group position persists", async () => {});` : "");
  // Act
  const problems = skipProblems(addedLines(diff), "rib-157-e2e", base);
  // Assert: the tagged new skip is fine; the existing test's skip breaks both rules; the untagged new skip breaks one
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.match(problems.join("\n"), /without `TODO\(rib-157-e2e\)`.*group position persists/);
  assert.match(problems.join("\n"), /skips "group position persists", which already exists on the base branch/);
  assert.match(problems.join("\n"), /without `TODO\(rib-157-e2e\)`.*new sticky witness/);
});

test("buildGateCheckCommand reads mission build_gate_check and lets slice turn it off", () => {
  const on = factory({ missionMeta: 'build_gate_check: node -e "process.exit(0)"' });
  const off = factory({ missionMeta: 'build_gate_check: node -e "process.exit(1)"', state: "build_gate_check: off" });
  const slice = (stateFile: string): FactorySlice => ({ id: "s1", mission: "quickpress-rea", state: parseSliceState(fields(stateFile)), spec: "", design: "", proof: "" });
  assert.equal(buildGateCheckCommand(on.root, slice(on.stateFile)), 'node -e "process.exit(0)"');
  assert.equal(buildGateCheckCommand(off.root, slice(off.stateFile)), "");
});

function gitUiShipSlice(mission = "quickpress-rea", missionMeta = "", stateMeta = "") {
  const root = mkdtempSync(join(tmpdir(), "gate-ev-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  execFileSync("git", ["config", "user.email", "t@test"], { cwd: worktree });
  execFileSync("git", ["config", "user.name", "t"], { cwd: worktree });
  put(join(worktree, "package.json"), JSON.stringify({ scripts: { start: "node index.js" } }));
  put(join(worktree, "app.tsx"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: worktree });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: worktree });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: worktree });
  put(join(worktree, "app.tsx"), "export const a = 2;\n");
  execFileSync("git", ["add", "."], { cwd: worktree });
  execFileSync("git", ["commit", "-qm", "change"], { cwd: worktree });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
  const home = join(root, ".harness", "factory");
  put(join(home, "missions", mission, "mission.md"), `---\n${missionMeta}\n---\nOutcome: ok.\n`);
  const dir = sliceDir(root, mission, "s1");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nkind: ship\nworktree: ${worktree}\n${stateMeta}\n---\n`);
  const slice: FactorySlice = { id: "s1", mission, state: parseSliceState(fields(join(dir, "state.md"))), spec: "", design: "", proof: "" };
  return { root, worktree, head, slice };
}

test("buildGateProblems runs build_gate_check and fails when it exits non-zero", async () => {
  const fail = gitUiShipSlice("m1", 'build_gate_check: node -e "console.log(\'boom\'); process.exit(1)"', "evidence_gate: off");
  const bad = await buildGateProblems(fail.root, fail.slice);
  assert.equal(bad.length, 1);
  assert.match(bad[0], /build gate check failed/);
  assert.match(bad[0], /boom/);
  const pass = gitUiShipSlice("m1", 'build_gate_check: node -e "process.exit(0)"', "evidence_gate: off");
  assert.deepEqual(await buildGateProblems(pass.root, pass.slice), []);
});

test("buildGateProblems catches stale UI runtime evidence and skips when fresh, off, or non-UI", async () => {
  const stale = gitUiShipSlice("quickpress-rea");
  put(join(stale.worktree, ".harness", "evidence", "run-s1.json"), JSON.stringify({ sha: "deadbeef", ok: true }));
  assert.equal(evidenceGateEnabled(stale.root, stale.slice), true);
  const bad = await buildGateProblems(stale.root, stale.slice);
  assert.equal(bad.length, 1);
  assert.match(bad[0], /runtime evidence check failed.*stale/);

  put(join(stale.worktree, ".harness", "evidence", "run-s1.json"), JSON.stringify({ sha: stale.head, ok: true }));
  assert.deepEqual(await buildGateProblems(stale.root, stale.slice), []);

  const disabled = gitUiShipSlice("quickpress-rea", "", "evidence_gate: off");
  put(join(disabled.worktree, ".harness", "evidence", "run-s1.json"), JSON.stringify({ sha: "deadbeef", ok: true }));
  assert.equal(evidenceGateEnabled(disabled.root, disabled.slice), false);
  assert.deepEqual(await buildGateProblems(disabled.root, disabled.slice), []);

  const nonUi = gitUiShipSlice("quickpress-rea");
  execFileSync("git", ["reset", "--hard", "origin/main"], { cwd: nonUi.worktree });
  put(join(nonUi.worktree, "server.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: nonUi.worktree });
  execFileSync("git", ["commit", "-qm", "non-ui"], { cwd: nonUi.worktree });
  assert.deepEqual(await buildGateProblems(nonUi.root, nonUi.slice), []);
});
