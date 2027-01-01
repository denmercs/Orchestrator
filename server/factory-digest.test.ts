import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { managerAlerts, renderDigest, writeDigest } from "./factory-digest";
import { factoryDir, readFactory, sliceDir } from "./factory-layout";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

// A factory with a project and one mission; `slices` maps a slice id to its state.md frontmatter body.
function setup(slices: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "digest-"));
  roots.push(root);
  put(join(factoryDir(root), "project.md"), "Ship the widget shop.\n");
  put(join(factoryDir(root), "missions", "m1", "mission.md"), "Outcome: checkout works.\n");
  for (const [id, state] of Object.entries(slices)) put(join(sliceDir(root, "m1", id), "state.md"), `---\n${state}\n---\n`);
  return root;
}

const digestOf = (root: string) => renderDigest(readFactory(root));

test("the digest names the project and lists a runnable slice under Running", () => {
  // Arrange + Act: one runnable slice, rendered
  const text = digestOf(setup({ s1: "phase: build\nrun: on" }));
  // Assert: the intent leads, the slice runs, the other sections are empty
  assert.match(text, /^Project: Ship the widget shop\./);
  assert.match(text, /## Running\n- m1\/s1: phase build\n/);
  assert.match(text, /## Blocked\n\(none\)/);
  assert.match(text, /## Needs you\n\(none\)/);
});

test("a clean review, a ship slice with an unmerged PR and a steered plan each need you", () => {
  // Arrange + Act: the three ways a slice waits on the human
  const text = digestOf(
    setup({
      a: "phase: review\nrun: on\nready: review",
      b: "phase: ship\nkind: ship\nrun: on\nready: ci\npr: https://x/pr/7",
      c: "phase: spec\nrun: on\nsteered: plan",
    }),
  );
  // Assert: each is under Needs you with its reason, and none is also under Running
  const needs = text.split("## Needs you\n")[1];
  assert.match(needs, /m1\/a: phase review, review is clean/);
  assert.match(needs, /m1\/b: phase ship, PR https:\/\/x\/pr\/7 waits on your merge/);
  assert.match(needs, /m1\/c: phase spec, plan awaits your approval/);
  assert.doesNotMatch(text.split("## Needs you")[0], /m1\/a|m1\/b|m1\/c/);
});

test("a plan already approved (plan_approved on, or approve plan) is not waiting on you, whatever steered still says", () => {
  // Arrange + Act: two slices whose steered marker is left over from before the human approved, and one still awaiting approval
  const text = digestOf(
    setup({
      done1: "phase: build\nrun: on\nsteered: plan@old-agent\nplan_approved: on",
      done2: "phase: build\nrun: on\nsteered: plan@old-agent\napprove: plan",
      open: "phase: spec\nrun: on\nsteered: plan@old-agent",
    }),
  );
  // Assert: only the unapproved plan waits on the human; the approved two run
  const needs = text.split("## Needs you\n")[1];
  assert.match(needs, /m1\/open: phase spec, plan awaits your approval/);
  assert.doesNotMatch(needs, /m1\/done1|m1\/done2/);
  assert.match(text.split("## Blocked")[0], /m1\/done1: phase build\n- m1\/done2: phase build/);
});

test("a closed or archived slice appears in no section, even at ready review or blocked", () => {
  // Arrange: a scout slice the manager closed, an archived blocked one, and a live slice for contrast
  const text = digestOf(
    setup({
      done: "phase: review\nrun: on\nclose: on\nready: review",
      old: "phase: build\nrun: on\nready: blocked\narchived: on",
      live: "phase: build\nrun: on",
    }),
  );
  // Assert: only the live slice is listed
  assert.doesNotMatch(text, /m1\/done|m1\/old/);
  assert.match(text, /## Running\n- m1\/live: phase build\n/);
});

test("a done slice appears in no section, whatever leftover ready or steered it shows, unless its PR waits on a merge", () => {
  // Arrange: done slices left at ready blocked and steered plan, a done ship slice with an unmerged PR, a live slice
  const text = digestOf(
    setup({
      stale: "phase: done\nrun: on\nready: blocked\nsteered: plan",
      planned: "phase: done\nrun: on\nsteered: plan",
      shipping: "phase: done\nkind: ship\nrun: on\nready: ci\npr: https://x/pr/9",
      live: "phase: spec\nrun: on\nsteered: plan",
    }),
  );
  // Assert: only the unmerged PR and the live plan wait on the human; nothing is blocked
  assert.doesNotMatch(text, /m1\/stale|m1\/planned/);
  assert.match(text, /## Blocked\n\(none\)/);
  assert.match(text, /m1\/shipping: phase done, PR https:\/\/x\/pr\/9 waits on your merge/);
  assert.match(text, /m1\/live: phase spec, plan awaits your approval/);
});

test("a merged ship slice no longer waits on you", () => {
  // Arrange + Act: a ship slice whose PR is already merged
  const text = digestOf(setup({ b: "phase: ship\nkind: ship\nrun: on\nready: ci\npr: https://x/pr/7\nmerged: 2026-01-01T00:00:00Z" }));
  // Assert: nothing is left for the human to do
  assert.match(text, /## Needs you\n\(none\)/);
});

test("a blocked slice and a slice held by it sit under Blocked, not Running", () => {
  // Arrange + Act: a blocked slice and a slice that depends on it
  const text = digestOf(setup({ a: "phase: build\nrun: on\nready: blocked", b: "phase: spec\nrun: on\ndepends: a" }));
  // Assert: both are under Blocked with their cause and Running is empty
  const [running, rest] = text.split("## Blocked\n");
  assert.match(rest, /m1\/a: phase build, blocked\n/);
  assert.match(rest, /m1\/b: phase spec, blocked dependency a\n/);
  assert.match(running, /## Running\n\(none\)/);
});

test("an empty factory with only a project shows (none) in every section", () => {
  // Arrange: a project and no missions
  const root = mkdtempSync(join(tmpdir(), "digest-"));
  roots.push(root);
  put(join(factoryDir(root), "project.md"), "Just intent.\n");
  // Act + Assert: every section reads (none)
  assert.equal(digestOf(root), "Project: Just intent.\n\n## Running\n(none)\n\n## Blocked\n(none)\n\n## Needs you\n(none)\n");
});

test("writeDigest writes digest.md in the factory dir", () => {
  // Arrange + Act: write the digest of a factory whose manager.md names a model
  const root = setup({ s1: "phase: build\nrun: on" });
  put(join(factoryDir(root), "manager.md"), "---\nmodel: cursor/composer-2.5\n---\n");
  writeDigest(root);
  // Assert: the file holds exactly what the renderer gives
  assert.equal(readFileSync(join(factoryDir(root), "digest.md"), "utf8"), digestOf(root));
});

test("a manager with no model to start on is listed under Needs you, once for manager.md and once per mission's own manager", () => {
  // Arrange: no model in manager.md, m1 sharing it, m2 with its own manager and no model, m3 with its own and a model
  const root = setup({ s1: "phase: build\nrun: on" });
  put(join(factoryDir(root), "manager.md"), "---\nagent: repo-mgr\n---\n");
  for (const [id, head] of [["m2", "manager: m2-mgr"], ["m3", "manager: m3-mgr\nmodel: claude/claude-opus-5-5"]]) {
    put(join(factoryDir(root), "missions", id, "mission.md"), `---\n${head}\n---\nOutcome.\n`);
    put(join(sliceDir(root, id, "s1"), "state.md"), "---\nphase: build\n---\n");
  }
  // Act
  writeDigest(root);
  // Assert: two lines lead Needs you; m3 is fine
  assert.deepEqual(managerAlerts(root), [
    "- manager.md: no model for the factory manager: set `model: provider/model` in manager.md (Sonnet doesn't count)",
    "- m2: no model for the factory manager of m2: set `model: provider/model` in missions/m2/mission.md or manager.md (Sonnet doesn't count)",
  ]);
  assert.match(readFileSync(join(factoryDir(root), "digest.md"), "utf8"), /## Needs you\n- manager\.md: no model.*\n- m2: no model/);
});

test("a mission with every slice closed raises no manager alert", () => {
  const root = setup({ s1: "phase: done\nclose: on" });
  assert.deepEqual(managerAlerts(root), []);
});

test("a mission whose only open slice is pipeline: external raises no manager alert", () => {
  // Arrange: no model anywhere; control is the same slice unmarked
  const root = setup({ s1: "phase: build\nrun: on\npipeline: external" });
  put(join(factoryDir(root), "manager.md"), "---\nagent: repo-mgr\n---\n");
  // Act and assert: the factory never needs a manager for it
  assert.deepEqual(managerAlerts(root), []);
  const control = setup({ s1: "phase: build\nrun: on" });
  put(join(factoryDir(control), "manager.md"), "---\nagent: repo-mgr\n---\n");
  assert.equal(managerAlerts(control).length, 1);
});

test("a repo with no factory gets no file and no directory", () => {
  // Arrange: a repo with no factory
  const root = mkdtempSync(join(tmpdir(), "digest-"));
  roots.push(root);
  // Act
  writeDigest(root);
  // Assert: no .harness directory appears
  assert.equal(existsSync(join(root, ".harness")), false);
});

test("unchanged content is not rewritten, changed content is", () => {
  // Arrange: a written digest with its mtime set far in the past
  const root = setup({ s1: "phase: build\nrun: on" });
  writeDigest(root);
  const file = join(factoryDir(root), "digest.md");
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(file, old, old);
  // Act + Assert: same content leaves the mtime alone
  writeDigest(root);
  assert.equal(statSync(file).mtimeMs, old.getTime());
  // Act + Assert: changed content is rewritten
  put(join(sliceDir(root, "m1", "s1"), "state.md"), "---\nphase: review\nrun: on\nready: review\n---\n");
  writeDigest(root);
  assert.match(readFileSync(file, "utf8"), /review is clean/);
});

test("a stuck slice needs you, with its reason, and is not listed as Running", () => {
  // Arrange + Act: a slice the round cap stopped, still at run: on
  const text = digestOf(setup({ s1: "phase: test\nrun: on\nhold: stuck\nstuck_reason: rounds" }));
  // Assert: under Needs you with the reason; not running
  assert.match(text, /## Needs you\n- m1\/s1: phase test, stuck \(rounds\): see stuck\.md\n/);
  assert.match(text, /## Running\n\(none\)/);
});

test("a slice waiting on its setup sits under Blocked with what did not answer", () => {
  // Arrange + Act: the setup check failed for a runnable slice
  const text = digestOf(setup({ s1: "phase: build\nrun: on\nsetup_hold: http://127.0.0.1:9444/json/version: no answer in 5s" }));
  // Assert: Blocked names the URL; Running is empty
  assert.match(text, /## Blocked\n- m1\/s1: phase build, waiting on its setup: http:\/\/127\.0\.0\.1:9444\/json\/version: no answer in 5s\n/);
  assert.match(text, /## Running\n\(none\)/);
});

test("an external slice gets its own External section and sits in no other, run: on, blocked or stuck notwithstanding", () => {
  // Arrange + Act: one external slice that looks runnable, one factory slice that runs
  const text = digestOf(setup({ s1: "phase: build\nrun: on\npipeline: external\nhold: stuck\nstuck_reason: rounds", s2: "phase: build\nrun: on" }));
  // Assert: s1 is listed under External only; s2 still runs
  assert.match(text, /## External\n- m1\/s1: external\n/);
  assert.match(text, /## Running\n- m1\/s2: phase build\n/);
  assert.doesNotMatch(text, /## (Running|Blocked|Needs you)\n(?:- .*\n)*- m1\/s1/);
});

test("a factory with no external slice renders no External section", () => {
  // Arrange + Act: only factory slices
  const text = digestOf(setup({ s1: "phase: build\nrun: on" }));
  // Assert: the digest is the three sections, as before
  assert.doesNotMatch(text, /External/);
  assert.match(text, /## Needs you\n\(none\)/);
});
