import assert from "node:assert/strict";
import { test } from "node:test";
import { readCycles, stepPrompt, type LoopStep, type StepExtra, type StoryContext } from "./story-method";

const story: StoryContext = {
  id: "S1",
  title: "Add search",
  body: "Users can search.",
  ticketKey: null,
  ticketUrl: null,
  storyFile: "/repo/.harness/initiatives/x/phases/1-p/stories/01-search.md",
  storiesDir: "/repo/.harness/initiatives/x/phases/1-p/stories",
  phaseLabel: "Phase 1",
  phaseTitle: "Search",
  architectureFile: null,
  initiativeTitle: "X",
  initiativeFile: "/repo/.harness/initiatives/x/initiative.md",
  branch: "feature/s1",
  base: "origin/main",
};

const state = (cycles: string) => `# S1 — Add search

## Status
implement-done

## Plan
Change src/search.ts and src/search.test.ts.

## Cycles
${cycles}

## Evidence
`;

const EXPECTED = {
  costUsd: 1.25,
  reviewRounds: 2,
  files: 4,
  n: 7,
  actual: { costUsd: 0.4, reviewRounds: 1, fixAttempts: 3 },
};

test("Expected result: implement, review and fix prompts carry the block with the numbers, n and actuals", () => {
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser"));
  const extras: Record<string, StepExtra> = {
    "implement cycle": { round: 1, cycle: cycles[0], plan: "Plan body" },
    "implement parent": { round: 1, cycles },
    review: { round: 1 },
    fix: { round: 1, failing: "lint failed" },
  };
  for (const [name, extra] of Object.entries(extras)) {
    const step = name.split(" ")[0] as LoopStep;
    const prompt = stepPrompt(step, story, { ...extra, expected: EXPECTED });
    assert.match(prompt, /\n## Expected result\n/, name);
    assert.match(prompt, /\$1\.25/, name);
    assert.match(prompt, /2 review rounds/, name);
    assert.match(prompt, /4 files/, name);
    assert.match(prompt, /7 comparable stories/, name);
    assert.match(prompt, /\$0\.40 so far/, name);
    assert.match(prompt, /1 review round/, name);
    assert.match(prompt, /3 fix attempts/, name);
    assert.ok(prompt.indexOf("## Expected result") > prompt.indexOf(` for story ${story.id}`), `${name}: after the head`);
    // Implement is the only step told to explain extra files.
    assert.equal(/say why in `## Evidence`/.test(prompt), step === "implement", name);
  }
});

test("Expected result: it follows the memory brief, and fix puts it after the failing checks", () => {
  const brief = ["A fact."];
  const review = stepPrompt("review", story, { round: 1, brief, expected: EXPECTED });
  assert.ok(review.indexOf("## Expected result") > review.indexOf("## Memory brief"));
  const fix = stepPrompt("fix", story, { round: 1, failing: "lint failed", brief, expected: EXPECTED });
  assert.ok(fix.indexOf("## Failing checks") < fix.indexOf("## Memory brief"));
  assert.ok(fix.indexOf("## Memory brief") < fix.indexOf("## Expected result"));
});

test("Expected result: without expected no step prompt has the block, and the n part is left out when absent", () => {
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser"));
  for (const step of ["implement", "review", "fix"] as LoopStep[]) {
    const plain = stepPrompt(step, story, { round: 1, cycles });
    assert.doesNotMatch(plain, /## Expected result/, step);
    assert.equal(stepPrompt(step, story, { round: 1, cycles, expected: undefined }), plain, step);
  }
  const { n: _n, ...noN } = EXPECTED;
  const prompt = stepPrompt("review", story, { round: 1, expected: noN });
  assert.match(prompt, /## Expected result/);
  assert.match(prompt, /\$1\.25/);
  assert.doesNotMatch(prompt, /comparable stories/);
});
