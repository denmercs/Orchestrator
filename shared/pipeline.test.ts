import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PHASES,
  DONE_DESCRIPTION,
  fixPrompt,
  MACHINE_SOURCE,
  findRef,
  matchesRef,
  phasePrompt,
  phaseSkills,
  LIGHT_REVIEW_SKIPS,
  reviewRoundSkills,
  STEP_PHASES,
  stepSkills,
  withKitPlanDefault,
  withKitReviewDefault,
  withoutSkillsync,
  pipelineSettings,
  type CatalogSkill,
  type Phase,
} from "./pipeline";
import { LOOP_STEPS } from "./initiative-loop";

const skill: CatalogSkill = {
  name: "vercel-react-best-practices",
  folder: "react-best-practices",
  description: "",
  source: "vercel-labs-agent-skills",
  kind: "skill",
};

test("a ref matches a catalog skill by its name or its folder on the same source", () => {
  assert.equal(matchesRef(skill, { name: "vercel-react-best-practices", source: skill.source }), true);
  assert.equal(matchesRef(skill, { name: "react-best-practices", source: skill.source }), true);
  assert.equal(matchesRef(skill, { name: "something-else", source: skill.source }), false);
});

test("a ref on a different source does not match", () => {
  assert.equal(matchesRef(skill, { name: skill.name, source: "installed" }), false);
  assert.equal(matchesRef(skill, { name: skill.folder, source: "installed" }), false);
});

test("findRef picks the name match over a folder match on the same source", () => {
  const byFolder: CatalogSkill = { ...skill, name: "other", folder: "vercel-react-best-practices" };
  const catalog = [byFolder, skill];

  assert.equal(findRef(catalog, { name: "vercel-react-best-practices", source: skill.source }), skill);
  assert.equal(findRef(catalog, { name: "react-best-practices", source: skill.source }), skill);
  assert.equal(findRef(catalog, { name: "missing", source: skill.source }), undefined);
});

test("saved phases drop retired skillsync skills but keep skills from connected sources", () => {
  const saved = {
    id: "review",
    label: "Review",
    runs: { name: "ss-review", source: MACHINE_SOURCE },
    extras: [
      { name: "ss-security-audit", source: MACHINE_SOURCE, required: true },
      { name: "tdd", source: MACHINE_SOURCE },
      { name: "react-review", source: "team-skills" },
      { name: "ss-custom", source: "team-skills" },
    ],
    then: "pass",
  };
  assert.deepEqual(withoutSkillsync(saved), {
    ...saved,
    runs: null,
    extras: [
      { name: "react-review", source: "team-skills" },
      { name: "ss-custom", source: "team-skills" },
    ],
  });
  const kept = { ...saved, runs: { name: "my-reviewer", source: "team-skills" }, extras: [] };
  assert.deepEqual(withoutSkillsync(kept), kept);
});

test("migrating from v3 bumps saved Plan, Implement and Review phases with runs: null to the kit's skills", () => {
  const migrate = pipelineSettings.migrate as (values: unknown, from: number) => { phases: unknown[] };
  const saved = {
    enabled: true,
    phases: [
      { id: "plan", label: "Plan", runs: null, extras: [], then: "you" },
      { id: "implement", label: "Implement", runs: null, extras: [], then: "auto" },
      { id: "review", label: "Review", runs: null, extras: [], then: "pass" },
      { id: "done", label: "Done", runs: null, extras: [], then: "merge" },
    ],
    reviewRounds: 5,
    maxFixes: 2,
    closeOnMerge: true,
    sources: [],
  };
  const result = migrate(saved, 3) as { phases: Array<{ id: string; runs: unknown }>; reviewRounds: number };
  assert.deepEqual(result.phases.find((p) => p.id === "plan")?.runs, { name: "story-plan", source: "kit" });
  assert.deepEqual(result.phases.find((p) => p.id === "implement")?.runs, { name: "story-impl", source: "kit" });
  assert.deepEqual(result.phases.find((p) => p.id === "review")?.runs, { name: "peer-review", source: "kit" });
  assert.equal(result.phases.find((p) => p.id === "done")?.runs, null);
  assert.equal(result.reviewRounds, 5);
});

test("withKitPlanDefault leaves a Plan phase alone when runs is already set", () => {
  const plan = { id: "plan", label: "Plan", runs: { name: "my-planner", source: "team-skills" }, extras: [], then: "you" };
  assert.deepEqual(withKitPlanDefault(plan), plan);
  const review = { id: "review", label: "Review", runs: null, extras: [], then: "pass" };
  assert.deepEqual(withKitPlanDefault(review), review);
});

