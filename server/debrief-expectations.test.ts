import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { pairExpectations } from "./debrief-expectations";
import { renderDebrief } from "./debrief-render";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

type Built = { text: string; match: "match" | "differs"; scenario?: string };

// This repo has no node:test file, so every render carries this one line.
const NO_SCENARIOS = "scenarios: no node:test file in this PR, so none were recorded";

// A repo with one commit; `expectations` is the text of .harness/debrief/expectations.md, absent when undefined.
// The file is read from disk, so it is written after the commit and never part of the diff.
const render = async (expectations: string | undefined, built: Built[]) => {
  const worktree = tmp("exp-repo-");
  git(worktree, "init", "-q", "-b", "main");
  writeFileSync(join(worktree, "a.ts"), "one\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "base");
  const head = git(worktree, "rev-parse", "HEAD");
  if (expectations !== undefined) {
    mkdirSync(join(worktree, ".harness", "debrief"), { recursive: true });
    writeFileSync(join(worktree, ".harness", "debrief", "expectations.md"), expectations);
  }
  const notesFile = join(tmp("n-"), "notes.json");
  writeFileSync(notesFile, JSON.stringify({ version: 1, summary: "s", stops: [], notes: [], boxes: [], built }));
  const result = await renderDebrief({ worktree, base: "main", head, notesFile, outDir: join(tmp("out-"), "o") });
  const html = readFileSync(result.file, "utf8");
  const section = /<section id="expectations">([\s\S]*?)<\/section>/.exec(html)![1]!;
  const data = JSON.parse(/id="debrief-data">([\s\S]*?)<\/script>/.exec(html)![1]!);
  return { html, section, data, problems: result.problems };
};

test("each expectation line is shown beside its built row, with the scenario and match or differs", async () => {
  // Arrange: two lines (one with a list marker) and two built rows, the second differing.
  const { section, problems } = await render("- Saves the draft\n\n2. Warns on empty\n", [
    { text: "Saves the draft on blur", match: "match", scenario: "draft > saves" },
    { text: "Warns only after submit", match: "differs", scenario: "form > warns <late>" },
  ]);
  // Assert: markers are stripped, both pairs show, the scenario is plain escaped text.
  for (const text of ["Saves the draft", "Saves the draft on blur", "Warns on empty", "Warns only after submit", "draft &gt; saves", "form &gt; warns &lt;late&gt;", "match", "differs"]) {
    assert.ok(section.includes(text), text);
  }
  assert.ok(!section.includes("- Saves") && !section.includes("2. Warns"), "markers are stripped");
  assert.ok(!section.includes("Coming soon"));
  assert.deepEqual(problems, [NO_SCENARIOS]);
});

test("the pairs are in the embedded data", async () => {
  // Act
  const { data } = await render("Saves the draft\n", [{ text: "Saves it", match: "match" }]);
  // Assert
  assert.deepEqual(data.expectations.rows, [{ built: { match: "match", text: "Saves it" }, expected: "Saves the draft" }]);
});

test("a differs row with no scenario adds a problem line", async () => {
  // Act: the built row differs and names no scenario.
  const { problems, section } = await render("Saves the draft\n", [{ text: "Saves it late", match: "differs" }]);
  // Assert: flagged, and still shown.
  assert.ok(problems.some((p) => /differs/.test(p) && /scenario/.test(p)), problems.join("|"));
  assert.ok(section.includes("Saves it late"));
});

test("an expectation with no built row says nothing was built and adds a problem line", async () => {
  // Act: two expectations, one built row.
  const { problems, section } = await render("First\nSecond\n", [{ text: "Did first", match: "match" }]);
  // Assert: the unpaired line says so and is flagged once.
  assert.ok(section.includes("Nothing built for this line"));
  assert.ok(section.includes("Second"));
  assert.equal(problems.filter((p) => /Second/.test(p)).length, 1, problems.join("|"));
});

test("an extra built row shows with an empty left cell", async () => {
  // Act: one expectation, two built rows.
  const { section, problems } = await render("Only one\n", [
    { text: "Did one", match: "match" },
    { text: "Did a bonus thing", match: "match" },
  ]);
  // Assert: the extra row shows with an empty expected cell, not a problem.
  assert.ok(section.includes("Did a bonus thing"));
  assert.ok(section.includes("<td></td>"));
  assert.deepEqual(problems, [NO_SCENARIOS]);
});

test("with no expectations file the section says none were saved", async () => {
  // Act
  const { section, problems } = await render(undefined, [{ text: "Did one", match: "match" }]);
  // Assert
  assert.ok(section.includes("No expectations were saved at plan approval."));
  assert.deepEqual(problems, [NO_SCENARIOS]);
});

test("a differs row with no scenario adds a problem line even when no expectations file was saved", async () => {
  // Act
  const { problems } = await render(undefined, [{ text: "Did it late", match: "differs" }]);
  // Assert
  assert.ok(problems.some((p) => /differs/.test(p) && /scenario/.test(p)), problems.join("|"));
});

test("pairExpectations skips the no-scenario line for a stripped differs row but keeps it for another", () => {
  // Arrange: both rows differ and name no scenario; the first had its ref stripped earlier
  const built: Built[] = [
    { text: "Stripped", match: "differs" },
    { text: "Bare", match: "differs" },
  ];
  // Act
  const { problems } = pairExpectations(null, built, [0]);
  // Assert
  assert.deepEqual(problems, ["built[1]: differs but names no scenario"]);
});
