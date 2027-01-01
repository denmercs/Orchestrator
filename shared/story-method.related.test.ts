import assert from "node:assert/strict";
import { test } from "node:test";
import { stepPrompt, type StoryContext } from "./story-method";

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

test("Plan's prompt carries the previous related story after Known mistakes, and Implement's does not", () => {
  // Arrange
  const related = ["S1 merged #7 (2026-01-01)", "Plan approved"];

  // Act
  const plan = stepPrompt("plan", story, { round: 1, mistakes: ["Mock the clock."], related });
  const implement = stepPrompt("implement", story, { round: 1, related });

  // Assert
  assert.match(plan, /## Previous related story\n- S1 merged #7 \(2026-01-01\)\n- Plan approved/);
  assert.ok(plan.indexOf("## Previous related story") > plan.indexOf("## Known mistakes"));
  assert.doesNotMatch(implement, /## Previous related story/);
  assert.doesNotMatch(stepPrompt("plan", story, { round: 1, related: [] }), /## Previous related story/);
});
