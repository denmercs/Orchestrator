import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SHAPES, SHAPE_CHECKS, SHAPE_SKILLS, planShape, shapeChecks, shapeSkills, storyShape } from "./story-shape";

test("a story's shape defaults to feature, and diagnose stories default to bugfix", () => {
  assert.equal(storyShape({}), "feature");
  assert.equal(storyShape({ shape: "nonsense" }), "feature");
  assert.equal(storyShape({ track: "diagnose" }), "bugfix");
  assert.equal(storyShape({ track: "plan" }), "feature");
  // An explicit shape beats the track.
  assert.equal(storyShape({ track: "diagnose", shape: "perf" }), "perf");
  for (const shape of SHAPES) assert.equal(storyShape({ shape }), shape);
});

test("the table has a row per shape and hands each step its skills", () => {
  assert.deepEqual(Object.keys(SHAPE_SKILLS).sort(), [...SHAPES].sort());
  assert.deepEqual(shapeSkills("bugfix", "implement"), [{ name: "bugfix", source: "kit" }]);
  assert.deepEqual(shapeSkills("bugfix", "diagnose"), [{ name: "investigate", source: "kit" }]);
  assert.deepEqual(shapeSkills("feature", "fix"), [{ name: "tdd", source: "kit" }]);
  assert.deepEqual(shapeSkills("feature", "review"), []);
  assert.deepEqual(shapeSkills("subtract", "implement"), []);
});

test("an experiment story gets the experiment playbook in Plan and Implement", () => {
  assert.deepEqual(shapeSkills("experiment", "plan"), [{ name: "experiment", source: "kit" }]);
  assert.deepEqual(shapeSkills("experiment", "implement"), [{ name: "experiment", source: "kit" }]);
});

test("a perf story gets the perf playbook in Plan and Implement", () => {
  assert.deepEqual(shapeSkills("perf", "plan"), [{ name: "perf", source: "kit" }]);
  assert.deepEqual(shapeSkills("perf", "implement"), [{ name: "perf", source: "kit" }]);
});

test("a refactor story is held to the pinned-tests and no-growth checks, other shapes to none", () => {
  assert.deepEqual(Object.keys(SHAPE_CHECKS).sort(), [...SHAPES].sort());
  assert.deepEqual(shapeChecks("refactor"), ["tests-pinned", "no-growth"]);
  for (const shape of SHAPES.filter((s) => s !== "refactor")) assert.deepEqual(shapeChecks(shape), []);
  // The refactor playbook reaches Implement through the same table.
  assert.deepEqual(shapeSkills("refactor", "implement"), [{ name: "refactor", source: "kit" }]);
});

test("every skill the table names exists in the kit", () => {
  const kit = join(import.meta.dirname, "..", "skills");
  const names = new Set(Object.values(SHAPE_SKILLS).flatMap((rows) => Object.values(rows).flat()));
  assert.ok(names.size > 0);
  for (const name of names) {
    const found = readdirSync(kit).some((group) => existsSync(join(kit, group, name, "SKILL.md")));
    assert.ok(found, `skills/*/${name}/SKILL.md exists`);
  }
});

test("planShape reads the Shape line from the plan", () => {
  assert.deepEqual(planShape("Approach.\n**Shape:** bugfix — fixes X\n**Files:**"), { shape: "bugfix", why: "fixes X" });
  assert.deepEqual(planShape("- `**Shape:**` nope\n**Shape:** perf"), { shape: "perf", why: "" });
  assert.equal(planShape("**Files:** a.ts"), null);
  assert.equal(planShape("**Shape:** wizardry — why not"), null);
});
