import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  LOOP_STEPS,
  MARKERS,
  afterImplement,
  afterReview,
  baseBranch,
  conflictBlock,
  conflictFixerPrompt,
  conflictReason,
  debriefPrompt,
  commitSubject,
  finishedCycles,
  formatSkills,
  implementStart,
  readCycles,
  parseSkills,
  readFindings,
  readMarker,
  readSection,
  reviewLimit,
  roundLimitBlock,
  seedState,
  stepPrompt,
  writeMarker,
  type Cycle,
  type LoopStep,
  type StepExtra,
  type StoryContext,
} from "./story-method";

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

test("every step follows the repo's instruction files but does not reopen the ones its tool already loaded", () => {
  for (const step of LOOP_STEPS) {
    const prompt = stepPrompt(step, story, { round: 1 });
    assert.match(prompt, /AGENTS\.md, CLAUDE\.md, \.cursor\/rules,\n {2}\.kiro\/steering, CONTRIBUTING\.md/, step);
    assert.match(prompt, /don't open them again, only the ones that exist and aren't there yet/, step);
    assert.doesNotMatch(prompt, /Read AGENTS\.md/, step);
  }
});

test("reads the cycle checklist with numbers, names and ticks", () => {
  const cycles = readCycles(
    state("- [x] Cycle 1 — Parse query: test parse → add parser\n- [ ] Cycle 2 — Rank: test order → sort\nnot a cycle"),
  );
  assert.deepEqual(
    cycles.map(({ number, name, done }) => ({ number, name, done })),
    [
      { number: 1, name: "Parse query", done: true },
      { number: 2, name: "Rank", done: false },
    ],
  );
  assert.equal(cycles[1].line, "- [ ] Cycle 2 — Rank: test order → sort");
});

test("unnumbered checklist lines are numbered in order", () => {
  assert.deepEqual(
    readCycles(state("- [ ] First thing\n- [ ] Second thing")).map((c) => [c.number, c.name]),
    [
      [1, "First thing"],
      [2, "Second thing"],
    ],
  );
});

test("a ticked cycle moves on to the next unticked one", () => {
  const after = afterImplement(state("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b"), 1);
  assert.equal(after.kind, "cycle");
  assert.equal(after.kind === "cycle" && after.cycle.number, 2);
});

test("the last ticked cycle moves on to review", () => {
  assert.deepEqual(afterImplement(state("- [x] Cycle 1 — A: a\n- [x] Cycle 2 — B: b"), 2), { kind: "review" });
});

test("a cycle that ends without its tick blocks instead of starting it again", () => {
  const after = afterImplement(state("- [ ] Cycle 1 — A: a"), 1);
  assert.equal(after.kind, "blocked");
});

test("a whole-story or fix agent goes on to any unticked cycle, else review", () => {
  assert.equal(afterImplement(state("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b"), null).kind, "cycle");
  assert.deepEqual(afterImplement(state(""), null), { kind: "review" });
});

test("a parent that ran every cycle moves on to review, else blocks on the first unticked one", () => {
  assert.deepEqual(afterImplement(state("- [x] Cycle 1 — A: a\n- [x] Cycle 2 — B: b"), "all"), { kind: "review" });
  const after = afterImplement(state("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b\n- [ ] Cycle 3 — C: c"), "all");
  assert.equal(after.kind, "blocked");
  assert.match(after.kind === "blocked" ? after.reason : "", /Cycle 2/);
});

const findings = (body: string) => `# S1 — Demo\n\n## Status\nreview-done\n\n## Review findings\n${body}\n\n## Preview\nnone\n`;

test("readFindings reads the checklist: severity, done, text; follow-ups and plain lines are not findings", () => {
  const text = findings(
    [
      "- [ ] blocking: src/a.ts:3 — drops the last row — use <=",
      "- [x] non-blocking: src/b.ts:9 — unclear name — rename to rowCount",
      "- [ ] src/c.ts:1 — untagged — counts as blocking",
      "- [ ] Non-Blocking: src/d.ts:2 — any case",
      "- follow-up: paging is slow elsewhere",
      "Some prose the reviewer left.",
    ].join("\n"),
  );
  assert.deepEqual(readFindings(text), [
    { severity: "blocking", done: false, text: "src/a.ts:3 — drops the last row — use <=" },
    { severity: "non-blocking", done: true, text: "src/b.ts:9 — unclear name — rename to rowCount" },
    { severity: "blocking", done: false, text: "src/c.ts:1 — untagged — counts as blocking" },
    { severity: "non-blocking", done: false, text: "src/d.ts:2 — any case" },
  ]);
});

test("afterReview: an open finding of either severity goes back to a fix round; none opens the PR", () => {
  const blocking = findings("- [ ] blocking: a — b — c");
  const nonBlocking = findings("- [x] blocking: a — b — c\n- [ ] non-blocking: d — e — f");
  const clean = findings("- [x] blocking: a — b — c\n- follow-up: later");
  assert.deepEqual(afterReview(blocking, "review-done", 1, 3), { kind: "fix" });
  assert.deepEqual(afterReview(nonBlocking, "review-done", 2, 3), { kind: "fix" });
  assert.deepEqual(afterReview(clean, "review-done", 1, 3), { kind: "pr", unfixed: [] });
  // The checklist decides, not the marker the reviewer picked.
  assert.deepEqual(afterReview(clean, "review-failed", 1, 3), { kind: "pr", unfixed: [] });
});

test("afterReview at the round limit: blocking findings block; only non-blocking ones go to the PR as unfixed", () => {
  assert.deepEqual(afterReview(findings("- [ ] blocking: a — b — c\n- [ ] non-blocking: d"), "review-done", 3, 3), {
    kind: "blocked",
    reason: "Review still has 1 blocking finding after 3 rounds; see ## Review findings in the worktree.",
  });
  assert.deepEqual(afterReview(findings("- [ ] non-blocking: d — e — f\n- [x] blocking: a"), "review-done", 3, 3), {
    kind: "pr",
    unfixed: ["d — e — f"],
  });
});

test("afterReview: review-failed with no checklist (an older reviewer) still gets a fix round, then blocks", () => {
  const legacy = findings("src/a.ts:3 — drops the last row — use <=");
  assert.deepEqual(afterReview(legacy, "review-failed", 1, 3), { kind: "fix" });
  assert.deepEqual(afterReview(legacy, "review-failed", 3, 3), {
    kind: "blocked",
    reason: "Review failed 3 times; see ## Review findings in the worktree.",
  });
  assert.deepEqual(afterReview(legacy, "review-done", 1, 3), { kind: "pr", unfixed: [] });
});

