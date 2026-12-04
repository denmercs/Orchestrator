import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { type FactorySlice, parseSliceState } from "../shared/factory";
import { addedLines, formatCheckCommand, runFormatCheck, skipProblems } from "./factory-build-gate";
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