test("the default pipeline uses the kit's story-plan, story-impl and peer-review skills and a built-in Done, never a skillsync command", () => {
  const ticket = { key: "KEY-1", title: "Example", url: null };
  for (const phase of DEFAULT_PHASES) {
    const kitSkills: Record<string, string> = { plan: "story-plan", implement: "story-impl", review: "peer-review" };
    const kitSkill = kitSkills[phase.id];
    if (kitSkill) {
      assert.deepEqual(phase.runs, { name: kitSkill, source: "kit" });
    } else {
      assert.equal(phase.runs, null);
    }
    assert.doesNotMatch(phasePrompt(phase, ticket), /\/ss-|skillsync/);
  }
  const done = DEFAULT_PHASES.find((p) => p.id === "done");
  assert.ok(done);
  assert.equal(phasePrompt(done, ticket), DONE_DESCRIPTION);
});

test("a picked phase skill is named in the prompt, and auto Plan skips approval", () => {
  const ticket = { key: "KEY-1", title: "Example", url: null };
  const plan = { ...DEFAULT_PHASES[0], runs: { name: "my-planner", source: "team-skills" }, then: "auto" as const };
  const prompt = phasePrompt(plan, ticket);
  assert.match(prompt, /Also use these skills: my-planner, stacked-prs\./);
  assert.match(prompt, /without waiting/);
});

test("implement and fix both load the saved Implement extras", () => {
  const extras = [{ name: "react-review", source: "team-skills" }];
  const phases = DEFAULT_PHASES.map((p) => (p.id === "implement" ? { ...p, extras } : p));
  assert.deepEqual(stepSkills("implement", phases), extras);
  assert.deepEqual(stepSkills("fix", phases), extras);
});

test("diagnose loads the saved Plan extras", () => {
  const extras = [{ name: "repro-helper", source: "team-skills" }];
  const phases = DEFAULT_PHASES.map((p) => (p.id === "plan" ? { ...p, extras } : p));
  assert.deepEqual(stepSkills("diagnose", phases), stepSkills("plan", phases));
  assert.deepEqual(stepSkills("diagnose", phases), extras);
});

test("plan and diagnose load stacked-prs by default, not required, and pr loads no extras", () => {
  const stacked = [{ name: "stacked-prs", source: MACHINE_SOURCE }];
  assert.deepEqual(stepSkills("plan", DEFAULT_PHASES), stacked);
  assert.deepEqual(stepSkills("diagnose", DEFAULT_PHASES), stacked);
  assert.deepEqual(stepSkills("pr", DEFAULT_PHASES), []);
});

test("saved Plan settings without stacked-prs keep it dropped", () => {
  const phases = DEFAULT_PHASES.map((p) => (p.id === "plan" ? { ...p, extras: [] } : p));
  assert.deepEqual(stepSkills("plan", phases), []);
});

test("the default Plan prompt names stacked-prs", () => {
  const plan = DEFAULT_PHASES.find((p) => p.id === "plan");
  assert.ok(plan);
  assert.match(phasePrompt(plan, { key: "KEY-1", title: "Example", url: null }), /Also use these skills: story-plan, stacked-prs\./);
});

test("a custom extra added to Done shows up for pr", () => {
  const extras = [{ name: "release-notes", source: "team-skills" }];
  const phases = DEFAULT_PHASES.map((p) => (p.id === "done" ? { ...p, extras } : p));
  assert.deepEqual(stepSkills("pr", phases), extras);
});

test("saved phases missing Review fall back to the default Review phase", () => {
  const phases = DEFAULT_PHASES.filter((p) => p.id !== "review");
  assert.deepEqual(stepSkills("review", phases), []);
});

test("a Review phase with runs set loads only its extras, never the runs skill", () => {
  const runs = { name: "my-reviewer", source: "team-skills" };
  const extras = [{ name: "react-review", source: "team-skills" }];
  const phases = DEFAULT_PHASES.map((p) => (p.id === "review" ? { ...p, runs, extras } : p));
  const skills = stepSkills("review", phases);
  assert.deepEqual(skills, extras);
  assert.ok(!skills.some((s) => s.name === runs.name));
});

test("every loop step loads its mapped phase's extras", () => {
  const phases = DEFAULT_PHASES.map((p) => ({ ...p, extras: [{ name: `${p.id}-extra`, source: "team-skills" }] }));
  for (const step of LOOP_STEPS) {
    const phase = phases.find((p) => p.id === STEP_PHASES[step]);
    assert.ok(phase);
    assert.deepEqual(stepSkills(step, phases), phaseSkills(phase).extras);
  }
});