test("every review prompt reviews with peer-review in own-branch mode plus review-patterns", () => {
  for (const round of [1, 2]) {
    for (const findingsOnly of [false, true]) {
      const prompt = stepPrompt("review", story, { round, findingsOnly });
      const label = `round ${round}, findingsOnly ${findingsOnly}`;
      assert.match(prompt, /peer-review/, label);
      assert.match(prompt, /Own branch/, label);
      assert.match(prompt, /review-patterns/, label);
      assert.doesNotMatch(prompt, /Correctness: edge cases/, label);
      assert.match(prompt, /- \[ \] blocking: file:line/, label);
      assert.match(prompt, /review-done/, label);
    }
  }
});

test("review prompts: round 1 asks for a tagged checklist; later rounds re-check ticked lines and add only blocking ones", () => {
  const first = stepPrompt("review", story, { round: 1 });
  assert.match(first, /- \[ \] blocking: file:line/);
  assert.match(first, /- \[ \] non-blocking: file:line/);
  assert.match(first, /set `## Status` to `review-done`/);
  assert.doesNotMatch(first, /review-failed/);
  const again = stepPrompt("review", story, { round: 2 });
  assert.match(again, /re-review/);
  assert.match(again, /untick it/);
  assert.match(again, /Add only new `blocking:` lines/);
  const fix = stepPrompt("implement", story, { round: 2 });
  assert.match(fix, /blocking and non-blocking/);
  assert.match(fix, /Tick each line you fixed/);
});

test("the commit subject is the cleaned line after the marker, else the fallback", () => {
  const status = (body: string) => `# S1 — Demo\n\n## Status\n${body}\n\n## Cycles\n- [x] Cycle 1 — A: a\n`;
  assert.equal(commitSubject(status("implement-done\nLet Claude open PRs in this repo"), "A"), "Let Claude open PRs in this repo");
  assert.equal(commitSubject(status("implement-done\nS17: Add search\nmore detail"), "A"), "Add search");
  assert.equal(commitSubject(status("fix-done\nDCD-12 | Fix the lint error"), "A"), "Fix the lint error");
  assert.equal(commitSubject(status("implement-done"), "Rank"), "Rank");
  assert.equal(commitSubject(status("implement-done\nS17:"), "Rank"), "Rank");
  assert.equal(commitSubject("no status here", "Fix review findings"), "Fix review findings");
});

test("implement and fix prompts ask for a plain commit subject after the marker", () => {
  const text = state("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b");
  const cycles = readCycles(text);
  const prompts = [
    stepPrompt("implement", story, { round: 1, cycle: cycles[1] }),
    stepPrompt("implement", story, { round: 1, cycles }),
    stepPrompt("implement", story, { round: 1 }),
    stepPrompt("implement", story, { round: 2 }),
  ];
  for (const prompt of prompts) {
    assert.match(prompt, /`implement-done` and put the commit subject on the next line/);
    assert.match(prompt, /imperative mood/);
    assert.match(prompt, /under 72 characters, with no story id, no "Cycle N" and no `feat:` prefix/);
  }
  const fix = stepPrompt("fix", story, { round: 1, failing: "- lint: broken" });
  assert.match(fix, /`fix-done` with one line on what you changed/);
  assert.match(fix, /That line is the commit subject/);
});

test("a cycle prompt carries only that cycle and the plan", () => {
  const text = state("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b");
  const cycle = readCycles(text)[1];
  const prompt = stepPrompt("implement", story, { round: 1, cycle, plan: readSection(text, "Plan") });
  assert.match(prompt, /Cycle 2 only/);
  assert.match(prompt, /- \[ \] Cycle 2 — B: b/);
  assert.match(prompt, /Change src\/search\.ts/);
  assert.doesNotMatch(prompt, /Cycle 1 — A/);
});

