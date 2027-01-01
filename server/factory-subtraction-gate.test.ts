import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSlice, sliceDir } from "./factory-layout";
import { gateFactorySubtraction, recordSliceNetLines } from "./factory-subtraction-gate";
import { SUBTRACT_BODY } from "./subtraction-gate";
import { frontmatter } from "./harness-layout";
import { readFileSync } from "node:fs";

// A fixture repo: main holds a.ts (3 lines) and old.ts (5 lines); the slice adds 10 source lines and a test, deletes
// old.ts (-5), and merges --no-ff. The factory root holds the slice's state.md and a linked story file.
function mergedSlice() {
  const dir = mkdtempSync(join(tmpdir(), "factory-net-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "server"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const put = (file: string, lines: number) => writeFileSync(join(repo, file), "x\n".repeat(lines));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  put("server/a.ts", 3);
  put("server/old.ts", 5);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "slice");
  put("server/a.ts", 13);
  put("server/a.test.ts", 40);
  git("rm", "-q", "server/old.ts");
  git("add", ".");
  git("commit", "-q", "-m", "slice");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge slice", "slice");
  const mergeCommit = git("rev-parse", "HEAD");
  git("checkout", "-q", "slice");
  const root = join(dir, "root");
  const story = join(dir, "01-story.md");
  writeFileSync(story, "---\nid: S1\ntitle: Demo\nstatus: merged\nbase: main\n---\n\n## Goal\n", "utf8");
  const folder = sliceDir(root, "m", "s1");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "state.md"), `---\nphase: done\nkind: ship\nworktree: ${repo}\nstory: ${story}\n---\n`, "utf8");
  return { root, story, mergeCommit, folder, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("recordSliceNetLines writes net_lines to the slice and net_lines + net_from factory to its story", () => {
  // Arrange
  const m = mergedSlice();
  try {
    // Act
    recordSliceNetLines(m.root, readSlice(m.root, "m", "s1"), m.mergeCommit);

    // Assert: +10 source -5 source, tests not counted
    assert.equal(frontmatter(readFileSync(join(m.folder, "state.md"), "utf8")).net_lines, "5");
    const story = frontmatter(readFileSync(m.story, "utf8"));
    assert.equal(story.net_lines, "5");
    assert.equal(story.net_from, "factory");
  } finally {
    m.done();
  }
});

// A factory root with mission `m` and merged slices of the given net_lines, merged at increasing times.
function gateRoot(missionMd = "---\nmanager: x\n---\nOutcome\n") {
  const root = mkdtempSync(join(tmpdir(), "factory-gate-"));
  const mission = join(root, ".harness", "factory", "missions", "m");
  mkdirSync(join(mission, "slices"), { recursive: true });
  writeFileSync(join(mission, "mission.md"), missionMd, "utf8");
  const slice = (id: string, net: number, merged: string, extra = "") => {
    const dir = sliceDir(root, "m", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.md"), `---\nphase: done\nkind: ship\nnet_lines: ${net}\nmerged: ${merged}\n${extra}---\n`, "utf8");
  };
  const subtractIds = () => readdirSync(join(mission, "slices")).filter((id) => id.startsWith("subtract"));
  return { root, slice, subtractIds, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("gateFactorySubtraction is off for line 0 and for subtraction_gate: off, and clear under the line", () => {
  // Arrange
  const over = gateRoot();
  const disabled = gateRoot("---\nmanager: x\nsubtraction_gate: off\n---\nOutcome\n");
  try {
    over.slice("a", 600, "2026-01-01T00:00:00Z");
    disabled.slice("a", 600, "2026-01-01T00:00:00Z");

    // Act and Assert: the same 600 lines are ignored when off, and fine under a higher line
    assert.equal(gateFactorySubtraction(over.root, "m", 0), "off");
    assert.equal(gateFactorySubtraction(disabled.root, "m", 500), "off");
    assert.equal(gateFactorySubtraction(over.root, "m", 1000), "clear");
    assert.deepEqual([over.subtractIds(), disabled.subtractIds()], [[], []]);
  } finally {
    over.done();
    disabled.done();
  }
});

test("gateFactorySubtraction files one subtract slice over the line, waits while it is open, and clears after it merges", () => {
  // Arrange
  const g = gateRoot();
  try {
    g.slice("a", 400, "2026-01-01T00:00:00Z");
    g.slice("b", 300, "2026-01-02T00:00:00Z");

    // Act and Assert: over the line files exactly one slice
    assert.equal(gateFactorySubtraction(g.root, "m", 500), "filed");
    assert.deepEqual(g.subtractIds(), ["subtract"]);
    const folder = sliceDir(g.root, "m", "subtract");
    assert.equal(readSlice(g.root, "m", "subtract").spec, SUBTRACT_BODY);
    assert.ok(existsSync(join(folder, "spec.md")));
    const state = frontmatter(readFileSync(join(folder, "state.md"), "utf8"));
    assert.equal(state.kind, "ship");
    assert.equal(state.run, "on");
    assert.equal(state.shape, "subtract");
    assert.equal(state.discovered_from, "subtraction-gate");

    // A second call while it is open files nothing
    assert.equal(gateFactorySubtraction(g.root, "m", 500), "waiting");
    assert.deepEqual(g.subtractIds(), ["subtract"]);

    // The subtract slice merges; a later slice under the line counts alone
    g.slice("subtract", -50, "2026-01-03T00:00:00Z", "shape: subtract\n");
    g.slice("c", 100, "2026-01-04T00:00:00Z");
    assert.equal(gateFactorySubtraction(g.root, "m", 500), "clear");
    assert.deepEqual(g.subtractIds(), ["subtract"]);

    // Over the line again: the next one is subtract-2
    g.slice("d", 450, "2026-01-05T00:00:00Z");
    assert.equal(gateFactorySubtraction(g.root, "m", 500), "filed");
    assert.deepEqual(g.subtractIds(), ["subtract", "subtract-2"]);
  } finally {
    g.done();
  }
});
