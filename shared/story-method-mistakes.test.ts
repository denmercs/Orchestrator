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

test("Known mistakes follow the Memory brief in the Plan prompt, and an empty or absent list changes nothing", () => {
  const brief = ["area a: x/**", "A fact."];
  const mistakes = ["Forgot the retry (×3)", "Skipped the migration (×2)"];
  const plain = stepPrompt("plan", story, { round: 1, brief });
  assert.doesNotMatch(plain, /## Known mistakes/);
  assert.equal(stepPrompt("plan", story, { round: 1, brief, mistakes: [] }), plain);
  assert.equal(stepPrompt("plan", story, { round: 1, brief, mistakes: undefined }), plain);
  const prompt = stepPrompt("plan", story, { round: 1, brief, mistakes });
  assert.match(
    prompt,
    /\n## Known mistakes\n- Forgot the retry \(×3\)\n- Skipped the migration \(×2\)\nPast stories here made these mistakes; plan so this one doesn't\./,
  );
  assert.ok(prompt.indexOf("## Known mistakes") > prompt.indexOf("## Memory brief"), "after the Memory brief");
  // Without a brief the section still shows.
  assert.match(stepPrompt("plan", story, { round: 1, mistakes }), /\n## Known mistakes\n- Forgot the retry/);
  // Other steps never show it.
  assert.doesNotMatch(stepPrompt("review", story, { round: 1, mistakes }), /## Known mistakes/);
});