test("a light Review drops peer-review and review-patterns after round 1; full mode keeps every skill", () => {
  const extras = [
    { name: "peer-review", source: "kit" },
    { name: "review-patterns", source: "kit" },
    { name: "security-plan", source: "kit" },
  ];
  const phases = DEFAULT_PHASES.map((p) => (p.id === "review" ? { ...p, extras } : p));
  assert.deepEqual(LIGHT_REVIEW_SKIPS, ["peer-review", "review-patterns"]);
  assert.deepEqual(stepSkills("review", phases), extras);
  for (const round of [1, 2, 3]) assert.deepEqual(stepSkills("review", phases, { mode: "full", round }), extras);
  assert.deepEqual(stepSkills("review", phases, { mode: "light", round: 1 }), extras);
  for (const round of [2, 3]) {
    assert.deepEqual(stepSkills("review", phases, { mode: "light", round }), [{ name: "security-plan", source: "kit" }]);
  }
  // Only Review is affected.
  const implement = [{ name: "peer-review", source: "kit" }];
  const both = phases.map((p) => (p.id === "implement" ? { ...p, extras: implement } : p));
  assert.deepEqual(stepSkills("implement", both, { mode: "light", round: 2 }), implement);
  assert.deepEqual(stepSkills("fix", both, { mode: "light", round: 2 }), implement);
  assert.deepEqual(reviewRoundSkills([{ name: "security-plan" }], "light", 2), [{ name: "security-plan" }]);
});

test("the Story pipeline's Review prompt follows the repo's review mode", () => {
  const ticket = { key: "KEY-1", title: "Example", url: null };
  const review = { ...DEFAULT_PHASES.find((p) => p.id === "review")!, extras: [{ name: "peer-review", source: "kit" }] };
  const implement = DEFAULT_PHASES.find((p) => p.id === "implement")!;
  for (const round of [1, 2]) {
    assert.equal(phasePrompt(review, ticket, { round, reviewMode: "full" }), phasePrompt(review, ticket, { round }));
    assert.equal(phasePrompt(implement, ticket, { round, reviewMode: "light" }), phasePrompt(implement, ticket, { round }));
  }
  const first = phasePrompt(review, ticket, { round: 1, reviewMode: "light" });
  assert.match(first, /Also use these skills: peer-review\./);
  assert.match(first, /Run only the story's own test commands/);
  const later = phasePrompt(review, ticket, { round: 2, reviewMode: "light" });
  assert.doesNotMatch(later, /Also use these skills/);
  assert.match(later, /check the review fixes/);
});

test("withKitReviewDefault moves the retired story-review, or no skill, to peer-review and drops duplicate extras", () => {
  const peer = { name: "peer-review", source: "kit" };
  const base = { id: "review", label: "Review", then: "pass" };
  const old = { ...base, runs: { name: "story-review", source: "kit" }, extras: [peer, { name: "security-plan", source: "kit" }] };
  assert.deepEqual(withKitReviewDefault(old), { ...base, runs: peer, extras: [{ name: "security-plan", source: "kit" }] });
  assert.deepEqual(withKitReviewDefault({ ...base, runs: null, extras: [] }), { ...base, runs: peer, extras: [] });
  const asExtra = { ...base, runs: { name: "my-review", source: "team" }, extras: [{ name: "story-review", source: "kit" }, peer] };
  assert.deepEqual(withKitReviewDefault(asExtra), { ...asExtra, extras: [peer] });
  const custom = { ...base, runs: { name: "my-review", source: "team" }, extras: [peer] };
  assert.equal(withKitReviewDefault(custom), custom);
});

test("a Review that runs peer-review and lists it as an extra names it once", () => {
  const review = { ...DEFAULT_PHASES.find((p) => p.id === "review")!, extras: [{ name: "peer-review", source: "kit" }] };
  const prompt = phasePrompt(review, { key: "KEY-1", title: "Example", url: null });
  assert.match(prompt, /Also use these skills: peer-review\./);
});

test("phasePrompt pastes the principles into Plan, Implement and Review, and not into the Fix step", () => {
  const ticket = { key: "KEY-1", title: "Example", url: null };
  const principles = "PRINCIPLES-MARKER smallest diff";
  const withIt = (id: string) => phasePrompt(DEFAULT_PHASES.find((phase) => phase.id === id) as Phase, ticket, { principles });

  for (const id of ["plan", "implement", "review"]) {
    assert.ok(withIt(id).includes(principles), id);
  }
  const implement = DEFAULT_PHASES.find((phase) => phase.id === "implement") as Phase;
  assert.equal(fixPrompt(implement, ticket, { principles }).includes(principles), false);
});
