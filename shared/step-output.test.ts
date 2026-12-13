import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStepOutput } from "./step-output";

const FILES = `**Files:**
- \`shared/step-output.ts\` (new)
- \`server/step-output.ts\` (new)
`;

const PLAN = `## Plan

A pure check lists a finished step's format problems in plain words.

${FILES}
**Out of scope:**
- The advisor.
`;

const CYCLES = `## Cycles

- [ ] Cycle 1 — Plan and Cycles format: the shared check. Run: \`npm test\`
- [ ] Cycle 2 — Wrong-step marker: more checks.
`;

const state = (marker: string, ...sections: string[]) => `# S7 — A story\n\n## Status\n${marker}\n\n${sections.join("\n")}`;

test("a well-formed plan-done state.md has no problems", () => {
  assert.deepEqual(checkStepOutput("plan", state("plan-done", PLAN, CYCLES)), []);
});

test("the same well-formed plan passes for diagnose-done", () => {
  assert.deepEqual(checkStepOutput("diagnose", state("diagnose-done", PLAN, CYCLES)), []);
});

test("a plan-done state.md with no ## Plan is flagged", () => {
  const problems = checkStepOutput("plan", state("plan-done", CYCLES));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /## Plan/);
});

test("an empty ## Plan is flagged", () => {
  const problems = checkStepOutput("plan", state("plan-done", "## Plan\n\n", CYCLES));
  assert.ok(problems.some((p) => /## Plan.*(missing|empty)/i.test(p)));
});

test("a ## Plan without a **Files:** list is flagged", () => {
  const plan = "## Plan\n\nA check that lists problems.\n\n**Out of scope:**\n- The advisor.\n";
  const problems = checkStepOutput("plan", state("plan-done", plan, CYCLES));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\*\*Files:\*\*/);
});

test("a **Files:** list with no backticked path is flagged", () => {
  const plan = "## Plan\n\nA check.\n\n**Files:**\n- the shared check\n- the server wrapper\n";
  const problems = checkStepOutput("plan", state("plan-done", plan, CYCLES));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\*\*Files:\*\*/);
});

test("## Cycles with unnumbered bullets is flagged", () => {
  const cycles = "## Cycles\n\n- [ ] The shared check\n- [ ] The server wrapper\n";
  const problems = checkStepOutput("plan", state("plan-done", PLAN, cycles));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /## Cycles/);
});

test("a missing ## Cycles is flagged", () => {
  const problems = checkStepOutput("plan", state("plan-done", PLAN));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /## Cycles/);
});

test("every problem is listed when the plan and cycles are both bad", () => {
  assert.equal(checkStepOutput("plan", state("plan-done")).length, 2);
});

test("a marker that is not the step's done marker gives no problems yet", () => {
  assert.deepEqual(checkStepOutput("plan", state("plan-running")), []);
  assert.deepEqual(checkStepOutput("diagnose", state("diagnose-blocked", "no repro")), []);
});

const TICKED = `## Cycles

- [x] Cycle 1 — The shared check.
- [ ] Cycle 2 — The server wrapper.
`;
const ALL_OPEN = `## Cycles

- [ ] Cycle 1 — The shared check.
- [ ] Cycle 2 — The server wrapper.
`;

test("Implement writing review-done is flagged as another step's marker", () => {
  const problems = checkStepOutput("implement", state("review-done", PLAN, TICKED), 1);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /review-done/);
});

test("Plan writing implement-done is flagged as another step's marker", () => {
  const problems = checkStepOutput("plan", state("implement-done", PLAN, TICKED));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /implement-done/);
});

test("each step's own markers give no wrong-step problem", () => {
  assert.deepEqual(checkStepOutput("implement", state("implement-running", PLAN, TICKED), 1), []);
  assert.deepEqual(checkStepOutput("implement", state("implement-blocked", PLAN, TICKED), 1), []);
  assert.deepEqual(checkStepOutput("review", state("review-failed", PLAN, TICKED)), []);
  assert.deepEqual(checkStepOutput("review", state("review-done", PLAN, TICKED)), []);
});

test("a subagents parent's implement-done with Cycle 2 unticked is flagged", () => {
  const problems = checkStepOutput("implement", state("implement-done", PLAN, TICKED), "all");
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Cycle 2/);
});

test("a cycle-1 agent's implement-done passes while Cycle 2 is open", () => {
  assert.deepEqual(checkStepOutput("implement", state("implement-done", PLAN, TICKED), 1), []);
});

test("a cycle-1 agent that left Cycle 1 unticked is flagged", () => {
  const problems = checkStepOutput("implement", state("implement-done", PLAN, ALL_OPEN), 1);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Cycle 1/);
});

test("with no finished cycle, an open cycle is not checked", () => {
  assert.deepEqual(checkStepOutput("implement", state("implement-done", PLAN, ALL_OPEN), null), []);
  assert.deepEqual(checkStepOutput("implement", state("implement-done", PLAN, ALL_OPEN)), []);
});