test("a parent prompt runs the unticked cycles in subagents, with the brief and the fallback", () => {
  const text = state("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b\n- [ ] Cycle 3 — C: c");
  const prompt = stepPrompt("implement", story, { round: 1, cycles: readCycles(text), plan: readSection(text, "Plan") });
  const head = prompt.indexOf("for story S1");
  const step = prompt.slice(0, head);
  assert.match(step, /## This step: run the cycles in subagents/);
  assert.match(step, /## Cycle brief/);
  assert.match(step, /If you can't start subagents, work the cycles yourself, one at a time, in the same order/);
  assert.match(step, /tick its line in `## Cycles`/);
  assert.match(step, /Run it in the foreground \(`run_in_background: false`\)/);
  assert.match(step, /Never end your turn while a subagent is running/);
  assert.match(step, /set `## Status` to `implement-done`/);
  const brief = step.slice(step.indexOf("\n## Cycle brief\n"));
  assert.match(brief, /Do not touch `## Status`/);
  assert.match(brief, /may hold a half-finished cycle/);
  assert.ok(prompt.indexOf("\n## Cycles to run\n- [ ] Cycle 2 — B: b\n- [ ] Cycle 3 — C: c\n") > head, "cycles after the head");
  assert.ok(prompt.indexOf("Change src/search.ts") > head, "plan after the head");
  assert.doesNotMatch(prompt, /Cycle 1 — A/);
  assert.doesNotMatch(prompt, /one implement cycle/);
});

test("a cycle left after a review round still gets its cycle prompt, not the findings prompt", () => {
  const cycle = readCycles(state("- [ ] Cycle 4 — Rank: x"))[0];
  const prompt = stepPrompt("implement", story, { round: 2, cycle });
  assert.match(prompt, /Cycle 4 only/);
  assert.doesNotMatch(prompt, /fix the review findings/);
  assert.match(stepPrompt("implement", story, { round: 2 }), /fix the review findings/);
});

test("no step prompt names a skillsync command or tells the agent to commit or push", () => {
  for (const step of LOOP_STEPS.filter((s) => s !== "pr")) {
    for (const round of [1, 2]) {
      const prompt = stepPrompt(step, story, { round });
      assert.doesNotMatch(prompt, /\/ss-|skillsync/, `${step} r${round}`);
      assert.doesNotMatch(prompt, /git commit|git push/, `${step} r${round}`);
    }
  }
});

test("every step prompt sends tests, lint and build through the brief wrapper, not tail", () => {
  for (const step of LOOP_STEPS.filter((s) => s !== "pr")) {
    const prompt = stepPrompt(step, story, { round: 1 });
    assert.match(prompt, /run tests, lint and build through `\.harness\/bin\/brief`/, step);
    assert.doesNotMatch(prompt, /tail -n 60/, step);
  }
});

test("two stories share a step prompt up to the story head", () => {
  const other: StoryContext = {
    ...story,
    id: "S42",
    title: "Export reports",
    body: "Admins can export reports as CSV.",
    storyFile: "/repo/.harness/initiatives/y/phases/3-q/stories/07-export.md",
    storiesDir: "/repo/.harness/initiatives/y/phases/3-q/stories",
    phaseLabel: "Phase 3",
    phaseTitle: "Reporting",
    branch: "feature/s42-export",
    base: "origin/release-7",
  };
  // Story-specific step data: each story gets its own cycle, plan and failing checks.
  const data = new Map<StoryContext, { cycle: Cycle; cycles: Cycle[]; plan: string; failing: string }>([
    [
      story,
      {
        cycle: readCycles(state("- [ ] Cycle 2 — Rank: test order → sort"))[0],
        cycles: readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser\n- [ ] Cycle 2 — Rank: test order → sort")),
        plan: "Change src/search.ts and src/search.test.ts.",
        failing: "- lint: src/search.ts unused import",
      },
    ],
    [
      other,
      {
        cycle: readCycles(state("- [ ] Cycle 5 — CSV: test columns → write csv"))[0],
        cycles: readCycles(state("- [ ] Cycle 4 — Header: test header → write header\n- [ ] Cycle 5 — CSV: test columns → write csv")),
        plan: "Change src/export.ts.",
        failing: "- unit: export.test.ts columns out of order",
      },
    ],
  ]);
  type Extra = (s: StoryContext, round: number) => StepExtra;
  const plain: Extra = (_s, round) => ({ round });
  const cases: [string, LoopStep, RegExp, Extra][] = [
    ["plan", "plan", /## This step: plan/, plain],
    ["review", "review", /## This step: (review|re-review)/, plain],
    ["pr", "pr", /## This step: open the pull request/, plain],
    ["implement", "implement", /## This step: (implement the story|fix the review findings)/, plain],
    [
      "implement cycle",
      "implement",
      /## This step: one implement cycle/,
      (s, round) => ({ round, cycle: data.get(s)!.cycle, plan: data.get(s)!.plan }),
    ],
    [
      "implement parent",
      "implement",
      /## This step: run the cycles in subagents/,
      (s) => ({ round: 1, cycles: data.get(s)!.cycles, plan: data.get(s)!.plan }),
    ],
    ["fix", "fix", /## This step: fix the failing CI checks/, (s, round) => ({ round, failing: data.get(s)!.failing })],
  ];
  const prefix = (step: LoopStep, s: StoryContext, extra: StepExtra) => {
    const prompt = stepPrompt(step, s, extra);
    const at = prompt.indexOf(`for story ${s.id}`);
    assert.ok(at > 0, `head missing for ${step} ${s.id} r${extra.round}`);
    return prompt.slice(0, prompt.lastIndexOf("\n", at) + 1);
  };
  for (const [name, step, heading, extra] of cases) {
    for (const round of [1, 2]) {
      const a = prefix(step, story, extra(story, round));
      assert.match(a, /## Rules for every step/, `${name} r${round} prefix`);
      assert.match(a, heading, `${name} r${round} prefix`);
      assert.equal(a, prefix(step, other, extra(other, round)), `${name} r${round}`);
      for (const s of [story, other]) {
        const { cycle, cycles, plan, failing } = data.get(s)!;
        const lines = cycles.map((c) => c.line);
        const values = [s.id, s.title, s.body, s.branch, s.base, s.storiesDir!, s.phaseTitle!, cycle.line, ...lines, plan, failing];
        for (const value of values) {
          assert.ok(!prefix(step, s, extra(s, round)).includes(value), `${name} r${round} prefix holds ${value}`);
        }
      }
    }
  }
});

test("a cycle's line and plan, and fix's failing checks, come after the head", () => {
  const cycle = readCycles(state("- [ ] Cycle 2 — B: b"))[0];
  const implement = stepPrompt("implement", story, { round: 1, cycle, plan: "Change src/search.ts." });
  const head = implement.indexOf("for story S1");
  assert.ok(implement.indexOf("\n## Cycle 2 only\n- [ ] Cycle 2 — B: b\n") > head, "cycle after the head");
  assert.ok(implement.indexOf("Change src/search.ts.") > head, "plan after the head");
  const fix = stepPrompt("fix", story, { round: 1, failing: "- lint: broken" });
  assert.ok(fix.indexOf("\n## Failing checks\n") > fix.indexOf("for story S1"), "failing checks after the head");
  assert.ok(fix.indexOf("- lint: broken") > fix.indexOf("\n## Failing checks\n"), "failing list under its heading");
});

test("review points at the base under Where it sits; pr carries the exact commands after the head", () => {
  const review = stepPrompt("review", story, { round: 1 });
  assert.match(review, /diff against the base branch named under `## Where it sits`/);
  assert.match(review, /cut from origin\/main/);
  const pr = stepPrompt("pr", story, { round: 1 });
  const head = pr.indexOf("for story S1");
  const commands = pr.indexOf("\n## PR commands\n");
  assert.ok(commands > head, "PR commands come after the head");
  assert.ok(pr.includes("git push -u origin feature/s1"), "push line");
  assert.ok(
    pr.includes('gh pr create --base main --head feature/s1 --title "Add search" --body-file .harness/pr-body.md'),
    "gh pr create line",
  );
  const jira = stepPrompt("pr", { ...story, id: "KEY-1", body: "", ticketUrl: "https://example.atlassian.net/browse/KEY-1" }, { round: 1 });
  assert.ok(jira.includes('--title "KEY-1 | Add search"'), "Jira PR title");
});

test("the live Review lists findings and never fixes", () => {
  for (const round of [1, 2]) {
    const review = stepPrompt("review", story, { round });
    assert.match(review, /Do not fix anything/);
    assert.match(review, /even where a skill says you may/);
    assert.match(review, /do not edit source or tests\. The only files you may edit are \.harness\/state\.md and\s+\.harness\/pr-body\.md/);
    assert.match(review, /plus a follow-up story file when the rules above say to file one/);
    assert.match(review, /run them; keep only the summary/);
    assert.match(review, /Write `## Preview`/);
    assert.match(review, /Write \.harness\/pr-body\.md/);
    assert.match(review, /set `## Status` to `review-done` with nothing after it\./);
    assert.doesNotMatch(review, /fix every finding you can/);
    assert.doesNotMatch(review, /commit subject/);
    assert.doesNotMatch(review, /After fixing/);
  }
  const fix = stepPrompt("implement", story, { round: 2 });
  assert.match(fix, /blocking and non-blocking/);
  assert.match(fix, /skip\s+"follow-up:" lines/);
});

test("missing Plan paths go in the story section, after the head and before Where it sits", () => {
  const line = "These paths in ## Plan don't exist: src/a.ts, src/b.ts. Find the right ones and correct ## Plan.";
  const review = stepPrompt("review", story, { round: 1, missing: ["src/a.ts", "src/b.ts"] });
  const at = review.indexOf(`\n${line}\n`);
  assert.ok(at > review.indexOf("for story S1"), "missing line after the head");
  assert.ok(at > review.indexOf("\n## Story S1 — Add search\n"), "missing line in the story section");
  assert.ok(at < review.indexOf("\n## Where it sits\n"), "missing line before Where it sits");
  for (const missing of [undefined, []]) {
    const prompt = stepPrompt("review", story, { round: 1, missing });
    assert.ok(!prompt.includes("don't exist"), "no line when nothing is missing");
    assert.equal(prompt, stepPrompt("review", story, { round: 1 }));
  }
});

test("the Plan step asks for the brief lines, and the rules start every step from them", () => {
  const plan = stepPrompt("plan", story, { round: 1 });
  for (const label of ["**Shape:**", "**Files:**", "**Calls:**", "**Commands:**", "**Out of scope:**"]) {
    assert.ok(plan.includes(label), `Plan prompt asks for ${label}`);
  }
  assert.match(plan, /`\(new\)`/, "Files marks new paths");
  for (const step of LOOP_STEPS) {
    const prompt = stepPrompt(step, story, { round: 1 });
    assert.match(prompt, /open the files in `## Plan` first/, `${step}: open the Plan files first`);
    assert.match(prompt, /search further only when they turn out wrong or incomplete/, `${step}: search only when needed`);
    assert.match(prompt, /correct `## Plan`/, `${step}: correct the Plan`);
  }
});

test("the Diagnose step reproduces the bug, plans the fix and hands off without waiting for approval", () => {
  const bug = { ...story, ticketKey: "BUG-7", ticketUrl: "https://x.atlassian.net/browse/BUG-7" };
  const prompt = stepPrompt("diagnose", bug, { round: 1 });
  assert.match(prompt, /## This step: diagnose/);
  assert.match(prompt, /[Rr]eproduce/);
  assert.match(prompt, /find the cause/);
  assert.match(prompt, /`## Plan`/);
  assert.match(prompt, /`## Cycles`/);
  assert.match(prompt, /first cycle is a failing regression test/);
  assert.match(prompt, /set `## Status` to `diagnose-done` without waiting for approval/);
  assert.match(prompt, /`diagnose-blocked`/);
  assert.match(prompt, /BUG-7/);
  assert.ok(prompt.includes("https://x.atlassian.net/browse/BUG-7"), "names the ticket url");
  assert.equal(MARKERS.diagnoseDone, "diagnose-done");
  assert.equal(MARKERS.diagnoseBlocked, "diagnose-blocked");
});

test("Jira stories point at the ticket and file follow-ups as review findings", () => {
  const jira: StoryContext = {
    ...story,
    id: "KEY-1",
    body: "",
    ticketKey: "KEY-1",
    ticketUrl: "https://example.atlassian.net/browse/KEY-1",
    storyFile: null,
    storiesDir: null,
    phaseLabel: null,
    initiativeFile: null,
  };
  const prompt = stepPrompt("plan", jira, { round: 1, skills: [{ name: "react-review" }] });
  assert.match(prompt, /Jira: https:\/\/example\.atlassian\.net\/browse\/KEY-1/);
  assert.match(prompt, /follow-up:/);
  assert.match(prompt, /Also use these skills: react-review\./);
  assert.doesNotMatch(prompt, /Initiative "/);
});

test("an empty skills list leaves every step prompt exactly as it is without skills", () => {
  for (const step of LOOP_STEPS) {
    for (const round of [1, 2]) {
      assert.equal(stepPrompt(step, story, { round, skills: [] }), stepPrompt(step, story, { round }), `${step} r${round}`);
    }
  }
});

test("skills are named on the line under the step head, with no slash commands", () => {
  for (const step of LOOP_STEPS) {
    const prompt = stepPrompt(step, story, { round: 1, skills: [{ name: "a" }, { name: "b" }] });
    const lines = prompt.split("\n");
    const at = lines.findIndex((line) => line.endsWith(`for story ${story.id} — ${story.title}.`));
    assert.ok(at >= 0, `head missing for ${step}`);
    assert.equal(lines[at + 1], "Also use these skills: a, b.", step);
    assert.doesNotMatch(prompt, /\/ss-|(^|\s)\/[a-z][\w-]*(\s|$)/m, step);
  }
});

test("markers round-trip through ## Status with a detail line", () => {
  const written = writeMarker(state(""), "pr-done\nhttps://github.com/o/r/pull/1");
  assert.deepEqual(readMarker(written), { marker: "pr-done", detail: "https://github.com/o/r/pull/1" });
  assert.match(written, /## Plan\nChange src/);
});

test("each skill with a copied path is named with that path, and one without is named alone", () => {
  const skills = [{ name: "tdd", path: ".agents/skills/tdd/SKILL.md" }, { name: "ss-security-audit" }];
  const prompt = stepPrompt("implement", story, { round: 1, skills });
  assert.match(prompt, /^Also use these skills: tdd \(\.agents\/skills\/tdd\/SKILL\.md\), ss-security-audit\.$/m);
});

test("parseSkills reads back what formatSkills wrote", () => {
  const skills = [
    { name: "tdd", path: ".agents/skills/tdd/SKILL.md" },
    { name: "ss-security-audit" },
    { name: "review", path: ".claude/commands/review.md" },
  ];
  assert.equal(formatSkills(skills), "tdd (.agents/skills/tdd/SKILL.md), ss-security-audit, review (.claude/commands/review.md)");
  assert.deepEqual(parseSkills(formatSkills(skills)), skills);
  assert.deepEqual(parseSkills(""), []);
});

test("a memory brief adds a Memory brief block to the review step data and nothing else changes without it", () => {
  const plain = stepPrompt("review", story, { round: 1 });
  assert.equal(stepPrompt("review", story, { round: 1, brief: undefined }), plain);
  assert.doesNotMatch(plain, /## Memory brief/);
  const withBrief = stepPrompt("review", story, { round: 1, brief: ["area a: x/**", "A fact."] });
  assert.match(withBrief, /\n## Memory brief\n- area a: x\/\*\*\n- A fact\.\n/);
  assert.ok(withBrief.indexOf("## Memory brief") > withBrief.indexOf("Review for story S1"), "after the head");
});

const D9_LINE = "Notes in `## Memory brief` point at code; trust the code. If a note is wrong, add `- <note line> — <why>` under `## Memory reports` in `.harness/state.md`.";

test("plan, implement, fix and review prompts carry the brief then the d9 line after the head, and stay byte-identical without it", () => {
  const brief = ["area a: x/**", "A fact."];
  const block = `## Memory brief\n- area a: x/**\n- A fact.\n${D9_LINE}`;
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser"));
  const extras: Record<string, StepExtra> = {
    plan: { round: 1 },
    implement: { round: 1 },
    "implement parent": { round: 1, cycles },
    "implement cycle": { round: 1, cycle: cycles[0], plan: "Plan body" },
    fix: { round: 1, failing: "lint failed" },
    review: { round: 1 },
  };
  for (const [name, extra] of Object.entries(extras)) {
    const step = name.split(" ")[0] as LoopStep;
    const plain = stepPrompt(step, story, extra);
    // Empty or absent brief leaves the prompt exactly as it was.
    assert.equal(stepPrompt(step, story, { ...extra, brief: [] }), plain, name);
    assert.equal(stepPrompt(step, story, { ...extra, brief: undefined }), plain, name);
    assert.doesNotMatch(plain, /## Memory brief/, name);
    const prompt = stepPrompt(step, story, { ...extra, brief });
    assert.ok(prompt.includes(`\n${block}\n`) || prompt.endsWith(`\n${block}`), name);
    assert.ok(prompt.indexOf("## Memory brief") > prompt.indexOf(` for story ${story.id}`), `${name}: after the head`);
  }
  // A fix's brief follows its Failing checks block.
  const fix = stepPrompt("fix", story, { round: 1, failing: "lint failed", brief });
  assert.ok(fix.indexOf("## Memory brief") > fix.indexOf("## Failing checks"));
  // The replay's findings-only Review keeps the brief lines but not the d9 line.
  const replay = stepPrompt("review", story, { round: 1, findingsOnly: true, brief });
  assert.match(replay, /\n## Memory brief\n- area a: x\/\*\*\n- A fact\.\n/);
  assert.doesNotMatch(replay, /Memory reports/);
});

// sha256 of the live Review prompts. They moved when REVIEW_LOOK began pointing at peer-review, and in S26 (the
// live Review lists findings and no longer fixes), and when the shared Rules stopped re-reading loaded instruction files.
// The with-brief digest moved again when the d9 line was added to the Memory brief block.
test("the live Review prompts match their pinned digests", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  assert.equal(sha(stepPrompt("review", story, { round: 1, brief: ["area a: x/**", "A fact."] })), "a0e93efb7f832a8b9037e5b1ff78c34f2a6bac55c7e6a96e2832b21c4cce4294");
  assert.equal(sha(stepPrompt("review", story, { round: 2 })), "e312bdbd51f4d421d9cca857c38f442fd581fd65ab775915ce56c8855f44c12c");
  assert.equal(stepPrompt("review", story, { round: 1, findingsOnly: false }), stepPrompt("review", story, { round: 1 }));
});

test("a findings-only Review lists findings and does not fix, run the full suite or write Preview and pr-body", () => {
  for (const round of [1, 2]) {
    const live = stepPrompt("review", story, { round });
    const only = stepPrompt("review", story, { round, findingsOnly: true });
    assert.doesNotMatch(only, /then fix what you find|Then fix every finding|After fixing/);
    assert.doesNotMatch(only, /run them; keep only the summary/);
    assert.doesNotMatch(only, /Write `## Preview`|Write \.harness\/pr-body\.md|commit subject for your fixes/);
    assert.match(only, /Do not fix anything/);
    assert.match(only, /do not edit any file except \.harness\/state\.md/);
    assert.match(only, /Do not run the full test suite, lint or build/);
    assert.match(only, /set `## Status` to `review-done` with nothing after it/);
    // Same checklist of what to look at, and the same findings format.
    for (const line of [
      "Review the diff with the `peer-review` skill in its Own branch mode.",
      "- Nothing changed outside the story's scope.",
      "the base branch named under `## Where it sits`",
    ]) {
      assert.ok(live.includes(line) && only.includes(line), line);
    }
    assert.doesNotMatch(only, /review-failed/);
  }
  const first = stepPrompt("review", story, { round: 1, findingsOnly: true });
  assert.match(first, /- \[ \] blocking: file:line — what is wrong — what would fix it/);
  assert.match(first, /- \[ \] non-blocking: file:line — what could be better — how/);
  const again = stepPrompt("review", story, { round: 2, findingsOnly: true });
  assert.match(again, /Add only new `blocking:` lines/);
  const withBrief = stepPrompt("review", story, { round: 1, findingsOnly: true, brief: ["area a: x/**", "A fact."] });
  assert.match(withBrief, /\n## Memory brief\n- area a: x\/\*\*\n- A fact\.\n/);
  assert.doesNotMatch(first, /## Memory brief/);
});

// A Review that splits state.md on `## Evidence` keeps the seeded Status and writes its own lower down.
const twoStatuses = "## Status\nstarting\n\n## Plan\nx\n\n## Evidence\n\n## Status\nreview-done\nFix the thing\n\n## Review findings\n- a\n";

test("the last ## Status section wins when a step wrote a second one", () => {
  assert.deepEqual(readMarker(twoStatuses), { marker: "review-done", detail: "Fix the thing" });
  assert.equal(commitSubject(twoStatuses, "A"), "Fix the thing");
});

test("writeMarker leaves one ## Status section when there were several", () => {
  const written = writeMarker(twoStatuses, "fix-running");
  assert.equal(written.match(/^##\s+Status\s*$/gm)?.length, 1);
  assert.equal(readMarker(written).marker, "fix-running");
  assert.match(written, /## Review findings\n- a/);
  assert.match(written, /## Plan\nx/);
});

// Light review mode (`"reviewMode": "light"` in a repo's .orchestrator/pipeline.json).
test("light mode off leaves both Review prompts exactly as they are", () => {
  for (const round of [1, 2, 3]) {
    assert.equal(stepPrompt("review", story, { round, light: false }), stepPrompt("review", story, { round }), `round ${round}`);
  }
});

test("a light round 1 reviews with peer-review but runs only the story's own tests, a changed-files lint and a light type-check", () => {
  const light = stepPrompt("review", story, { round: 1, light: true, testingSkill: ".harness/skills/testing/SKILL.md" });
  assert.match(light, /Review the diff with the `peer-review` skill in its Own branch mode\./);
  assert.match(light, /docs\/review-patterns\.md/);
  assert.match(light, /Run only the story's own test commands: the narrowest one under `\*\*Commands:\*\*` in `## Plan`/);
  assert.match(light, /If AGENTS\.md gives a changed-files lint or a light type-check command, run each one it gives;\nany error is a blocking finding\./);
  assert.match(light, /Do not run the full test suite, full lint or build; they run before the merge\./);
  assert.doesNotMatch(light, /full lint, type-check or build/);
  assert.doesNotMatch(light, /The full test suite, lint and build pass \(run them/);
  // Everything else a live round 1 does stays: the findings format, list-only, Preview, pr-body, the marker.
  assert.match(light, /- \[ \] blocking: file:line — what is wrong — what would fix it/);
  assert.match(light, /- \[ \] non-blocking: file:line — what could be better — how/);
  assert.match(light, /Do not fix anything/);
  assert.match(light, /Write `## Preview`/);
  assert.match(light, /Write \.harness\/pr-body\.md/);
  assert.match(light, /set `## Status` to `review-done` with nothing after it/);
  assert.match(light, /## Rules for every step/);
  assert.match(light, /\.harness\/skills\/testing\/SKILL\.md/);
});

test("a light round 2 or later only checks the fixes, with no review skill and only a changed-files lint and light type-check", () => {
  for (const round of [2, 3]) {
    const light = stepPrompt("review", story, { round, light: true, testingSkill: ".harness/skills/testing/SKILL.md" });
    const label = `round ${round}`;
    assert.match(light, /check the review fixes/, label);
    assert.match(light, /Read only `## Review findings` in \.harness\/state\.md and the diff/, label);
    assert.match(light, /run the story test that covers it/, label);
    assert.match(light, /Add only new `blocking:` lines/, label);
    assert.match(light, /Do not add new non-blocking lines/, label);
    assert.match(light, /If AGENTS\.md gives a changed-files lint or a light type-check command, run each one it gives;\nany error is a blocking finding\./, label);
    assert.match(light, /Do not run the full test suite, full lint or build; they run before the merge\./, label);
    assert.doesNotMatch(light, /full lint, type-check or build/, label);
    assert.match(light, /Do not use the peer-review or review-patterns\nskills/, label);
    assert.doesNotMatch(light, /Review the diff with the `peer-review` skill/, label);
    assert.doesNotMatch(light, /docs\/review-patterns\.md/, label);
    assert.doesNotMatch(light, /Review the whole diff again/, label);
    assert.doesNotMatch(light, /run them; keep only the summary/, label);
    assert.match(light, /Do not fix anything/, label);
    assert.match(light, /Keep `## Preview` and \.harness\/pr-body\.md/, label);
    assert.match(light, /set `## Status` to `review-done` with nothing after it/, label);
    assert.match(light, /\(round \d\)\./, label);
    // Rules and the testing guidelines load in every round, as in full mode.
    assert.match(light, /## Rules for every step/, label);
    assert.match(light, /\.harness\/skills\/testing\/SKILL\.md/, label);
    assert.ok(light.length < stepPrompt("review", story, { round }).length, `${label} is shorter than the full re-review`);
  }
});

test("findingsOnly wins over light, so the memory replay's prompts don't move", () => {
  for (const round of [1, 2]) {
    assert.equal(
      stepPrompt("review", story, { round, findingsOnly: true, light: true }),
      stepPrompt("review", story, { round, findingsOnly: true }),
    );
  }
});

test("Implement after a failed Verify points at ## Verify failures, and only then", () => {
  // Arrange / Act: the same round 2, with and without a failed Verify behind it
  const afterVerify = stepPrompt("implement", story, { round: 2, verifyFailed: true });
  const afterReview = stepPrompt("implement", story, { round: 2 });
  // Assert: each names its own section; round 1 ignores the flag
  assert.match(afterVerify, /## Verify failures/);
  assert.match(afterVerify, /## This step: fix the failing verify/);
  assert.match(afterReview, /## Review findings/);
  assert.match(afterReview, /## This step: fix the review findings/);
  assert.equal(stepPrompt("implement", story, { round: 1, verifyFailed: true }), stepPrompt("implement", story, { round: 1 }));
});

test("light mode changes only Review", () => {
  for (const step of LOOP_STEPS.filter((s) => s !== "review")) {
    const extra: StepExtra = { round: 2 };
    assert.equal(stepPrompt(step, story, { ...extra, light: true }), stepPrompt(step, story, extra), step);
  }
});

const threeCycles = "# S\n\n## Cycles\n- [x] Cycle 1 — one\n- [ ] Cycle 2 — two\n- [ ] Cycle 3 — three\n";

test("implementStart: round 1 with subagent cycles and cycles open is one parent with every open cycle", () => {
  const start = implementStart(threeCycles, 1, true);
  assert.deepEqual("cycles" in start && start.cycles.map((cycle) => cycle.number), [2, 3]);
  assert.equal("cycle" in start, false);
});

test("implementStart: without subagent cycles, in a later round, or with nothing open it is one agent on the next open cycle", () => {
  const start = (state: string, round: number, subagents: boolean) => {
    const got = implementStart(state, round, subagents);
    return "cycle" in got ? (got.cycle?.number ?? null) : "parent";
  };
  assert.equal(start(threeCycles, 1, false), 2);
  assert.equal(start(threeCycles, 2, true), 2);
  assert.equal(start("# S\n\n## Cycles\n- [x] Cycle 1 — one\n", 1, true), null);
  assert.equal(start("# S\n", 1, true), null);
});

test("finishedCycles: a subagents parent finished all, a cycle agent its own number, anything else null", () => {
  assert.equal(finishedCycles({ cycles: "subagents", cycle: "2" }), "all");
  assert.equal(finishedCycles({ cycle: "2" }), 2);
  assert.equal(finishedCycles({}), null);
});

const RUN_APP_SCRIPT = /\.harness\/skills\/run-the-app\/scripts\/run-the-app\.mjs/;

test("implement with runApp set tells the agent to run the app on the story's journey before the done marker, in every variant", () => {
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser\n- [ ] Cycle 2 — Rank: test order → sort"));
  const variants: [string, StepExtra][] = [
    ["single agent", { round: 1 }],
    ["fix round", { round: 2 }],
    ["last cycle", { round: 1, cycle: cycles[1] }],
    ["parent", { round: 1, cycles }],
  ];
  for (const [name, extra] of variants) {
    // Arrange/Act: the same step with and without the flag, so the line is the only difference being judged
    const withLine = stepPrompt("implement", story, { ...extra, runApp: true });
    const without = stepPrompt("implement", story, extra);
    assert.match(withLine, RUN_APP_SCRIPT, name);
    assert.match(withLine, /journey/, name);
    assert.match(withLine, /before (you set|the done marker)/i, name);
    assert.doesNotMatch(without, /run-the-app/, name);
  }
});

test("the subagent parent gets the run-the-app line before the cycle brief, and the brief itself has none", () => {
  // Arrange
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser\n- [ ] Cycle 2 — Rank: test order → sort"));
  // Act
  const prompt = stepPrompt("implement", story, { round: 1, cycles, runApp: true });
  const [parent, brief] = prompt.split("\n## Cycle brief\n");
  // Assert: the parent runs the app once every cycle is ticked; subagents never do
  assert.match(parent, /When every cycle is ticked[^\n]*run-the-app\.mjs/);
  assert.doesNotMatch(brief, /run-the-app/);
});

test("review names the runtime evidence verdict: fail is blocking with the reason, not-run is one non-blocking line, pass and absent add nothing", () => {
  const base = stepPrompt("review", story, { round: 1 });
  const fail = stepPrompt("review", story, { round: 1, evidence: { status: "fail", reason: "runtime evidence is stale: it was not taken at the current head" } });
  assert.match(fail, /`blocking:` line[^\n]*runtime evidence is stale: it was not taken at the current head/);
  const notRun = stepPrompt("review", story, { round: 1, evidence: { status: "not-run", reason: "no start script in package.json" } });
  assert.equal(notRun.match(/`non-blocking:` line[^\n]*app was not run/g)?.length, 1);
  assert.match(notRun, /no start script in package\.json/);
  assert.doesNotMatch(notRun, /`blocking:` line[^\n]*runtime evidence/);
  assert.equal(stepPrompt("review", story, { round: 1, evidence: { status: "pass" } }), base);
  // Every live variant carries it; the memory replay's findings-only does not.
  for (const extra of [{ round: 2 }, { round: 1, light: true }, { round: 2, light: true }]) {
    assert.match(stepPrompt("review", story, { ...extra, evidence: { status: "fail", reason: "missing" } }), /`blocking:` line[^\n]*missing/, JSON.stringify(extra));
  }
  for (const round of [1, 2]) {
    const findingsOnly = { round, findingsOnly: true };
    assert.equal(stepPrompt("review", story, { ...findingsOnly, evidence: { status: "fail", reason: "missing" } }), stepPrompt("review", story, findingsOnly));
  }
});

test("implement names the feature ids and map path, and says to create the map with its header; no featureMap gets none; the subagent parent gets it in its closing step", () => {
  // Arrange
  const featureMap = { path: "docs/feature-map.md", ids: ["checkout-empty-form", "search-by-title"] };
  const cycle = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser"))[0];
  // Act
  const withMap = stepPrompt("implement", story, { round: 1, cycle, featureMap });
  const without = stepPrompt("implement", story, { round: 1, cycle });
  // Assert: ids, path, add-or-update, and create-if-missing with the header
  assert.equal(withMap.match(/feature map[^\n]*docs\/feature-map\.md/gi)?.length, 1);
  assert.match(withMap, /checkout-empty-form/);
  assert.match(withMap, /search-by-title/);
  assert.match(withMap, /add or update[^\n]*rows/i);
  assert.match(withMap, /create the file[^\n]*\| ID \| Behavior \| Proof \|/);
  assert.doesNotMatch(without, /feature map/i);
  // The subagent parent gets the line in its closing instruction, and a map with no ids adds nothing
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser\n- [ ] Cycle 2 — Rank: test order → sort"));
  const parent = stepPrompt("implement", story, { round: 1, cycles, featureMap });
  assert.match(parent, /When every cycle is ticked, Feature map: add or update rows in `docs\/feature-map\.md` for `checkout-empty-form`/);
  assert.doesNotMatch(stepPrompt("implement", story, { round: 1, cycles }), /feature map/i);
  assert.equal(stepPrompt("implement", story, { round: 1, cycle, featureMap: { path: "docs/feature-map.md", ids: [] } }), without);
});

test("review adds one blocking line with the feature map reasons on fail; pass and absent add nothing", () => {
  // Arrange
  const base = stepPrompt("review", story, { round: 1 });
  // Act
  const fail = stepPrompt("review", story, {
    round: 1,
    featureCheck: { status: "fail", reasons: ["the feature map has no row for `a`", "`b` names `x.test.ts`, which does not exist"] },
  });
  // Assert
  assert.equal(fail.match(/`blocking:` line[^\n]*feature map/gi)?.length, 1);
  assert.match(fail, /no row for `a`/);
  assert.match(fail, /`b` names `x\.test\.ts`, which does not exist/);
  assert.equal(stepPrompt("review", story, { round: 1, featureCheck: { status: "pass", reasons: [] } }), base);
  // Implement never shows the review line
  assert.doesNotMatch(stepPrompt("implement", story, { round: 1, featureCheck: { status: "fail", reasons: ["r"] } }), /`blocking:`[^\n]*feature map/);
});

test("roundLimitBlock reads the blocking count and rounds back out of afterReview's own reason", () => {
  // Arrange: the real reasons afterReview writes, singular and plural, so the parser cannot drift from the wording.
  const one = afterReview(findings("- [ ] blocking: a — b — c"), "review-done", 3, 3);
  const two = afterReview(findings("- [ ] blocking: a — b — c\n- [ ] blocking: d — e — f"), "review-done", 4, 4);
  const legacy = afterReview(findings(""), "review-failed", 3, 3);

  // Assert
  assert.equal(one.kind, "blocked");
  assert.deepEqual(roundLimitBlock(one.kind === "blocked" ? one.reason : ""), { blocking: 1, rounds: 3 });
  assert.deepEqual(roundLimitBlock(two.kind === "blocked" ? two.reason : ""), { blocking: 2, rounds: 4 });
  // Other block reasons are not round-limit blocks.
  assert.equal(roundLimitBlock(legacy.kind === "blocked" ? legacy.reason : ""), null);
  assert.equal(roundLimitBlock("Implement is blocked; open its session."), null);
});

test("roundLimitBlock round-trips afterReview's reason for any blocking count and round", () => {
  for (let blocking = 1; blocking <= 50; blocking++) {
    // Arrange: `blocking` open blocking findings at the limit.
    const state = findings(Array.from({ length: blocking }, (_, i) => `- [ ] blocking: a${i} — b — c`).join("\n"));
    for (let rounds = 1; rounds <= 50; rounds++) {
      // Act
      const result = afterReview(state, "review-done", rounds, rounds);
      // Assert
      assert.equal(result.kind, "blocked");
      assert.deepEqual(roundLimitBlock(result.kind === "blocked" ? result.reason : ""), { blocking, rounds });
    }
  }
});

test("reviewLimit adds the granted extra rounds to the base, ignoring junk", () => {
  assert.equal(reviewLimit(3, 0), 3);
  assert.equal(reviewLimit(3, 2), 5);
  assert.equal(reviewLimit(3, undefined), 3);
  assert.equal(reviewLimit(3, -1), 3);
  assert.equal(reviewLimit(3, Number.NaN), 3);
});

test("conflictBlock recognises the PR conflict reason and no other", () => {
  assert.equal(conflictBlock(conflictReason(45)), true);
  assert.equal(conflictBlock("PR #45 was closed without merging."), false);
  assert.equal(conflictBlock("Implement is blocked; open its session."), false);
});

test("conflictFixerPrompt names the branch, the base, the tests, the commit and the push", () => {
  const prompt = conflictFixerPrompt("feature/s1", "main");
  assert.match(prompt, /feature\/s1/);
  assert.match(prompt, /git merge origin\/main/);
  assert.match(prompt, /\.harness\/bin\/brief npm test/);
  assert.match(prompt, /Commit/);
  assert.match(prompt, /Push feature\/s1/);
});

test("conflictFixerPrompt keeps both sides' additions and removals and names the size-ceiling marker", () => {
  const prompt = conflictFixerPrompt("feature/s1", "main");
  assert.match(prompt, /both sides' additions and removals/);
  assert.match(prompt, /\/\/ size-ceiling: N/);
  assert.doesNotMatch(prompt, /size-allowlist/);
  assert.match(prompt, /removed stays removed/);
  assert.match(prompt, /both sides changed the same marker, keep the smaller/);
});

test("baseBranch strips origin/ and defaults to main", () => {
  assert.equal(baseBranch("origin/develop"), "develop");
  assert.equal(baseBranch("release/1"), "release/1");
  assert.equal(baseBranch(undefined), "main");
  assert.equal(baseBranch(""), "main");
  assert.equal(baseBranch("origin/"), "main");
});

test("second review: the prompt names the paths and the [2nd] tag; the plain Review prompt does not", () => {
  const paths = ["server/a.ts", "shared/b.ts"];
  const second = stepPrompt("review", story, { round: 1, second: { paths } });
  assert.match(second, /You are the second reviewer, a deeper second look at these high-risk files: server\/a\.ts, shared\/b\.ts\./);
  assert.match(second, /Judge the diff yourself before you read the existing ## Review findings/);
  assert.match(second, /\[2nd\]/);
  const plain = stepPrompt("review", story, { round: 1 });
  assert.doesNotMatch(plain, /second reviewer/);
  assert.doesNotMatch(plain, /\[2nd\]/);
  const many = Array.from({ length: 35 }, (_, i) => `f${i}.ts`);
  const capped = stepPrompt("review", story, { round: 1, second: { paths: many } });
  assert.match(capped, /f29\.ts and 5 more\./);
  assert.doesNotMatch(capped, /f30\.ts/);
});

test("implement with advised set starts with a line to read ## Advisor in state.md first, and the same prompt without it has none", () => {
  // Arrange
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser"));
  const extra: StepExtra = { round: 1, cycle: cycles[0] };
  // Act
  const advised = stepPrompt("implement", story, { ...extra, advised: true });
  const plain = stepPrompt("implement", story, extra);
  // Assert: the line comes first, and says why; other steps and unadvised prompts are untouched
  assert.match(advised.split("\n")[0], /Read `## Advisor` in `\.harness\/state\.md` first/);
  assert.match(advised.split("\n")[0], /advisor/i);
  assert.doesNotMatch(plain, /## Advisor/);
  assert.doesNotMatch(stepPrompt("review", story, { round: 1, advised: true }), /## Advisor/);
});

test("debriefPrompt writes only notes.json, from the diff and the plan, with unfixed findings as Watch notes", () => {
  const prompt = debriefPrompt({ base: "origin/main", branch: "feature/s1", plan: "Plan body here", findings: "- [ ] nit" });
  assert.match(prompt, /\.harness\/debrief\/notes\.json/);
  assert.match(prompt, /only file you write/i);
  assert.match(prompt, /git diff origin\/main\.\.\.HEAD/);
  assert.match(prompt, /Plan body here/);
  assert.match(prompt, /- \[ \] nit/);
  assert.match(prompt, /non-blocking[^\n]*Watch/i);
});

const principles = "# Engineering principles\n## smallest diff\nPRINCIPLES-MARKER";
const twoCycles = () => readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser\n- [ ] Cycle 2 — Rank: test order → sort"));

test("principles are pasted before the story head into plan, implement (cycle, single, fix round) and review, never diagnose, fix or pr", () => {
  // Arrange
  const cycles = twoCycles();
  const pasted: Array<[string, LoopStep, StepExtra]> = [
    ["plan", "plan", { round: 1 }],
    ["implement cycle", "implement", { round: 1, cycle: cycles[0] }],
    ["implement single", "implement", { round: 1 }],
    ["implement fix round", "implement", { round: 2 }],
    ["review", "review", { round: 1 }],
  ];
  // Act and Assert: before the story head, so it caches across stories
  for (const [name, step, extra] of pasted) {
    const prompt = stepPrompt(step, story, { ...extra, principles });
    assert.match(prompt, /PRINCIPLES-MARKER/, name);
    assert.ok(prompt.indexOf("PRINCIPLES-MARKER") < prompt.indexOf(`for story ${story.id}`), name);
  }
  for (const step of ["diagnose", "fix", "pr"] as LoopStep[]) {
    assert.doesNotMatch(stepPrompt(step, story, { round: 1, principles }), /PRINCIPLES-MARKER/, step);
  }
});

test("the implement parent carries the principles inside its cycle brief only, so each subagent gets them", () => {
  // Act
  const parent = stepPrompt("implement", story, { round: 1, cycles: twoCycles(), principles });
  const [before, brief] = parent.split("\n## Cycle brief\n");
  // Assert
  assert.doesNotMatch(before, /PRINCIPLES-MARKER/);
  assert.match(brief, /PRINCIPLES-MARKER/);
});

test("every review variant tells the reviewer to cite the principle by name", () => {
  // Arrange: full, re-review, light, light re-review and findings only
  const cites = 'start "what is wrong" with the principle\'s name, for example `speculative abstraction: …`';
  const variants: Array<[string, StepExtra]> = [
    ["full", { round: 1 }],
    ["re-review", { round: 2 }],
    ["light", { round: 1, light: true }],
    ["light re-review", { round: 2, light: true }],
    ["findings only", { round: 1, findingsOnly: true }],
  ];
  // Act and Assert
  for (const [name, extra] of variants) {
    assert.ok(stepPrompt("review", story, { ...extra, principles }).includes(cites), name);
  }
});

test("with no principles, or empty ones, every step prompt is unchanged", () => {
  const cycles = readCycles(state("- [ ] Cycle 1 — Parse: test parse → parser\n- [ ] Cycle 2 — Rank: test order → sort"));
  for (const step of LOOP_STEPS) {
    for (const extra of [{ round: 1 }, { round: 2 }, { round: 1, cycles }] as StepExtra[]) {
      assert.equal(stepPrompt(step, story, { ...extra, principles: "" }), stepPrompt(step, story, extra), step);
      assert.equal(stepPrompt(step, story, { ...extra, principles: undefined }), stepPrompt(step, story, extra), step);
    }
  }
});

test("the seeded state has a ## Proof section, and the plan and diagnose steps ask for Run, Expect or Exempt", () => {
  assert.match(seedState(story), /^## Proof$/m, "seed has a ## Proof heading");
  for (const step of ["plan", "diagnose"] as const) {
    const prompt = stepPrompt(step, story, { round: 1 });
    assert.ok(prompt.includes("## Proof"), `${step} prompt names ## Proof`);
    for (const label of ["**Run:**", "**Expect:**", "**Exempt:**"]) assert.ok(prompt.includes(label), `${step} prompt asks for ${label}`);
  }
});
