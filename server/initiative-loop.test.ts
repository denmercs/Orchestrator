// size-ceiling: 5204
import { APPROVE_MESSAGE } from "./gate-actions";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock, test } from "node:test";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { loopTurnEnded } from "./loop-host-paseo";
import type { LoopHost } from "../shared/loop-host";
import { fakeLoopHost, type FakeAgent } from "../test-support/fake-loop-host";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES, STEP_PHASES, type SkillSource } from "../shared/pipeline";
import { readMarker } from "../shared/story-method";
import { readOutcome } from "../shared/story-outcome";
import { gatesOf } from "../shared/gates";
import type { TelemetryRow } from "./context-telemetry";
import { worktreeFingerprint } from "./turn-progress";
import { frontmatter, readStories, writeFrontmatter } from "./harness-layout";
import { nudgePrompt } from "./story-steps";
import { sourceId } from "./skill-sources";
import { activityFile, readActivity } from "./activity-log";
import { nodeStub } from "../test-support/platform.mjs";
import { passingVerifyDriver } from "../test-support/passing-verify-driver";

// A home folder of this run's own: the loop's registry and the fake gh live here.
const home = mkdtempSync(join(tmpdir(), "loop-home-"));
process.env.HOME = home;
// gh answers `pr view` with whatever ghPr() last set, and fails when nothing is set.
const ghReply = join(home, "gh-reply.json");
// Every call's arguments are appended to ghCalls, so a test can see that `pr merge` was never run.
const ghCalls = join(home, "gh-calls.txt");
const ghAfterMerge = join(home, "gh-after-merge.json");
// A merge that works: the view after it answers with ghOnMerge.
const ghOnMerge = join(home, "gh-on-merge.json");
process.env.GH_BIN = nodeStub(
  home,
  "gh.mjs",
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(ghCalls)}, process.argv.slice(2).join(" ") + "\\n");
// A merge that fails because the PR merged meanwhile: the next view answers with ghAfterMerge.
if (process.argv.includes("merge") && fs.existsSync(${JSON.stringify(ghAfterMerge)})) {
  fs.renameSync(${JSON.stringify(ghAfterMerge)}, ${JSON.stringify(ghReply)});
  process.stderr.write("Pull request is already merged");
  process.exit(1);
}
if (process.argv.includes("merge") && fs.existsSync(${JSON.stringify(ghOnMerge)})) {
  fs.renameSync(${JSON.stringify(ghOnMerge)}, ${JSON.stringify(ghReply)});
  process.exit(0);
}
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`,
);
const ghPr = (state: string | null, statusCheckRollup: unknown[] = [], mergedAt?: string, headRefOid = "abc", mergeable = "MERGEABLE", mergeCommit?: string) => {
  if (state) writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state, headRefOid, statusCheckRollup, mergedAt, mergeable, mergeCommit: mergeCommit ? { oid: mergeCommit } : null }), "utf8");
  else rmSync(ghReply, { force: true });
};
const failedCheck = {
  __typename: "CheckRun",
  name: "test",
  workflowName: "CI",
  status: "COMPLETED",
  conclusion: "FAILURE",
  detailsUrl: "https://gh/actions/runs/9/job/1",
  completedAt: "2026-10-08T12:00:00Z",
};
const { createInitiativeLoop: createLoop, initiativeLoopsFile, RESUME_LINE, RESTART_LINE, phaseHeld } = await import("./initiative-loop");
// Every loop in this file reads and writes this run's registry, never the real home folder's (on Windows,
// HOME doesn't move homedir()).
const registry = initiativeLoopsFile(home);
const createInitiativeLoop = (...args: Parameters<typeof createLoop>) => {
  const withRegistry: Parameters<typeof createLoop> = [...args];
  withRegistry[9] ??= registry;
  return createLoop(...withRegistry);
};

type Agent = FakeAgent;

// A repo with one initiative (loop on), one phase and one story mid-Implement in a worktree.
function fixture(agent = "a1", packageName = "@denmercs/orchestrator") {
  const root = mkdtempSync(join(tmpdir(), "loop-repo-"));
  const worktree = join(root, "wt");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  // The loop commits each finished step in the worktree, so it has to be a repo.
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: packageName }));
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(
    story,
    `---\nid: S1\ntitle: Demo story\nstatus: implementing\nstep: implement\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: ${agent}\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-running\n", "utf8");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = {
    kind: "initiative-loop",
    "loop-repo": root,
    "loop-initiative": "demo",
    "loop-phase": "1-meter",
    "loop-story": "S1",
    "loop-step": "implement",
    "loop-round": "1",
  };
  return { root, worktree, story, labels };
}

// A fake LoopHost: `api` is an alias of `host` so tests can pass either name into the loop.
function fakePaseo(live: Agent[], usage?: { providers: unknown[] | null }) {
  const bag = fakeLoopHost(live, usage);
  const host: LoopHost = {
    ...bag.host,
    refreshSession: async (id) => {
      const found = await bag.host.refreshSession(id);
      return found ? { ...found, status: found.status ?? "idle" } : found;
    },
  };
  return { host, api: host, created: bag.created, sent: bag.sent, archived: bag.archived, live: bag.live };
}

const noExtras = async () => ({ phases: DEFAULT_PHASES, sources: [] });
const loop = () =>
  createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, noExtras);
const storyMeta = (file: string) => frontmatter(readFileSync(file, "utf8"));

test("handOver moves agent: only when it names the old id", async () => {
  const { story, labels } = fixture("a1");
  const initiative = loop();

  await initiative.handOver(labels, "a1", "a2");
  assert.equal(storyMeta(story).agent, "a2");

  await initiative.handOver(labels, "a1", "a3");
  assert.equal(storyMeta(story).agent, "a2");
});

test("stepActive: true only for the story's agent while its marker is <step>-running", async () => {
  const { worktree, labels } = fixture("a1");
  const initiative = loop();
  assert.equal(await initiative.stepActive(labels, "a1"), true);
  assert.equal(await initiative.stepActive(labels, "other"), false);

  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nimplement-done\n", "utf8");
  assert.equal(await initiative.stepActive(labels, "a1"), false);
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nreview-running\n", "utf8");
  assert.equal(await initiative.stepActive(labels, "a1"), false);

  assert.equal(await initiative.stepActive({ ...labels, "loop-story": "S99" }, "a1"), false);
});

test("resumePrompt is the step prompt plus the resume line", async () => {
  const { labels } = fixture();
  const prompt = await loop().resumePrompt(labels);

  assert.ok(prompt);
  assert.match(prompt, /^Implement for story S1 — Demo story\.$/m);
  assert.match(prompt, /## This step: implement the story/);
  assert.ok(prompt.endsWith(`\n\n${RESUME_LINE}`));
  assert.equal(await loop().resumePrompt({ ...labels, "loop-story": "S9" }), null);
});

test("resumePrompt gives a cycle agent back its cycle and the plan", async () => {
  const { worktree, labels } = fixture();
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Plan\nChange server/meter.ts.\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n",
    "utf8",
  );
  const prompt = await loop().resumePrompt({ ...labels, "loop-cycle": "2" });

  assert.ok(prompt);
  assert.match(prompt, /^Implement cycle 2 for story S1 — Demo story\.$/m);
  assert.match(prompt, /## Cycle 2 only\n- \[ \] Cycle 2 — Warns/);
  assert.match(prompt, /Change server\/meter\.ts\./);
  assert.ok(prompt.endsWith(`\n\n${RESUME_LINE}`));
});

test("resumePrompt gives a parent Implement agent back only the cycles still unticked", async () => {
  const { worktree, labels } = fixture();
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Plan\nChange server/meter.ts.\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n- [ ] Cycle 3 — Resets: reset test → clear\n",
    "utf8",
  );
  const prompt = await loop().resumePrompt({ ...labels, "loop-cycles": "subagents" });

  assert.ok(prompt);
  assert.match(prompt, /## This step: run the cycles in subagents/);
  assert.match(prompt, /## Cycles to run\n- \[ \] Cycle 2 — Warns.*\n- \[ \] Cycle 3 — Resets/);
  assert.doesNotMatch(prompt, /Cycle 1 — Reads/);
  assert.match(prompt, /Change server\/meter\.ts\./);
  assert.ok(prompt.endsWith(`\n\n${RESUME_LINE}`));
});

test("after a hand-over, the new agent's implement-done starts exactly one Review agent; a repeat turn end and a tick start none", async () => {
  const { story, worktree, labels } = fixture("a1");
  // The fresh compact archived a1; f1 carries the same loop labels.
  const { api, created } = fakePaseo([{ id: "f1", labels: { ...labels, "context-from": "a1" } }]);
  const initiative = loop();
  await initiative.handOver(labels, "a1", "f1");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  const turnEnded = { agentId: "f1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await initiative.onTurnEnded(api, turnEnded);
  await initiative.onTurnEnded(api, turnEnded);
  await initiative.tick();

  assert.deepEqual(
    created.map((agent) => [agent.workspace, agent.labels["loop-step"], agent.labels["loop-round"]]),
    [["ws1", "review", "1"]],
  );
  assert.equal(storyMeta(story).agent, "n1");
  assert.equal(storyMeta(story).step, "review");
});

test("a story marked pause_after_step blocks as a manager pause when Implement finishes, starts nothing, and clears the mark", async () => {
  const { story, worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  // The person asked to pause after this step; the agent then finishes it.
  writeFileSync(story, readFileSync(story, "utf8").replace("agent: a1\n", "agent: a1\npause_after_step: true\n"), "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await initiative.onTurnEnded(api, turnEnded);
  await initiative.tick();

  // Blocked on the person's choice, from implementing, with nothing started and the mark spent.
  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_kind, "manager-pause");
  assert.equal(meta.blocked_from, "implementing");
  assert.equal(meta.blocked_reason, "Paused after Implement, as you asked.");
  assert.ok(!meta.pause_after_step);
  assert.deepEqual(created, []);
  assert.match(readFileSync(join(worktree, ".harness", "state.md"), "utf8"), /implement-done/);
});

test("setPauseAfterStep marks and unmarks a running story, and refuses a story that isn't running with its current state", async () => {
  const { root, story } = fixture("a1");
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const on = await initiative.setPauseAfterStep(ref, true);
  assert.equal(on.error, null);
  assert.equal(storyMeta(story).pause_after_step, "true");

  const off = await initiative.setPauseAfterStep(ref, false);
  assert.equal(off.error, null);
  assert.ok(!storyMeta(story).pause_after_step);

  // A todo story and an unknown story are refused, and the file is left as it was.
  writeFrontmatter(story, { status: "todo" });
  const refused = await initiative.setPauseAfterStep(ref, true);
  assert.match(refused.error ?? "", /todo/);
  assert.equal(refused.status, "todo");
  assert.ok(!storyMeta(story).pause_after_step);
  const missing = await initiative.setPauseAfterStep({ ...ref, storyId: "S9" }, true);
  assert.match(missing.error ?? "", /isn't on that board/);

  // A story at its PR step is refused: reconcile never pauses there, so the mark would outlive the PR.
  writeFrontmatter(story, { status: "pr-open", step: "pr" });
  const atPr = await initiative.setPauseAfterStep(ref, true);
  assert.match(atPr.error ?? "", /PR step/);
  assert.ok(!storyMeta(story).pause_after_step);
});

test("pauseStory turns a stuck block into a manager pause that keeps where it came from; other states are refused with their state", async () => {
  const { root, story } = fixture("a1");
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  // Running, so there is nothing stuck to pause.
  const running = await initiative.pauseStory(ref);
  assert.match(running.error ?? "", /implementing/);
  assert.equal(running.status, "implementing");
  assert.equal(storyMeta(story).status, "implementing");

  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "stuck", blocked_reason: "Going in circles." });
  const paused = await initiative.pauseStory(ref);

  assert.equal(paused.error, null);
  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_kind, "manager-pause");
  assert.equal(meta.blocked_from, "implementing");

  // Pausing again is refused: it is no longer a stuck block.
  const again = await initiative.pauseStory(ref);
  assert.match(again.error ?? "", /manager-pause/);
  assert.equal(again.status, "blocked");
});

test("resumeManagerPause reopens a paused story and starts the next step at once; anything else is refused with its state", async () => {
  const { root, story, worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  // Not paused: refused, and nothing starts.
  const refused = await initiative.resumeManagerPause(ref);
  assert.match(refused.error ?? "", /implementing/);
  assert.equal(refused.status, "implementing");

  // Paused after Implement: its marker is implement-done.
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "manager-pause", blocked_reason: "Paused after Implement, as you asked." });
  const resumed = await initiative.resumeManagerPause(ref);

  assert.equal(resumed.error, null);
  assert.equal(storyMeta(story).step, "review");
  assert.deepEqual(
    created.map((agent) => agent.labels["loop-step"]),
    ["review"],
  );

  // The review agent is mid-step (not done), so the tick after Resume has nothing to advance.
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-running\n", "utf8");
  // A pause that began on a stuck block keeps the signal, and Resume acknowledges it so the story isn't blocked again for it.
  writeFrontmatter(story, { status: "blocked", blocked_from: "reviewing", block_kind: "stuck", stuck_signal: "idle", blocked_reason: "Idle." });
  assert.equal((await initiative.pauseStory(ref)).error, null);
  assert.equal(storyMeta(story).stuck_signal, "idle");
  assert.equal((await initiative.resumeManagerPause(ref)).error, null);
  assert.equal(storyMeta(story).stuck_ack, "idle");

  // A story blocked on something else is refused and left alone.
  writeFrontmatter(story, { status: "blocked", blocked_from: "reviewing", block_kind: "stuck" });
  const other = await initiative.resumeManagerPause(ref);
  assert.match(other.error ?? "", /stuck/);
  assert.equal(storyMeta(story).status, "blocked");
});

test("a started step's agent gets the config readAgentConfig returns for that step and the loop config", async () => {
  const { worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const asked: [string, unknown][] = [];
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async (_api, step, loopConfig) => {
      asked.push([step, loopConfig]);
      return { provider: `claude/${step}-model`, modeId: "auto" };
    },
    noExtras,
  );
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await initiative.onTurnEnded(api, turnEnded);

  assert.deepEqual(asked, [["review", DEFAULT_LOOP_CONFIG]]);
  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-step"], agent.config]),
    [["review", { provider: "claude/claude-opus-5-5", modeId: "auto" }]],
  );
});

test("a Review agent started with a missing Plan path is created and told; resumePrompt says the same", async () => {
  const { worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  // The loop commits the finished step, and this test leaves a file to commit.
  execFileSync("git", ["config", "user.email", "loop@test"], { cwd: worktree });
  execFileSync("git", ["config", "user.name", "Loop"], { cwd: worktree });
  mkdirSync(join(worktree, "server"), { recursive: true });
  writeFileSync(join(worktree, "server", "meter.ts"), "export {};\n", "utf8");
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Plan\n**Files:** `server/meter.ts`, `server/gone.ts`, `server/fresh.ts` (new)\n",
    "utf8",
  );
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];
  const initiative = loop();

  await initiative.onTurnEnded(api, turnEnded);

  const line = "These paths in ## Plan don't exist: server/gone.ts. Find the right ones and correct ## Plan.";
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["review"]);
  assert.ok(created[0].prompt?.includes(line));
  const resumed = await initiative.resumePrompt(created[0].labels);
  assert.ok(resumed?.includes(line));
});

// A folder source holding skills/tdd/SKILL.md.
function tddSource(): SkillSource {
  const location = join(realpathSync(mkdtempSync(join(tmpdir(), "loop-source-"))), "source");
  mkdirSync(join(location, "skills", "tdd"), { recursive: true });
  writeFileSync(join(location, "skills", "tdd", "SKILL.md"), "---\nname: tdd\ndescription: Red, green.\n---\n# TDD\n", "utf8");
  return { id: sourceId(location), label: "source", location, kind: "personal", enabled: true, pin: null };
}

// Fakes the turn end of the story's plan agent a1, with Implement cycle 1 next.
function planDone() {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "planning", step: "plan" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "plan" } }]);
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\nChange `server/meter.ts`.\n\n**Files:**\n- `server/meter.ts`\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n",
    "utf8",
  );
  const turnEnded = (id: string) =>
    ({ agentId: id, outcome: { kind: "completed" } }) as unknown as Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];
  return { ...fx, api, created, sent, turnEnded };
}

test("plan-done with two unticked cycles starts one parent Implement agent; with subagentCycles off, the Cycle 1 agent", async () => {
  const twoCycles =
    "# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\nChange `server/meter.ts`.\n\n**Files:**\n- `server/meter.ts`\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n";
  const parent = planDone();
  writeFileSync(join(parent.worktree, ".harness", "state.md"), twoCycles, "utf8");

  await loop().onTurnEnded(parent.api, parent.turnEnded("a1"));

  assert.equal(parent.created.length, 1);
  const [agent] = parent.created;
  assert.equal(agent.labels["loop-step"], "implement");
  assert.equal(agent.labels["loop-cycles"], "subagents");
  assert.equal(agent.labels["loop-cycle"], undefined);
  assert.match(agent.prompt ?? "", /## This step: run the cycles in subagents/);
  assert.match(agent.prompt ?? "", /## Cycles to run\n- \[ \] Cycle 1 — Reads.*\n- \[ \] Cycle 2 — Warns/);
  assert.equal(storyMeta(parent.story).cycles, "subagents");
  assert.equal(storyMeta(parent.story).cycle, undefined);

  const perCycle = planDone();
  writeFileSync(join(perCycle.worktree, ".harness", "state.md"), twoCycles, "utf8");
  const off = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );

  await off.onTurnEnded(perCycle.api, perCycle.turnEnded("a1"));

  assert.deepEqual(
    perCycle.created.map((item) => [item.labels["loop-cycle"], item.labels["loop-cycles"]]),
    [["1", undefined]],
  );
  assert.match(perCycle.created[0].prompt ?? "", /## Cycle 1 only/);
  assert.equal(storyMeta(perCycle.story).cycles, undefined);
});

// Fakes the turn end of the story's Diagnose agent a1 with `## Status` set to `status`.
function diagnoseEnded(status: string) {
  const fx = planDone();
  writeFrontmatter(fx.story, { step: "diagnose" });
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    `# S1 — Demo story\n\n## Status\n${status}\n\n## Plan\nChange \`server/meter.ts\`.\n\n**Files:**\n- \`server/meter.ts\`\n\n## Cycles\n- [ ] Cycle 1 — Reproduces: failing regression test → fix\n`,
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "diagnose" } }]);
  return { ...fx, api, created };
}

test("diagnose-done starts one Implement agent with no approval gate", async () => {
  const fx = diagnoseEnded("diagnose-done");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.equal(storyMeta(fx.story).status, "implementing");
});

test("a Diagnose turn that ends without a marker is stalled, not awaiting approval", async () => {
  const fx = diagnoseEnded("diagnose-running");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.equal(fx.created.length, 0);
  assert.equal(storyMeta(fx.story).status, "planning");
  assert.equal(storyMeta(fx.story).stalled, "It ended its turn without writing the step's marker.");
});

test("diagnose-blocked blocks the story with its reason", async () => {
  const fx = diagnoseEnded("diagnose-blocked\nCannot reproduce on main.");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.equal(fx.created.length, 0);
  assert.equal(storyMeta(fx.story).status, "blocked");
  assert.equal(storyMeta(fx.story).blocked_reason, "Cannot reproduce on main.");
  assert.equal(storyMeta(fx.story).block_kind, "step");
});

test("a Diagnose blocked by the retry limit that then writes diagnose-done is resumed and starts Implement", async () => {
  const fx = diagnoseEnded("diagnose-done");
  writeFrontmatter(fx.story, { status: "blocked", blocked_from: "planning", block_kind: "step", block_cause: "idle", cause_tally: "idle:2" });

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.deepEqual([storyMeta(fx.story).status, storyMeta(fx.story).block_kind], ["implementing", undefined]);
});

test("starting a new step clears the stuck counters and the nudge", async () => {
  const fx = diagnoseEnded("diagnose-done");
  writeFrontmatter(fx.story, { idle_turns: 2, fail_tests: '["a"]', fail_runs: 2, stuck_nudged: 1, mid_turn: "t1", mid_fingerprint: "f", mid_changed: "2026-10-11T09:00:00.000Z", mid_nudged: "2026-10-11T09:00:00.000Z" });

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.idle_turns, meta.fail_tests, meta.fail_runs, meta.stuck_nudged], [undefined, undefined, undefined, undefined]);
  assert.deepEqual([meta.mid_turn, meta.mid_fingerprint, meta.mid_changed, meta.mid_nudged], [undefined, undefined, undefined, undefined]);
});

test("starting a new step clears the stuck acknowledgement and signal", async () => {
  const fx = diagnoseEnded("diagnose-done");
  writeFrontmatter(fx.story, { stuck_ack: "idle", stuck_signal: "idle" });

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.stuck_ack, meta.stuck_signal], [undefined, undefined]);
});

test("reopen clears the stuck counters and the nudge", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_from: "implementing",
    block_kind: "stuck",
    idle_turns: 3,
    fail_tests: '["a"]',
    fail_runs: 3,
    stuck_nudged: 1,
    mid_turn: "t1", mid_fingerprint: "f", mid_changed: "2026-10-11T09:00:00.000Z", mid_nudged: "2026-10-11T09:00:00.000Z",
  });

  await loop().reopen({ repo: root, initiative: "demo", storyId: "S1" });

  const meta = storyMeta(story);
  assert.deepEqual([meta.idle_turns, meta.fail_tests, meta.fail_runs, meta.stuck_nudged], [undefined, undefined, undefined, undefined]);
  assert.deepEqual([meta.mid_turn, meta.mid_fingerprint, meta.mid_changed, meta.mid_nudged], [undefined, undefined, undefined, undefined]);
});

test("a per-cycle agent's implement-done with cycles left hands them to one parent Implement agent", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { cycle: 1 });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n- [ ] Cycle 3 — Resets: reset test → reset\n",
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-cycle": "1" } }]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await loop().onTurnEnded(api, turnEnded);

  assert.equal(git("log", "--format=%s"), "Reads");
  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-cycle"], agent.labels["loop-cycles"]]),
    [[undefined, "subagents"]],
  );
  assert.match(created[0].prompt ?? "", /## Cycles to run\n- \[ \] Cycle 2 — Warns.*\n- \[ \] Cycle 3 — Resets/);
  assert.equal(storyMeta(fx.story).cycles, "subagents");
});

// A finished step in a fresh worktree repo with `## Status` set to `status`; returns the worktree's last commit subject.
async function commitAfter(step: string, status: string, frontmatter: Record<string, string | number | null>, labels: Record<string, string>) {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, frontmatter);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  // A bare origin the fix push can reach.
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "HEAD");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    `# S1 — Demo story\n\n## Status\n${status}\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n`,
    "utf8",
  );
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": step, ...labels } }]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];
  await loop().onTurnEnded(api, turnEnded);
  return { subject: git("log", "-1", "--format=%s"), meta: storyMeta(fx.story) };
}

test("a cycle's implement-done commits with the agent's subject, cleaned; without one, the cycle name", async () => {
  const given = await commitAfter("implement", "implement-done\nS1: Read the meter from settings", { cycle: 1 }, { "loop-cycle": "1" });
  assert.equal(given.subject, "Read the meter from settings");

  const none = await commitAfter("implement", "implement-done", { cycle: 1 }, { "loop-cycle": "1" });
  assert.equal(none.subject, "Reads");
});

test("a Fix CI agent's fix-done commits with its subject; without one, 'Fix failing CI checks'", async () => {
  const given = await commitAfter("fix", "fix-done\nS1: Wait for the meter before reading it", { status: "pr-open", step: "pr" }, {});
  assert.equal(given.subject, "Wait for the meter before reading it");
  assert.equal(given.meta.status, "pr-open");

  const none = await commitAfter("fix", "fix-done", { status: "pr-open", step: "pr" }, {});
  assert.equal(none.subject, "Fix failing CI checks");
});

test("review-done on a branch with no commits over its base closes the story without a PR", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "review" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  const before = Date.now();

  await loop().onTurnEnded(api, turnEnded);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.pr, meta.blocked_reason], ["merged", undefined, undefined]);
  const stamped = Date.parse(String(meta.merged_at));
  assert.ok(stamped >= before && stamped <= Date.now(), `merged_at ${meta.merged_at} is not within the run`);
  assert.match(readFileSync(fx.story, "utf8"), /### Nothing to ship/);
  assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
});

test("an older Implement agent without the parent label doesn't move a story its parent owns", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { cycles: "subagents", agent: "n9" });
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n",
    "utf8",
  );
  // a1 is a round-1 Implement agent from before the parent: same step, no cycle, no `loop-cycles`.
  const { api, created } = fakePaseo([
    { id: "a1", labels: fx.labels },
    { id: "n9", labels: { ...fx.labels, "loop-cycles": "subagents" } },
  ]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await loop().onTurnEnded(api, turnEnded);

  assert.equal(created.length, 0);
  assert.equal(storyMeta(fx.story).status, "implementing");
});

// A pipeline whose Implement phase has the tdd extra from a connected folder source.
function tddPipeline() {
  const source = tddSource();
  const phases = DEFAULT_PHASES.map((phase) =>
    phase.id === "implement" ? { ...phase, extras: [{ name: "tdd", source: source.id }] } : phase,
  );
  return { phases, sources: [source] };
}

// A loop that reads `pipeline` on each call, so a test can change it between steps. One agent per
// cycle, as these tests were written for.
function tddLoop(pipeline = tddPipeline()) {
  return createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }),
    async () => FALLBACK_AGENT_CONFIG,
    async () => pipeline,
  );
}

test("an Implement step copies its extras into the worktree and names them in the prompt", async () => {
  const { story, worktree, api, created, turnEnded } = planDone();
  const initiative = tddLoop();

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-cycle"]]), [["implement", "1"]]);
  assert.ok(existsSync(join(worktree, ".claude", "skills", "tdd", "SKILL.md")), "expected .claude/skills/tdd/SKILL.md");
  assert.ok(created[0].prompt?.includes("Also use these skills: tdd (.agents/skills/tdd/SKILL.md)."), created[0].prompt);
  assert.equal(storyMeta(story).step_skills, "tdd (.agents/skills/tdd/SKILL.md)");
});

test("a resumed Implement agent gets the first prompt's skills line even after the phase drops the extra", async () => {
  const { api, created, turnEnded } = planDone();
  const pipeline = tddPipeline();
  const initiative = tddLoop(pipeline);
  await initiative.onTurnEnded(api, turnEnded("a1"));
  pipeline.phases = DEFAULT_PHASES;

  const prompt = await initiative.resumePrompt(created[0].labels);

  assert.ok(prompt?.includes("Also use these skills: tdd (.agents/skills/tdd/SKILL.md)."), prompt ?? "no resume prompt");
});

test("a resumed Implement agent whose story has no step_skills gets the looked-up paths", async () => {
  const { story, api, created, turnEnded } = planDone();
  const initiative = tddLoop();
  await initiative.onTurnEnded(api, turnEnded("a1"));
  writeFrontmatter(story, { step_skills: null });

  const prompt = await initiative.resumePrompt(created[0].labels);

  assert.equal(storyMeta(story).step_skills, undefined);
  assert.ok(prompt?.includes("Also use these skills: tdd (.agents/skills/tdd/SKILL.md)."), prompt ?? "no resume prompt");
});

test("a skill copy that throws doesn't stop the step; its error goes on the story", async () => {
  const { story, worktree, api, created, turnEnded } = planDone();
  // A file where the .claude folder should be, so creating .claude/skills fails mid-copy.
  writeFileSync(join(worktree, ".claude"), "", "utf8");
  const initiative = tddLoop();

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.match(storyMeta(story).skill_warnings ?? "", /^skills: /);
  assert.ok(created[0].prompt?.includes("Also use these skills: tdd."), created[0].prompt);
});

test("a skill warning doesn't stop the step; it goes on the story until a clean step start clears it", async () => {
  const { story, worktree, api, created, turnEnded } = planDone();
  const phases = DEFAULT_PHASES.map((phase) =>
    phase.id === "implement" ? { ...phase, extras: [{ name: "tdd", source: "gone" }] } : phase,
  );
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases, sources: [] }),
  );

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.equal(storyMeta(story).skill_warnings, 'tdd: source "gone" is not connected or is off.');

  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await initiative.onTurnEnded(api, turnEnded("n1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement", "review"]);
  assert.equal(storyMeta(story).skill_warnings, undefined);
});

test("an unreadable pipeline doesn't stop the step; its error goes on the story", async () => {
  const { story, api, created, turnEnded } = planDone();
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => {
      throw new Error("settings unreadable");
    },
  );

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.match(storyMeta(story).skill_warnings ?? "", /settings unreadable/);
});

type TurnEnded = Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];
// Takes the outcome as Paseo words it (`error: { message }`) and hands the loop its own event.
const ended = (id: string, outcome: Record<string, unknown>, timeline: unknown[] = []): TurnEnded =>
  loopTurnEnded({ agent: { id } as PluginHookAgent, outcome: outcome as unknown as PluginTurnOutcome, timeline });

test("a failed turn marks the step stalled with its cause; the tick nudges that session once and tallies the cause", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "failed", error: { message: "boom" } }));
  assert.deepEqual([storyMeta(story).stalled, storyMeta(story).stalled_cause], ["Its last turn failed: boom", "session-died"]);
  assert.deepEqual(sent, [], "the turn end itself sends nothing; the tick does");

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("Its last turn failed: boom") }]);
  assert.deepEqual(created, []);
  assert.equal(storyMeta(story).cause_tally, "session-died:1");
  assert.deepEqual([storyMeta(story).stalled, storyMeta(story).stalled_cause, storyMeta(story).status], [undefined, undefined, "implementing"]);
});

const limitMessage = (resets: Date) => `Claude AI usage limit reached|${Math.floor(resets.getTime() / 1000)}`;

test("a turn that hit the usage limit pauses the story until the reset: no nudge, no retry, no new story", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "failed", error: { message: limitMessage(new Date(Date.now() + 3_600_000)) } }));
  assert.equal(storyMeta(story).stalled, undefined);
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).cause_tally, undefined);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a turn that ends on the usage limit as its reply pauses the story too, not a stall", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  const timeline = [
    { type: "user_message", text: "Carry on with this step." },
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am (America/Chicago)" },
  ];

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));
  assert.equal(storyMeta(story).stalled, undefined);
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());

  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).cause_tally, undefined);
});

test("a reply that only talks about the usage limit mid-work is still a stall", async () => {
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am" },
    { type: "assistant_message", text: "I updated usage-limit.ts so the loop waits for the reset." },
  ];

  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  assert.equal(storyMeta(story).paused_until, undefined);
  assert.equal(storyMeta(story).stalled, "It ended its turn without writing the step's marker.");
});

test("a reply that only mentions a limit is a stall, not a pause: no hold on new stories", async () => {
  for (const text of [
    "rate limit reached",
    "retry limit reached",
    `The loop pauses on the usage limit. ${"More detail on how. ".repeat(12)}`,
  ]) {
    const { story, labels } = fixture("a1");
    const { api } = fakePaseo([{ id: "a1", labels }]);

    await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "assistant_message", text }]));

    assert.equal(storyMeta(story).paused_until, undefined, text);
    assert.equal(storyMeta(story).stalled, "It ended its turn without writing the step's marker.", text);
  }
});

test("the real notice as the reply pauses the story for Claude, so only Claude's stories are held", async () => {
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [{ type: "assistant_message", text: limitMessage(new Date(Date.now() + 3_600_000)) }];

  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  assert.equal(storyMeta(story).paused_for, "claude");
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());
});

test("once the reset has passed, the tick nudges the paused session without counting a retry", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:1", paused_until: new Date(Date.now() - 1000).toISOString() });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("The usage limit has reset.") }]);
  assert.deepEqual(created, []);
  assert.equal(storyMeta(story).paused_until, undefined);
  assert.equal(storyMeta(story).cause_tally, "idle:1");
});

test("a paused story at maxRetries still resumes: the pause isn't a retry", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", paused_until: new Date(Date.now() - 1000).toISOString() });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a pause that ended inside the hold window waits for the window to close", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const hour = new Date().getHours();
  const holding = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, holdFrom: hour, holdUntil: (hour + 2) % 24 }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );
  holding.rememberHost(api);

  await holding.tick();
  assert.deepEqual(sent, []);
  assert.ok(storyMeta(story).paused_until);

  const open = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, holdFrom: (hour + 1) % 24, holdUntil: (hour + 2) % 24 }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );
  open.rememberHost(api);
  await open.tick();
  assert.equal(sent.length, 1);
});

// Live plan usage from the daemon: Claude's five-hour window at `usedPct`, resetting in an hour.
const claudeAt = (usedPct: number, resetsAt = new Date(Date.now() + 3_600_000)) => [
  { providerId: "claude", status: "available", planLabel: "Max", windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: resetsAt.toISOString() }] },
];
const cursorAt = (usedPct: number, resetsAt = new Date(Date.now() + 3_600_000)) => [
  { providerId: "cursor", status: "available", planLabel: "Pro", windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: resetsAt.toISOString() }] },
];

test("a stalled step whose provider is at its plan limit is paused, not nudged: no retry counted", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker.", cause_tally: "idle:1" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  const meta = storyMeta(story);
  assert.ok(Date.parse(meta.paused_until ?? "") > Date.now() + 3_600_000);
  assert.equal(meta.paused_for, "claude");
  assert.equal(meta.stalled, undefined);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.status, "implementing");
});

test("a dead session whose provider is at its plan limit isn't restarted into it", async () => {
  const { story } = fixture("a1");
  const { api, created } = fakePaseo([], { providers: claudeAt(99.5) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(created, []);
  assert.equal(storyMeta(story).paused_for, "claude");
  assert.equal(storyMeta(story).cause_tally, undefined);
});

test("a pause whose reset passed while the limit still holds is paused again, not nudged", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  const weekly = new Date(Date.now() + 3 * 86_400_000);
  const { api, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100, weekly) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(sent, []);
  assert.equal(Date.parse(storyMeta(story).paused_until ?? ""), weekly.getTime() + 120_000);
});

test("only the step's own provider gates it: a Claude limit leaves a Cursor step's nudge alone", async () => {
  const { story, labels } = fixture("a1", "quickpress");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker." });
  const { api, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => ({ provider: "cursor" }), noExtras);
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.equal(storyMeta(story).paused_for, undefined);
});

test("a model-qualified provider (claude/opus) is gated by its provider's limit", async () => {
  const { story, labels } = fixture("a1", "quickpress");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker." });
  const { api, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => ({ provider: "claude/opus" }), noExtras);
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(sent, []);
  assert.equal(storyMeta(story).paused_for, "claude");
});

test("a daemon that can't answer leaves the last known limit in place", async () => {
  const { story, labels } = fixture("a1");
  const usage: { providers: unknown[] | null } = { providers: claudeAt(100) };
  const { api, sent } = fakePaseo([{ id: "a1", labels }], usage);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();

  usage.providers = null;
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, []);

  usage.providers = claudeAt(20);
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("The usage limit has reset.") }]);
  assert.equal(storyMeta(story).paused_for, undefined);
});

test("a given-up block makes the block time and the step's provider at its limit turns it back into a pause", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker.", cause_tally: "idle:2" });
  const usage: { providers: unknown[] | null } = { providers: claudeAt(10) };
  const { api, sent } = fakePaseo([{ id: "a1", labels }], usage);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(storyMeta(story).block_kind, "step");
  assert.ok(Date.parse(storyMeta(story).blocked_at ?? "") <= Date.now());

  usage.providers = claudeAt(100);
  await initiative.tick();

  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.deepEqual([meta.blocked_reason, meta.blocked_from, meta.block_kind, meta.cause_tally], [undefined, undefined, undefined, undefined]);
  assert.equal(meta.paused_for, "claude");
  assert.ok(Date.parse(meta.paused_until ?? "") > Date.now());
  assert.deepEqual(sent, []);

  usage.providers = claudeAt(5);
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("The usage limit has reset.") }]);
});

test("a limit whose reset passed while the daemon can't answer is dropped: the story is nudged and a ready one starts", async () => {
  const { root, story, labels } = fixture("a1");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: root });
  const next = join(dirname(story), "02-next.md");
  writeFileSync(next, "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const usage: { providers: unknown[] | null } = { providers: claudeAt(100) };
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }], usage);
  api.listProjects = async () => [];
  api.createStoryWorkspace = async () => ({ id: "ws-new", directory: join(root, "wt2") });
  mkdirSync(join(root, "wt2"), { recursive: true });
  const initiative = createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, parallel: 2 }), async () => FALLBACK_AGENT_CONFIG, noExtras, async () => "dm");
  initiative.rememberHost(api);
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker." });
  await initiative.tick();
  assert.deepEqual([sent, created], [[], []]);

  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    usage.providers = null;
    mock.timers.tick(2 * 3_600_000);
    await initiative.tick();
    await initiative.tick();
  } finally {
    mock.timers.reset();
  }

  assert.equal(sent.length, 1);
  assert.equal(storyMeta(story).paused_for, undefined);
  assert.equal(created.length, 1);
});

test("a story recovered from a given-up block once stays blocked when it blocks again in the same limit", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker.", cause_tally: "idle:2" });
  const usage: { providers: unknown[] | null } = { providers: claudeAt(10) };
  const { api } = fakePaseo([{ id: "a1", labels }], usage);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();
  assert.equal(storyMeta(story).block_kind, "step");

  usage.providers = claudeAt(100);
  await initiative.tick();
  assert.equal(storyMeta(story).status, "implementing");
  assert.ok(storyMeta(story).limit_recovered);

  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "step", block_cause: "idle", blocked_reason: "gave up", blocked_at: new Date().toISOString() });
  await initiative.tick();

  assert.equal(storyMeta(story).status, "blocked");
});

test("a given-up block from well before the limit started stays blocked", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: gave up.",
    blocked_from: "implementing",
    block_kind: "step",
    block_cause: "idle",
    blocked_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  });
  const { api } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).paused_until, undefined);
});

test("inside the hold window no new story starts, while a step already running is left alone", async () => {
  const { story, labels } = fixture("a1");
  const second = join(dirname(story), "02-next.md");
  writeFileSync(second, "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const { api, created } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const hour = new Date().getHours();
  const holding = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, parallel: 2, holdFrom: hour, holdUntil: (hour + 2) % 24 }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );
  holding.rememberHost(api);

  await holding.tick();

  assert.deepEqual(created, []);
  assert.equal(storyMeta(second).status, "todo");
  assert.equal(storyMeta(story).status, "implementing");
});

test("a turn that ends without the step's marker is nudged by the tick", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }));
  await initiative.tick();

  assert.deepEqual(sent.map((item) => item.id), ["a1"]);
  assert.match(sent[0].text, /^It ended its turn without writing the step's marker\./);
  assert.equal(storyMeta(story).cause_tally, "idle:1");
});

const stuckLoop = () =>
  createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, stuckTurns: 3 }), async () => FALLBACK_AGENT_CONFIG, noExtras);
const readCall = { type: "tool_call", status: "completed", detail: { type: "read", filePath: "a.ts", content: "abc" } };
const failingRun = {
  type: "tool_call",
  status: "completed",
  detail: { type: "shell", command: ".harness/bin/brief npm test", output: "brief: exit 1\nnot ok 1 - parses a turn\n# tests 5\n# fail 1" },
};

test("a parent turn that ticked a cycle resets its retries, so the tick nudges it instead of blocking", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cycles: "subagents", cause_tally: "idle:2", ticked_cycles: 1 });
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Cycles\n- [x] Cycle 1 — A: a\n- [x] Cycle 2 — B: b\n- [ ] Cycle 3 — C: c\n",
    "utf8",
  );
  const { api, sent } = fakePaseo([{ id: "a1", labels: { ...labels, "loop-cycles": "subagents" } }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }));
  await initiative.tick();

  assert.deepEqual(sent.map((item) => item.id), ["a1"]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.cause_tally, meta.ticked_cycles], ["implementing", "idle:1", "2"]);
});

test("a turn that ended on a subagent call is waiting on it, not stalled", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2" });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  const subagent = { type: "tool_call", status: "running", detail: { type: "sub_agent", description: "Cycle 3" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall, subagent]));
  await initiative.tick();

  assert.deepEqual(sent, []);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.stalled, meta.cause_tally], ["implementing", undefined, "idle:2"]);
});

test("a subagent wait over 30 minutes is nudged as a stall; a fresh one is left alone", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  writeFrontmatter(story, { waiting_subagent_since: new Date(Date.now() - 5 * 60_000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, []);

  writeFrontmatter(story, { waiting_subagent_since: new Date(Date.now() - 31 * 60_000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("It waited on a subagent for over 30 minutes.") }]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.cause_tally, meta.waiting_subagent_since], ["idle:1", undefined]);
});

test("a Cycles list that starts over with fewer ticks still resets retries on its next tick", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cycles: "subagents", cause_tally: "idle:2", ticked_cycles: 3 });
  const cycles = (ticks: string) =>
    writeFileSync(
      join(worktree, ".harness", "state.md"),
      `# S1 — Demo story\n\n## Status\nimplement-running\n\n## Cycles\n${ticks}\n`,
      "utf8",
    );
  const { api } = fakePaseo([{ id: "a1", labels: { ...labels, "loop-cycles": "subagents" } }]);
  const initiative = loop();
  const subagent = { type: "tool_call", status: "running", detail: { type: "sub_agent" } };

  cycles("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b");
  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, subagent]));
  assert.deepEqual([storyMeta(story).ticked_cycles, storyMeta(story).cause_tally], ["1", "idle:2"]);

  cycles("- [x] Cycle 1 — A: a\n- [x] Cycle 2 — B: b");
  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, subagent]));
  assert.deepEqual([storyMeta(story).ticked_cycles, storyMeta(story).cause_tally], ["2", undefined]);
});

test("an Implement turn end with no edit at stuckTurns sends one stuck nudge, with no retry and no stall", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("You look stuck: no file edits in 3 turns.") }]);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.idle_turns, "3");
  assert.equal(meta.stalled, undefined);
});

test("three brief runs failing the same test in one turn send one stuck nudge naming it", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit, failingRun, failingRun, failingRun]));
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("You look stuck: parses a turn failed 3 test runs in a row with no code change between them.") }]);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "same-test-failing:1");
  assert.equal(meta.fail_runs, "3");
  assert.equal(meta.stalled, undefined);
});

test("a same-test-failing streak at the cap ends a turn by starting the read-only advisor", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "same-test-failing:2" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit, failingRun, failingRun, failingRun]));

  const advisor = created.find((agent) => agent.labels["loop-step"] === "advisor");
  assert.ok(advisor);
  assert.equal(advisor.labels["loop-story"], "S1");
  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.ok(meta.advisor_agent);
});

test("an Implement turn that ends while its advisor looks sends nothing and leaves the story running", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { advisor_agent: "adv1", advised_at: new Date().toISOString() });
  const { api, sent, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));

  assert.deepEqual(sent, []);
  assert.deepEqual(created, []);
  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.equal(meta.stalled, undefined);
});

test("a stuck nudge that can't be sent leaves the step stalled for the tick", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const failing: LoopHost = {
    ...api,
    sendToStep: async () => {
      throw new Error("daemon gone");
    },
  };

  await stuckLoop().onTurnEnded(failing, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));

  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.stalled, "You look stuck: no file edits in 3 turns.");
});
test("a third stuck turn end blocks the story as a stuck gate, after two evidence nudges", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const turn = () => initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));
  await turn();
  await turn();
  assert.deepEqual([sent.length, storyMeta(story).cause_tally, storyMeta(story).status], [2, "idle:2", "implementing"]);
  await turn();

  assert.equal(sent.length, 2);
  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.blocked_reason, "stuck: no file edits in 5 turns");
  assert.deepEqual([meta.block_kind, meta.block_cause, meta.cause_tally], ["stuck", "idle", "idle:2"]);
  const board = { repo: "r", initiative: "demo", state: { initiative: "Demo", epic: { id: "1" }, repoUrl: "", stories: readStories(join(dirname(story), "..")) } };
  const gates = gatesOf([board as unknown as Parameters<typeof gatesOf>[0][number]]);
  assert.deepEqual(gates.map((gate) => [gate.kind, gate.text]), [["stuck", "stuck: no file edits in 5 turns"]]);
});

test("a stuck block at a turn end records which signal fired", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 3, cause_tally: "idle:2" });
  const { api } = fakePaseo([{ id: "a1", labels }]);

  await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.block_kind, meta.stuck_signal], ["blocked", "stuck", "idle"]);
});

test("a turn end with the idle signal acknowledged does not nudge on it", async () => {
  const run = async (ack: Record<string, string>) => {
    const { story, labels } = fixture("a1");
    writeFrontmatter(story, { idle_turns: 3, ...ack });
    const { api, sent } = fakePaseo([{ id: "a1", labels }]);
    await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));
    return { sent, meta: storyMeta(story) };
  };

  const unacked = await run({});
  assert.equal(unacked.sent.length, 1);
  assert.equal(unacked.meta.cause_tally, "idle:1");

  const acked = await run({ stuck_ack: "idle" });
  assert.deepEqual(acked.sent, []);
  assert.deepEqual([acked.meta.status, acked.meta.cause_tally, acked.meta.stuck_signal], ["implementing", undefined, undefined]);
});

test("an edit after the nudge clears it instead of blocking", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 3, cause_tally: "idle:1" });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit]));

  assert.deepEqual(sent, []);
  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.equal(meta.cause_tally, undefined);
  assert.equal(meta.idle_turns, undefined);
});

test("on a projected history, an Implement turn with an edit resets idle_turns even though an older turn had none", async () => {
  // Arrange: Paseo returns the whole history, oldest first; the older turn only read, this turn edits
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };
  const timeline = [{ type: "user_message", text: "first" }, readCall, { type: "user_message", text: "this turn" }, edit];

  // Act
  await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: this turn's edit clears the count, with no nudge
  assert.equal(storyMeta(story).idle_turns, undefined);
  assert.deepEqual(sent, []);
});

test("on a projected history, an older turn's edit does not hide that this Implement turn made none", async () => {
  // Arrange: the older turn edited, this turn only read
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };
  const timeline = [{ type: "user_message", text: "first" }, edit, { type: "user_message", text: "this turn" }, readCall];

  // Act
  await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: the count goes up
  assert.equal(storyMeta(story).idle_turns, "3");
});

test("on a projected history whose last reply is the usage-limit notice, the story pauses", async () => {
  // Arrange: an older turn ended with an ordinary reply; this turn ends on the notice
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [
    { type: "user_message", text: "first" },
    { type: "assistant_message", text: "Cycle 1 done." },
    { type: "user_message", text: "this turn" },
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am (America/Chicago)" },
  ];

  // Act
  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: paused, not stalled
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());
  assert.equal(storyMeta(story).stalled, undefined);
});

test("on a projected history, an older turn that ended on the usage-limit notice does not pause this turn", async () => {
  // Arrange: the older turn hit the limit; this turn ends on an ordinary reply
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [
    { type: "user_message", text: "first" },
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am (America/Chicago)" },
    { type: "user_message", text: "this turn" },
    { type: "assistant_message", text: "Cycle 1 done." },
  ];

  // Act
  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: not paused by the old notice
  assert.equal(storyMeta(story).paused_until, undefined);
});

test("a no-marker turn with no stuck evidence still stalls and counts a retry", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit]));
  await initiative.tick();

  assert.equal(sent.length, 1);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.status, "implementing");
});

test("a turn you cancel is left alone", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "canceled", reason: "user" }));
  await initiative.tick();

  assert.equal(storyMeta(story).stalled, undefined);
  assert.deepEqual([sent, created], [[], []]);
});

test("with the loop and the factory tick both running, an adopted story's dead builder is replaced once by the tick only", async () => {
  const { root, story, worktree } = fixture("gone");
  const factoryHome = join(root, ".harness", "factory");
  const slice = join(factoryHome, "missions", "m1", "slices", "s1");
  mkdirSync(slice, { recursive: true });
  writeFileSync(join(factoryHome, "project.md"), "Ship.\n");
  writeFileSync(join(factoryHome, "missions", "m1", "mission.md"), "Land one slice.\n");
  writeFileSync(join(slice, "spec.md"), "Build it.\n");
  writeFileSync(
    join(slice, "state.md"),
    `---\nphase: build\nrun: on\nseat: builder\nagent: gone\nattempt: 1\nworktree: ${worktree}\nstory: ${resolve(story)}\n---\n`,
    "utf8",
  );

  const factoryCreated: { cwd: string; prompt: string }[] = [];
  const known: Record<string, { status: string }> = {};
  const { api, created } = fakePaseo([]);
  const tickPaseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (known[id]) return { agent: known[id] };
          const session = await api.refreshSession(id);
          return session ? { agent: session } : null;
        },
      }),
      create: async (request: { cwd: string; prompt: string }) => {
        factoryCreated.push({ cwd: request.cwd, prompt: request.prompt });
        const id = `builder-${factoryCreated.length}`;
        known[id] = { status: "running" };
        return { id };
      },
    },
  };
  const initiative = loop();
  initiative.rememberHost(api);
  const { runFactoryTick } = await import("./factory-tick");

  await Promise.all([initiative.tick(), runFactoryTick(root, tickPaseo)]);
  await initiative.tick();
  assert.equal(factoryCreated.length, 1);
  await runFactoryTick(root, tickPaseo);

  assert.equal(created.length, 0, "the loop must not replace a story the factory owns");
  assert.equal(factoryCreated.length, 1);
  assert.equal(factoryCreated[0].cwd, worktree);
  assert.match(factoryCreated[0].prompt, /Build it\./);
});

test("a closed session is replaced by a fresh one on the same step that resumes from state.md", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "closed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"], agent.labels["loop-attempt"]]),
    [["implement", "1", "1"]],
  );
  assert.ok(created[0].prompt?.endsWith(`\n\n${RESTART_LINE}`), created[0].prompt);
  assert.deepEqual(sent, []);
  assert.equal(storyMeta(story).agent, "n1");
  assert.equal(storyMeta(story).cause_tally, "session-died:1");
});

test("a session Paseo no longer knows is replaced too", async () => {
  const { story } = fixture("gone");
  const { api, created } = fakePaseo([]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.equal(storyMeta(story).agent, "n1");
});

// Bad reads of a live session: from the second read on (the tick's reconcile reads first), refreshSession
// answers the scripted `bad` answers in turn, then the real record. `calls()` counts every refreshSession
// and listStepAgents call, so a test can prove the bad read reached supervise and its confirmation: if the
// reads moved, supervise would stop at the real `running` read and the counts would come out smaller.
function badReads(api: LoopHost, bad: Array<Awaited<ReturnType<LoopHost["refreshSession"]>>>, listFails = false) {
  const real = api.refreshSession;
  const realList = api.listStepAgents;
  const counts = { reads: 0, lists: 0 };
  api.refreshSession = async (id) => {
    const n = counts.reads++;
    return n >= 1 && n <= bad.length ? bad[n - 1] : real(id);
  };
  api.listStepAgents = async () => {
    counts.lists++;
    if (listFails) throw new Error("list failed");
    return realList();
  };
  return { calls: () => ({ ...counts }) };
}

test("a running session read as gone once spends no retry and starts no agent", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const bad = badReads(api, [null]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(bad.calls(), { reads: 3, lists: 0 });
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).agent, "a1");
  assert.equal(storyMeta(story).cause_tally, undefined);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a running session read once as a stale closed record spends no retry and starts no agent", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const bad = badReads(api, [{ id: "a1", labels, status: "closed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(bad.calls(), { reads: 3, lists: 0 });
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).agent, "a1");
  assert.equal(storyMeta(story).cause_tally, undefined);
});

test("a story at its last retry is not blocked by one read of its live session as gone", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const bad = badReads(api, [null]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(bad.calls(), { reads: 3, lists: 0 });
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "implementing");
  assert.equal(storyMeta(story).cause_tally, "idle:2");
});

test("two empty reads of a session the host lists as running spend no retry and start no agent", async () => {
  // Why: the list is the second witness; without it two bad reads in a row would count as a death.
  for (const status of ["running", "idle"]) {
    const { story, labels } = fixture("a1");
    const { api, created, sent } = fakePaseo([{ id: "a1", labels, status }]);
    const bad = badReads(api, [null, null]);
    const initiative = loop();
    initiative.rememberHost(api);

    await initiative.tick();

    assert.deepEqual(bad.calls(), { reads: 3, lists: 1 }, status);
    assert.deepEqual([sent, created], [[], []], status);
    assert.equal(storyMeta(story).agent, "a1", status);
    assert.equal(storyMeta(story).cause_tally, undefined, status);
  }
});

test("a confirming read the host can't answer, or an agent list that fails, leaves the step alone", async () => {
  // Why: undefined and a throw say nothing about the session, so they must mean "ask again next tick".
  type Calls = { reads: number; lists: number };
  const cases: Array<[string, (api: LoopHost) => { calls: () => Calls }, Calls]> = [
    ["undefined second read", (api) => badReads(api, [null, undefined]), { reads: 3, lists: 0 }],
    ["failing list", (api) => badReads(api, [null, null], true), { reads: 3, lists: 1 }],
  ];
  for (const [name, arrange, expected] of cases) {
    const { story } = fixture("a1");
    const { api, created, sent } = fakePaseo([]);
    const bad = arrange(api);
    const initiative = loop();
    initiative.rememberHost(api);

    await initiative.tick();

    assert.deepEqual(bad.calls(), expected, name);
    assert.deepEqual([sent, created], [[], []], name);
    assert.equal(storyMeta(story).agent, "a1", name);
    assert.equal(storyMeta(story).cause_tally, undefined, name);
  }
});

// A story that spent its retries and then moves on: the new step, round or cycle starts with none of them.
test("a story at retries 2 starts Review, a second Implement round and the next cycle with retries cleared", async () => {
  const subagentsOff = () =>
    createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }), async () => FALLBACK_AGENT_CONFIG, noExtras);
  const done = async (
    frontmatter: Record<string, string | number | null>,
    state: string,
    labels: Record<string, string>,
    initiative: ReturnType<typeof loop>,
  ) => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { cause_tally: "idle:2", ...frontmatter });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
    writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${state}\n`, "utf8");
    const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, ...labels } }]);
    await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);
    return { created, meta: storyMeta(fx.story) };
  };

  // Arrange + act: each move starts a new agent from a story that already spent 2 retries.
  const review = await done({}, "implement-done", {}, loop());
  const round2 = await done(
    { status: "reviewing", step: "review" },
    "review-done\n\n## Review findings\n- [x] blocking: a.ts:1 — off by one — use <=\n- [ ] non-blocking: b.ts:2 — unclear name — rename",
    { "loop-step": "review" },
    loop(),
  );
  const cycle2 = await done(
    { cycle: 1 },
    "implement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once",
    { "loop-cycle": "1" },
    subagentsOff(),
  );

  // Assert: the right step started, and its story carries no retries.
  assert.deepEqual(review.created.map((agent) => agent.labels["loop-step"]), ["review"]);
  assert.deepEqual(round2.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["implement", "2"]]);
  assert.deepEqual(cycle2.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-cycle"]]), [["implement", "2"]]);
  assert.deepEqual([review.meta.cause_tally, round2.meta.cause_tally, cycle2.meta.cause_tally], [undefined, undefined, undefined]);
});

test("a compact hand-over between two ticks never reads as gone: no new agent, no retry", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent, live } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();

  // The compactor archives a1 and f1 takes over with the same loop labels, between two ticks.
  live.splice(0, live.length, { id: "f1", labels: { ...labels, "context-from": "a1" }, status: "running" });
  await initiative.handOver(labels, "a1", "f1");
  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.agent, meta.status, meta.cause_tally, meta.blocked_reason], ["f1", "implementing", undefined, undefined]);
});

// Both reads dead and the agent not listed live: a real death restarts once, then blocks at maxRetries.
const deaths: Array<[string, (labels: Record<string, string>) => Agent[]]> = [
  ["archived", (labels) => [{ id: "a1", labels, status: "idle", archivedAt: "2026-11-01T00:00:00Z" }]],
  ["closed", (labels) => [{ id: "a1", labels, status: "closed" }]],
  ["errored with no message", (labels) => [{ id: "a1", labels, status: "error" }]],
  ["missing", () => []],
];
for (const [death, agents] of deaths) {
  test(`a ${death} session restarts with attempt 1, then blocks at maxRetries with the same reason`, async () => {
    const restart = fixture("a1");
    const first = fakePaseo(agents(restart.labels));
    const initiative = loop();
    initiative.rememberHost(first.api);

    await initiative.tick();

    assert.deepEqual(first.created.map((agent) => agent.labels["loop-attempt"]), ["1"]);
    assert.equal(storyMeta(restart.story).cause_tally, "session-died:1");

    const spent = fixture("a1");
    writeFrontmatter(spent.story, { cause_tally: "session-died:2" });
    const second = fakePaseo(agents(spent.labels));
    const blocking = loop();
    blocking.rememberHost(second.api);

    await blocking.tick();

    assert.deepEqual([second.sent, second.created], [[], []]);
    assert.equal(storyMeta(spent.story).status, "blocked");
    assert.equal(storyMeta(spent.story).blocked_reason, "Implement: Its session is gone.");
    assert.equal(storyMeta(spent.story).block_cause, "session-died");
  });
}

test("past maxRetries the story blocks with the reason instead of retrying", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "session-died:2" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "error", lastError: "provider crashed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Implement: Its session failed: provider crashed.");
  assert.equal(storyMeta(story).blocked_from, "implementing");
});

test("a step blocked by the retry limit that then writes implement-done is resumed, committed and moved to Review", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", stalled: "Its last turn failed: rate limited" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Implement: Its last turn failed: rate limited");
  assert.equal(storyMeta(story).block_kind, "step");

  // The session was still working: its answer lands after the loop gave up.
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  assert.equal(git("log", "--format=%s"), "Demo story");
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["review"]);
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.blocked_reason, meta.blocked_from, meta.cause_tally, meta.stalled, meta.block_kind],
    ["reviewing", undefined, undefined, undefined, undefined, undefined],
  );
  const text = readFileSync(story, "utf8");
  assert.match(text, /### Blocked \(resolved: Implement finished\)\n- Implement: Its last turn failed/);
  assert.doesNotMatch(text, /### Blocked\n/);
});

test("review-done resolves an open Review block in the story's Outcome", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "review" });
  writeFileSync(fx.story, `${readFileSync(fx.story, "utf8")}\n## Outcome\n\n### Blocked\n- Review: Its session is gone. Gave up after 2 retries.\n`, "utf8");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);

  await loop().onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  const text = readFileSync(fx.story, "utf8");
  assert.match(text, /### Blocked \(resolved: Review finished\)\n- Review: Its session is gone/);
  assert.doesNotMatch(text, /### Blocked\n/);
});

test("a given-up block stays blocked when state.md holds no answer from the step", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", stalled: "Its last turn failed: rate limited" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  const reason = storyMeta(story).blocked_reason;
  for (const status of ["", "something-else"]) {
    writeFileSync(join(worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${status}\n`, "utf8");
    await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);
    await initiative.tick();

    assert.deepEqual([sent, created], [[], []]);
    assert.deepEqual([storyMeta(story).status, storyMeta(story).blocked_reason], ["blocked", reason], `marker "${status}"`);
  }
});

test("a permission block with implement-done in state.md stays blocked through a turn end and a tick", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", stalled: "Its last turn failed: rate limited" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  // First a retry-limit block, then reset by hand with its kind left behind.
  await initiative.tick();
  assert.equal(storyMeta(story).block_kind, "step");
  writeFrontmatter(story, { status: "implementing", blocked_reason: null, blocked_from: null, cause_tally: null, stalled: null });

  const request = { name: "Bash", title: "Run npm install" };
  await initiative.onPermissionRequested(api, { agentId: "a1", request } as never);
  const reason = "Waiting on permission: Run npm install. Answer it in the session.";
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, reason);
  assert.equal(storyMeta(story).block_kind, undefined, "a permission block clears the retry-limit kind");

  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);
  await initiative.tick();

  assert.equal(git("rev-list", "--all"), "", "nothing was committed");
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, reason);
});

test("a running session, or a Paseo that doesn't answer, is left alone", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "Its last turn failed: boom" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();

  const silent = fakePaseo([]);
  silent.api.refreshSession = async () => {
    throw new Error("daemon unreachable");
  };
  initiative.rememberHost(silent.api);
  await initiative.tick();

  assert.deepEqual([sent, created, silent.sent, silent.created], [[], [], [], []]);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a permission request blocks the story and keeps its slot; answering it puts the story back", async () => {
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }, { id: "other", labels: { ...labels, "loop-step": "review" } }]);
  const initiative = loop();
  const request = { name: "Bash", title: "Run npm install" };

  await initiative.onPermissionRequested(api, { agentId: "other", request } as never);
  assert.equal(storyMeta(story).status, "implementing", "only the story's current session counts");

  // A ready second story: with one slot, it must wait while S1's session is still open.
  writeFileSync(join(dirname(story), "02-next.md"), "---\nid: S2\ntitle: Next\nstatus: todo\n---\n", "utf8");
  await initiative.onPermissionRequested(api, { agentId: "a1", request } as never);
  await initiative.tick();
  assert.equal(storyMeta(join(dirname(story), "02-next.md")).status, "todo", "S2 was picked up while S1 held the slot");
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Waiting on permission: Run npm install. Answer it in the session.");
  assert.equal(storyMeta(story).waiting_on, "permission");

  await initiative.onPermissionResolved(api, { agentId: "a1" } as never);
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.blocked_reason, meta.blocked_from, meta.waiting_on],
    ["implementing", undefined, undefined, undefined],
  );
});

test("a dead subagent-cycles parent comes back as a parent with only the open cycles", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cycles: "subagents" });
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n",
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...labels, "loop-cycles": "subagents" }, status: "closed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-cycles"], agent.labels["loop-attempt"], agent.labels["loop-cycle"]]),
    [["subagents", "1", undefined]],
  );
  assert.match(created[0].prompt ?? "", /Cycle 2 — Warns/);
  assert.doesNotMatch(created[0].prompt ?? "", /Cycle 1 — Reads/);
  assert.equal(storyMeta(story).cycles, "subagents");
});

test("review-done with only a non-blocking finding open starts a fix round; at the round limit a blocking one blocks", async () => {
  const { story, worktree, labels } = fixture("a1");
  const reviewLabels = { ...labels, "loop-step": "review" };
  writeFrontmatter(story, { status: "reviewing", step: "review", round: 1 });
  const findings = (body: string) =>
    writeFileSync(join(worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n${body}\n`, "utf8");
  findings("- [x] blocking: a.ts:1 — off by one — use <=\n- [ ] non-blocking: b.ts:2 — unclear name — rename");
  const { api, created } = fakePaseo([{ id: "a1", labels: reviewLabels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["implement", "2"]]);
  assert.match(created[0].prompt ?? "", /fix the review findings/);

  writeFrontmatter(story, { status: "reviewing", step: "review", round: DEFAULT_LOOP_CONFIG.reviewRounds, agent: "a2" });
  findings("- [ ] blocking: a.ts:1 — still off by one — use <=");
  const { api: later } = fakePaseo([{ id: "a2", labels: { ...reviewLabels, "loop-round": "3" } }]);
  await initiative.onTurnEnded(later, { agentId: "a2", outcome: { kind: "completed" } } as never);

  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(
    storyMeta(story).blocked_reason,
    `Review still has 1 blocking finding after ${DEFAULT_LOOP_CONFIG.reviewRounds} rounds; see ## Review findings in the worktree.`,
  );
});

test("a story granted one extra round gets a fix round at the base limit and blocks only after the extended one", async () => {
  // Arrange: round 3 (the base limit) ends with a blocking finding, but the story carries extra_rounds: 1.
  const { story, worktree, labels } = fixture("a1");
  const base = DEFAULT_LOOP_CONFIG.reviewRounds;
  const reviewLabels = { ...labels, "loop-step": "review", "loop-round": String(base) };
  writeFrontmatter(story, { status: "reviewing", step: "review", round: base, extra_rounds: 1 });
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n- [ ] blocking: a.ts:1 — still off by one — use <=\n",
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: reviewLabels }]);
  const initiative = loop();

  // Act
  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  // Assert: a fix round starts instead of the block.
  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["implement", String(base + 1)]]);
  assert.notEqual(storyMeta(story).status, "blocked");

  // Act: the extended round ends with the finding still open (the new step cleared the marker).
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n- [ ] blocking: a.ts:1 — still off by one — use <=\n",
    "utf8",
  );
  writeFrontmatter(story, { status: "reviewing", step: "review", round: base + 1, agent: "a2" });
  const { api: later } = fakePaseo([{ id: "a2", labels: { ...reviewLabels, "loop-round": String(base + 1) } }]);
  await initiative.onTurnEnded(later, { agentId: "a2", outcome: { kind: "completed" } } as never);

  // Assert: now the extended limit is reached and the story blocks.
  assert.equal(storyMeta(story).status, "blocked");
  assert.match(storyMeta(story).blocked_reason ?? "", new RegExp(`after ${base + 1} rounds`));
});

test("an open PR's failing head gets one Fix CI agent; a new failing head gets the next; past maxFixes it blocks", async (t) => {
  t.after(() => ghPr(null));
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("OPEN", [failedCheck], undefined, "abc");
  await initiative.tick();
  await initiative.tick();
  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["fix", "1"]]);
  assert.match(created[0].prompt ?? "", /CI \/ test/);
  assert.deepEqual([storyMeta(story).ci, storyMeta(story).fixed_sha, storyMeta(story).fix_attempts], ["failing", "abc", "1"]);

  writeFrontmatter(story, { fix_attempts: DEFAULT_LOOP_CONFIG.maxFixes - 1, status: "pr-open" });
  ghPr("OPEN", [failedCheck], undefined, "def");
  await initiative.tick();
  assert.equal(created.length, 2);
  writeFrontmatter(story, { status: "pr-open" });

  ghPr("OPEN", [failedCheck], undefined, "ghi");
  await initiative.tick();
  assert.equal(created.length, 2);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, `CI still failing after ${DEFAULT_LOOP_CONFIG.maxFixes} fix attempts: CI / test`);
});

test("a repo pipeline maxFixes of 0 overrides the host's 3: a failing PR starts no Fix CI agent and waits for the merge", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: 0 }));
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);
  assert.equal(DEFAULT_LOOP_CONFIG.maxFixes, 3);

  ghPr("OPEN", [failedCheck], undefined, "abc");
  await initiative.tick();
  await initiative.tick();
  ghPr("OPEN", [failedCheck], undefined, "def");
  await initiative.tick();
  assert.equal(created.length, 0);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.ci, meta.fixed_sha, meta.ci_fix, meta.fix_attempts], ["pr-open", "failing", "def", "skipped", undefined]);

  ghPr("MERGED");
  await initiative.tick();
  assert.equal(storyMeta(story).status, "merged");
});

test("a repo pipeline without maxFixes keeps the host limit: a failing PR gets a Fix CI agent", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 2 }));
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("OPEN", [failedCheck], undefined, "abc");
  await initiative.tick();
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["fix"]);
  assert.equal(storyMeta(story).ci_fix, undefined);
});

test("a step whose worktree is gone and whose PR merged is recorded merged and its workspace archived", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  ghPr("MERGED");
  const { api, created, sent, archived } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);
  const before = Date.now();

  await initiative.tick();

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.pr, meta.agent], ["merged", "45", undefined]);
  const stamped = Date.parse(String(meta.merged_at));
  assert.ok(stamped >= before && stamped <= Date.now(), `merged_at ${meta.merged_at} is not within the run`);
  assert.deepEqual(archived, ["ws1"]);
  assert.deepEqual([created.filter((agent) => agent.labels["loop-step"] !== "acceptance"), sent], [[], []]); // the merge finished the phase, so only its acceptance check starts
});

test("a worktree folder left behind without its .git counts as gone, for a step and for an open PR", async (t) => {
  t.after(() => ghPr(null));
  ghPr("MERGED", [], "2026-12-07T05:36:10Z");
  for (const status of ["implementing", "pr-open"]) {
    // Arrange: the archived workspace left the folder but took the checkout with it.
    const { story, worktree, labels } = fixture("a1");
    rmSync(join(worktree, ".git"), { recursive: true, force: true });
    if (status === "pr-open") writeFrontmatter(story, { status, step: "pr", agent: null, pr: 45 });
    const { api, created } = fakePaseo([{ id: "a1", labels }]);
    const initiative = loop();
    initiative.rememberHost(api);

    // Act
    await initiative.tick();

    // Assert: the PR was read from the initiative root and the merge recorded; no step was started in the dead folder.
    const meta = storyMeta(story);
    assert.deepEqual([meta.status, meta.merged_at], ["merged", "2026-12-07T05:36:10Z"], status);
    assert.deepEqual(created.filter((agent) => agent.labels["loop-step"] !== "acceptance"), [], status);
  }
});

test("a merged PR stamps the merge time GitHub reports, not the time the loop noticed", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  ghPr("MERGED", [], "2026-09-01T12:00:00Z");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(storyMeta(story).merged_at, "2026-09-01T12:00:00Z");
});

test("a step whose worktree is gone with an open PR is handed to the PR watcher", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "session-died:1" });
  rmSync(worktree, { recursive: true });
  ghPr("OPEN");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.step, meta.pr, meta.ci, meta.cause_tally], ["pr-open", "pr", "45", "none", undefined]);
  assert.deepEqual(created, []);
});

test("a step whose worktree is gone with a closed PR blocks", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  ghPr("CLOSED");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Its worktree is gone and PR #45 was closed without merging.");
  assert.equal(storyMeta(story).block_kind, "pr");
});

test("a step whose worktree is gone with no PR counts session-died each tick, then blocks past maxRetries", async () => {
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  for (let tick = 0; tick < DEFAULT_LOOP_CONFIG.maxRetries; tick++) await initiative.tick();
  assert.equal(storyMeta(story).status, "implementing");
  assert.equal(storyMeta(story).cause_tally, `session-died:${DEFAULT_LOOP_CONFIG.maxRetries}`);

  await initiative.tick();
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Its worktree is gone and feature/s1 has no PR.");
  assert.deepEqual([storyMeta(story).block_kind, storyMeta(story).block_cause], ["pr", "session-died"]);
  assert.deepEqual(created, []);
});

test("each block site writes its kind: step for a blocked or failed step, ci for the fix limit, pr for a closed PR", async (t) => {
  t.after(() => ghPr(null));
  const marker = async (status: string, step: string, round: number) => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { step, round, status: step === "review" ? "reviewing" : "implementing" });
    writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${status}\n`, "utf8");
    const labels = { ...fx.labels, "loop-step": step, "loop-round": String(round) };
    const { api } = fakePaseo([{ id: "a1", labels }]);
    await loop().onTurnEnded(api, ended("a1", { kind: "completed" }));
    return storyMeta(fx.story);
  };
  const blocked = await marker("implement-blocked\nNeeds a key.", "implement", 1);
  assert.deepEqual([blocked.status, blocked.block_kind], ["blocked", "step"]);
  const failed = await marker("review-failed", "review", DEFAULT_LOOP_CONFIG.reviewRounds);
  assert.deepEqual([failed.status, failed.block_kind], ["blocked", "step"]);

  const watched = async (reply: Record<string, unknown>) => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { status: "pr-open", step: "pr", pr: 45, ci: "failing", fix_attempts: DEFAULT_LOOP_CONFIG.maxFixes });
    writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", headRefOid: "abc", ...reply }), "utf8");
    const { api } = fakePaseo([]);
    const initiative = loop();
    initiative.rememberHost(api);
    await initiative.tick();
    return storyMeta(fx.story);
  };
  const failing = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "", completedAt: "1" };
  const ci = await watched({ state: "OPEN", statusCheckRollup: [failing] });
  assert.deepEqual([ci.status, ci.block_kind], ["blocked", "ci"]);
  const closed = await watched({ state: "CLOSED" });
  assert.deepEqual([closed.status, closed.block_kind], ["blocked", "pr"]);
});

// A repo with a todo story and the loop on; Start creates its workspace through a fake Paseo that
// records the branch it was asked for.
async function startNewStory(
  options: {
    branch?: string;
    existing?: string[];
    frontmatter?: string;
    pipeline?: Parameters<typeof createInitiativeLoop>[2];
    usage?: unknown[];
    agentConfig?: Parameters<typeof createInitiativeLoop>[1];
    // Agent profiles `paseo.config.get` returns, so a phase profile id can resolve to a provider.
    profiles?: { id: string; name: string; provider: string; model?: string | null }[];
    // Written to `.orchestrator/pipeline.json` and copied into the new worktree, as a committed file would be.
    repoPipeline?: unknown;
  packageName?: string;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-start-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "init");
  if (options.packageName) writeFileSync(join(root, "package.json"), JSON.stringify({ name: options.packageName }));
  for (const name of options.existing ?? []) git("branch", name);
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  const saved = options.branch ? `branch: ${options.branch}\n` : "";
  const extra = options.frontmatter ?? "";
  writeFileSync(story, `---\nid: S1\ntitle: Add search\nstatus: todo\n${saved}${extra}---\n\n## Goal\n\nShip it.\n`, "utf8");
  if (options.repoPipeline !== undefined) {
    mkdirSync(join(root, ".orchestrator"), { recursive: true });
    writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify(options.repoPipeline), "utf8");
  }
  const fake = fakePaseo([], options.usage ? { providers: options.usage } : undefined);
  const requested: string[] = [];
  const api = fake.api;
  api.listProjects = async () => [];
  api.createStoryWorkspace = async (input) => {
    requested.push(input.branchName);
    const directory = join(root, "wt");
    mkdirSync(directory, { recursive: true });
    // A real worktree checks out the repo's pipeline file; the fake has to copy it.
    const pipelineFile = join(root, ".orchestrator", "pipeline.json");
    if (existsSync(pipelineFile)) {
      mkdirSync(join(directory, ".orchestrator"), { recursive: true });
      writeFileSync(join(directory, ".orchestrator", "pipeline.json"), readFileSync(pipelineFile));
    }
    const pkg = join(root, "package.json");
    if (existsSync(pkg)) writeFileSync(join(directory, "package.json"), readFileSync(pkg));
    return { id: "ws-new", directory };
  };
  if (options.profiles) {
    api.readRunnerProfiles = async () =>
      ({ daemon: { agentProfiles: options.profiles } }) as unknown as Awaited<ReturnType<LoopHost["readRunnerProfiles"]>>;
  }
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    options.agentConfig ?? (async () => FALLBACK_AGENT_CONFIG),
    options.pipeline ?? noExtras,
    async () => "dm",
  );
  const result = await initiative.start(fake.api, { repo: root, initiative: "demo" });
  assert.equal(result.error, null);
  return { requested, meta: storyMeta(story), created: fake.created, reason: result.reason, story };
}

test("start registers the repo once in the registry file it was given, and touches no other registry", async () => {
  // Arrange: an initiative with the loop on and nothing to do, and a registry file of the test's own.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-registry-")));
  const init = join(root, ".harness", "initiatives", "demo");
  mkdirSync(join(init, "phases"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  const own = join(mkdtempSync(join(tmpdir(), "loop-registry-home-")), "nested", "initiative-loops.json");
  const elsewhere = initiativeLoopsFile(home);
  const before = existsSync(elsewhere) ? readFileSync(elsewhere, "utf8") : null;
  const fake = fakePaseo([]);
  const initiative = createLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    own,
  );

  // Act: start it twice (the second start must not add the repo again).
  await initiative.start(fake.api, { repo: root, initiative: "demo" });
  await initiative.start(fake.api, { repo: root, initiative: "demo" });

  // Assert: the repo landed once in the given file, and no other registry was touched.
  assert.deepEqual(JSON.parse(readFileSync(own, "utf8")), [root]);
  assert.equal(existsSync(elsewhere) ? readFileSync(elsewhere, "utf8") : null, before);
});

test("the tick sweeps only the repos in the registry file it was given, never another registry's", async () => {
  // Arrange: a stalled story in a repo that the shared registry lists (as the real home one lists real repos),
  // and two loops: one whose own registry is empty, and one whose own registry names the repo.
  const { root, story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker." });
  const dir = mkdtempSync(join(tmpdir(), "loop-registry-read-"));
  const empty = join(dir, "empty.json");
  writeFileSync(empty, "[]", "utf8");
  const naming = join(dir, "naming.json");
  writeFileSync(naming, JSON.stringify([root]), "utf8");
  const loopOver = (file: string) =>
    createLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, noExtras, undefined, undefined, undefined, undefined, undefined, undefined, file);

  // Act: tick the loop over the empty registry.
  const quiet = fakePaseo([{ id: "a1", labels }]);
  const blind = loopOver(empty);
  blind.rememberHost(quiet.api);
  await blind.tick();

  // Assert: it never saw the repo, so nothing was sent and the story is as it was.
  assert.deepEqual(quiet.sent, []);
  assert.equal(storyMeta(story).agent, "a1");

  // Control: the loop over a registry naming the repo does nudge the stalled step.
  const loud = fakePaseo([{ id: "a1", labels }]);
  const seeing = loopOver(naming);
  seeing.rememberHost(loud.api);
  await seeing.tick();
  assert.equal(loud.sent.length, 1);
});

test("a new story's branch is <initials>/<title slug>", async () => {
  const { requested, meta } = await startNewStory();
  assert.deepEqual(requested, ["dm/add-search"]);
  assert.equal(meta.branch, "dm/add-search");
});

test("a new story's branch gets -2 when that branch already exists", async () => {
  const { requested } = await startNewStory({ existing: ["dm/add-search"] });
  assert.deepEqual(requested, ["dm/add-search-2"]);
});

test("a track: diagnose story starts on Diagnose with its Jira key and link and the Plan phase's extras", async () => {
  const url = "https://x.atlassian.net/browse/BUG-7";
  const source = tddSource();
  const phases = DEFAULT_PHASES.map((phase) =>
    phase.id === "plan" ? { ...phase, extras: [{ name: "tdd", source: source.id }] } : phase,
  );
  const { created, meta } = await startNewStory({
    frontmatter: `track: diagnose\njira: BUG-7\njira_url: ${url}\n`,
    pipeline: async () => ({ phases, sources: [source] }),
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "diagnose");
  assert.match(created[0].title, /Diagnose/);
  assert.equal(meta.status, "planning");
  assert.equal(meta.step, "diagnose");
  assert.ok(created[0].prompt?.includes("BUG-7"), created[0].prompt);
  assert.ok(created[0].prompt?.includes(url), created[0].prompt);
  assert.ok(created[0].prompt?.includes("Also use these skills: tdd"), created[0].prompt);
});

test("a story without a track starts on Plan", async () => {
  const { created } = await startNewStory();
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "plan");
});

test("no story starts while its first step's provider is at its plan limit", async () => {
  const { created, meta, reason } = await startNewStory({ usage: claudeAt(100), packageName: "@denmercs/orchestrator" });
  assert.deepEqual(created, []);
  assert.equal(meta.status, "todo");
  assert.match(reason, /^paused for the Claude limit until \d{1,2}:\d{2}/);
});

const grokProfile = { id: "grok", name: "Grok", provider: "cursor", model: "grok-4.7" };
const cursorOpusProfile = { id: "c_opus", name: "Opus", provider: "cursor", model: "claude-opus-5-5" };
const claudeProfile = { id: "opus", name: "Opus", provider: "claude", model: "claude-opus-4" };
const agyProfile = { id: "agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon" };

test("a product repo still starts Plan on Cursor Opus while Claude is at its plan limit when no phase profile is set", async () => {
  const { created, meta } = await startNewStory({
    usage: claudeAt(100),
    profiles: [cursorOpusProfile],
    packageName: "quickpress",
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].config?.provider, "cursor/claude-opus-5-5");
  assert.equal(meta.status, "planning");
});
const withPlanProfile = (profile: string) =>
  DEFAULT_PHASES.map((phase) => (phase.id === "plan" ? { ...phase, profile } : phase));

test("a product repo Plan step respects an explicit host pipeline profile (Antigravity or Grok) over Cursor Opus default", async () => {
  const agyRun = await startNewStory({
    usage: [...claudeAt(100), ...cursorAt(100)],
    agentConfig: async () => ({ provider: "claude" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile, agyProfile],
    pipeline: async () => ({ phases: withPlanProfile("agy"), sources: [] }),
    packageName: "quickpress",
  });
  assert.deepEqual(
    agyRun.created.map((agent) => [agent.labels["loop-step"], agent.config]),
    [["plan", { provider: "antigravity/gemini-4-neon" }]],
  );
  assert.equal(agyRun.meta.status, "planning");
  assert.equal(agyRun.meta.paused_for, undefined);

  const grokRun = await startNewStory({
    usage: claudeAt(100),
    agentConfig: async () => ({ provider: "claude" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile],
    pipeline: async () => ({ phases: withPlanProfile("grok"), sources: [] }),
    packageName: "quickpress",
  });
  assert.deepEqual(
    grokRun.created.map((agent) => [agent.labels["loop-step"], agent.config]),
    [["plan", { provider: "cursor/grok-4.7" }]],
  );
  assert.equal(grokRun.meta.status, "planning");
  assert.equal(grokRun.meta.paused_for, undefined);
  assert.doesNotMatch(grokRun.reason, /Claude/);
});

test("a product repo respects an explicit repo pipeline profile (.orchestrator/pipeline.json) for Plan", async () => {
  const { created, meta } = await startNewStory({
    usage: [...claudeAt(100), ...cursorAt(100)],
    agentConfig: async () => ({ provider: "claude" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile, agyProfile],
    repoPipeline: { phases: { plan: { profile: "Antigravity Neon" } } },
    packageName: "quickpress",
  });
  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-step"], agent.config]),
    [["plan", { provider: "antigravity/gemini-4-neon" }]],
  );
  assert.equal(meta.status, "planning");
  assert.equal(meta.paused_for, undefined);
});

test("a product repo Plan with an explicit Claude pipeline profile is gated on Claude's plan limit", async () => {
  const { created, meta, reason } = await startNewStory({
    usage: claudeAt(100),
    agentConfig: async () => ({ provider: "cursor/grok-4.7" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile],
    pipeline: async () => ({ phases: withPlanProfile("opus"), sources: [] }),
    packageName: "quickpress",
  });
  assert.deepEqual(created, []);
  assert.equal(meta.status, "todo");
  assert.match(reason, /^paused for the Claude limit until \d{1,2}:\d{2}/);
});

test("a product repo Plan with an explicit repo pipeline Claude profile wins over host Grok and gates on Claude", async () => {
  const paused = await startNewStory({
    usage: claudeAt(100),
    agentConfig: async () => ({ provider: "cursor/grok-4.7" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile],
    pipeline: async () => ({ phases: withPlanProfile("grok"), sources: [] }),
    repoPipeline: { phases: { plan: { profile: "opus" } } },
    packageName: "quickpress",
  });
  assert.deepEqual(paused.created, []);
  assert.equal(paused.meta.status, "todo");
  assert.match(paused.reason, /^paused for the Claude limit until \d{1,2}:\d{2}/);

  const started = await startNewStory({
    usage: cursorAt(100),
    agentConfig: async () => ({ provider: "cursor/grok-4.7" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile],
    pipeline: async () => ({ phases: withPlanProfile("grok"), sources: [] }),
    repoPipeline: { phases: { plan: { profile: "opus" } } },
    packageName: "quickpress",
  });
  assert.deepEqual(started.created.map((agent) => agent.config?.provider), ["claude/claude-opus-4"]);
  assert.equal(started.meta.status, "planning");
});

test("Orchestrator respects an explicit phase profile and falls back to Claude Opus when unset", async () => {
  const explicit = await startNewStory({
    usage: [...claudeAt(100), ...cursorAt(100)],
    agentConfig: async () => ({ provider: "claude" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile, agyProfile],
    pipeline: async () => ({ phases: withPlanProfile("agy"), sources: [] }),
    packageName: "@denmercs/orchestrator",
  });
  assert.deepEqual(explicit.created.map((agent) => agent.config?.provider), ["antigravity/gemini-4-neon"]);

  const fallback = await startNewStory({
    usage: cursorAt(100),
    agentConfig: async () => ({ provider: "claude" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile, agyProfile],
    packageName: "@denmercs/orchestrator",
  });
  assert.deepEqual(fallback.created.map((agent) => agent.config?.provider), ["claude/claude-opus-4"]);
});

test("a Plan step on Cursor Opus fallback is paused when Cursor's window is full", async () => {
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const { created, meta, reason } = await startNewStory({
    usage: [{ providerId: "cursor", status: "available", planLabel: "Pro", windows: [{ id: "five_hour", label: "5h", usedPct: 100, resetsAt }] }],
    agentConfig: async () => ({ provider: "claude" }),
    profiles: [claudeProfile, grokProfile, cursorOpusProfile],
    packageName: "quickpress",
  });
  assert.deepEqual(created, []);
  assert.equal(meta.status, "todo");
  assert.match(reason, /^paused for the Cursor limit until \d{1,2}:\d{2}/);
});

test("a diagnose story is gated on Diagnose's provider, not Plan's", async () => {
  const { created } = await startNewStory({
    usage: claudeAt(100),
    frontmatter: "track: diagnose\n",
    agentConfig: async (_api, step) => ({ provider: step === "diagnose" ? "cursor" : "claude" }),
  });
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["diagnose"]);
});

test("a saved branch: still wins over the generated name", async () => {
  const { requested } = await startNewStory({ branch: "feature/kept" });
  assert.deepEqual(requested, ["feature/kept"]);
});

test("a start that fails after Paseo made the branch keeps that branch for the retry", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-retry-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(story, "---\nid: S1\ntitle: Add search\nstatus: todo\n---\n\n## Goal\n\nShip it.\n", "utf8");
  const fake = fakePaseo([]);
  const requested: string[] = [];
  const api = fake.api;
  api.listProjects = async () => [];
  api.createStoryWorkspace = async (input) => {
    requested.push(input.branchName);
    if (requested.length === 1) {
      // Paseo branched off, then failed before reporting the workspace.
      git("branch", input.branchName);
      throw new Error("Paseo created the workspace but did not report its folder.");
    }
    const directory = join(root, "wt");
    mkdirSync(directory, { recursive: true });
    return { id: "ws-new", directory };
  };
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => "dm",
  );

  await initiative.start(fake.api, { repo: root, initiative: "demo" });
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).block_kind, "start");
  writeFrontmatter(story, { status: "todo", blocked_reason: null });
  await initiative.start(fake.api, { repo: root, initiative: "demo" });

  assert.deepEqual(requested, ["dm/add-search", "dm/add-search"]);
  assert.equal(storyMeta(story).branch, "dm/add-search");
});

test("gateStory finds a story in any phase by its id, and is null when it isn't there", async () => {
  const { root } = fixture("a1");
  const later = join(root, ".harness", "initiatives", "demo", "phases", "2-later", "stories");
  mkdirSync(later, { recursive: true });
  writeFileSync(join(later, "01-wait.md"), "---\nid: S2\ntitle: Wait\nstatus: blocked\nwaiting_on: permission\nblock_kind: ci\n---\n", "utf8");
  const initiative = loop();
  const ref = (storyId: string, slug = "demo") => ({ repo: root, initiative: slug, storyId });

  assert.deepEqual(
    [await initiative.gateStory(ref("S1")), await initiative.gateStory(ref("S2"))],
    [
      { status: "implementing", agent: "a1", waitingOn: null, title: "Demo story", blockKind: null, blockedReason: null, stuckSignal: null, pausedUntil: null, branch: "feature/s1", base: "origin/main", pr: null },
      { status: "blocked", agent: null, waitingOn: "permission", title: "Wait", blockKind: "ci", blockedReason: null, stuckSignal: null, pausedUntil: null, branch: null, base: null, pr: null },
    ],
  );
  assert.deepEqual([await initiative.gateStory(ref("S9")), await initiative.gateStory(ref("S1", "nope"))], [null, null]);
});

test("reopen puts a blocked story back on blocked_from with the block fields cleared; anything else is left alone", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: stuck. Gave up after 2 retries.",
    blocked_from: "implementing",
    stalled: "Its last turn failed: boom",
    cause_tally: "idle:2",
    block_kind: "step",
    block_cause: "idle",
    waiting_on: "permission",
  });
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  await initiative.reopen(ref);
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.blocked_reason, meta.blocked_from, meta.stalled, meta.cause_tally, meta.block_kind, meta.waiting_on, meta.agent],
    ["implementing", undefined, undefined, undefined, undefined, undefined, undefined, "a1"],
  );

  // Not blocked any more, or blocked with nowhere to go back to: nothing changes.
  const reopened = readFileSync(story, "utf8");
  await initiative.reopen(ref);
  assert.equal(readFileSync(story, "utf8"), reopened);
  writeFrontmatter(story, { status: "blocked", cause_tally: "idle:1" });
  const noFrom = readFileSync(story, "utf8");
  await initiative.reopen(ref);
  await initiative.reopen({ ...ref, storyId: "S9" });
  assert.equal(readFileSync(story, "utf8"), noFrom);
});

// What the Review agent leaves in the worktree's state.md when it fails a round.
const reviewFailed = (worktree: string) =>
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-failed\n\n## Review findings\n* server/x.ts:12 — wrong — fix it\n- shared/y.ts:3 — bad — fix too\n",
    "utf8",
  );
const failingTest = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "", completedAt: "2026-01-01T00:00:00Z" };
const completed = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];

test("a failed Review round is copied into the story file with review_rounds; at the limit it is recorded before the block", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { step: "review" });
  reviewFailed(fx.worktree);
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);

  await loop().onTurnEnded(api, completed);

  const text = readFileSync(fx.story, "utf8");
  assert.match(text, /### Review round 1\n- server\/x\.ts:12 — wrong — fix it\n- shared\/y\.ts:3 — bad — fix too\n/);
  assert.equal(storyMeta(fx.story).review_rounds, "1");
  assert.deepEqual(created.map((agent) => agent.labels["loop-round"]), ["2"]);

  const last = fixture("a1");
  writeFrontmatter(last.story, { step: "review", round: DEFAULT_LOOP_CONFIG.reviewRounds });
  reviewFailed(last.worktree);
  const again = fakePaseo([{ id: "a1", labels: { ...last.labels, "loop-step": "review" } }]);
  await loop().onTurnEnded(again.api, completed);
  const limit = readFileSync(last.story, "utf8");
  assert.equal(storyMeta(last.story).status, "blocked");
  assert.match(limit, new RegExp(`### Review round ${DEFAULT_LOOP_CONFIG.reviewRounds}\\n- server`));
  assert.match(limit, /### Blocked\n- Review failed \d+ times/);
});

test("a PR with a failing check starts Fix CI and records the attempt and the check", async (t) => {
  t.after(() => ghPr(null));
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr", pr: 45 });
  ghPr("OPEN", [failingTest]);
  const { api, created } = fakePaseo([]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["fix"]);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.fix_attempts, meta.failed_checks, meta.fixed_sha], ["1", "test", "abc"]);
  assert.match(readFileSync(fx.story, "utf8"), /### CI fix attempt 1\n- failing: test\n/);
});

test("block() records its reason in the story file; a permission wait does not", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { step: "diagnose" });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1\n\n## Status\ndiagnose-blocked\nCannot reproduce on main.\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "diagnose" } }]);
  await loop().onTurnEnded(api, completed);
  assert.match(readFileSync(fx.story, "utf8"), /### Blocked\n- Cannot reproduce on main\.\n/);

  const waiting = fixture("a1");
  const second = fakePaseo([{ id: "a1", labels: waiting.labels }]);
  await loop().onPermissionRequested(second.api, { agentId: "a1", request: { name: "Bash", title: "Run it" } } as never);
  assert.equal(storyMeta(waiting.story).status, "blocked");
  assert.doesNotMatch(readFileSync(waiting.story, "utf8"), /## Outcome/);
});

test("after merge and archive, the story file alone shows the rounds, findings, fix attempt and total", async (t) => {
  t.after(() => ghPr(null));
  const fx = fixture("a1");
  const { api, created, archived } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);
  const initiative = loop();
  initiative.rememberHost(api);
  writeFrontmatter(fx.story, { step: "review" });
  reviewFailed(fx.worktree);
  await initiative.onTurnEnded(api, completed);
  assert.equal(created.length, 1);

  // Review passes in round 2 and the PR opens: `round` goes back to 1.
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr", round: 1, pr: 45 });
  ghPr("OPEN", [failingTest]);
  await initiative.tick();
  assert.equal(created.at(-1)?.labels["loop-step"], "fix");

  writeFrontmatter(fx.story, { status: "pr-open", step: "pr" });
  rmSync(fx.worktree, { recursive: true });
  ghPr("MERGED");
  await initiative.tick();

  const text = readFileSync(fx.story, "utf8");
  const meta = storyMeta(fx.story);
  assert.deepEqual(
    [meta.status, meta.review_rounds, meta.fix_attempts, meta.failed_checks],
    ["merged", "1", "1", "test"],
  );
  assert.match(text, /### Review round 1\n- server\/x\.ts:12 — wrong — fix it/);
  assert.match(text, /### CI fix attempt 1\n- failing: test\n/);
  assert.match(text, /### Merged\n- 2 review rounds, 1 CI fix attempt\n/);
  assert.deepEqual(archived, ["ws1"]);
});

test("reopen gives a ci block a fresh fix budget, and puts a step block's marker back to running", async () => {
  const { root, worktree, story } = fixture("a1");
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };
  const marker = () => readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker;

  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "CI still failing after 2 fixes.",
    blocked_from: "pr-open",
    block_kind: "ci",
    step: "pr",
    fix_attempts: 2,
    fixed_sha: "abc123",
  });
  await initiative.reopen(ref);
  let meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.block_kind, meta.fix_attempts, meta.fixed_sha],
    ["pr-open", undefined, undefined, undefined],
  );

  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-failed\nStill broken.\n", "utf8");
  writeFrontmatter(story, { status: "blocked", blocked_reason: "Review failed twice.", blocked_from: "reviewing", block_kind: "step", step: "review" });
  await initiative.reopen(ref);
  meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.block_kind, marker()], ["reviewing", undefined, "review-running"]);

  // Any other kind leaves the marker alone.
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  writeFrontmatter(story, { status: "blocked", blocked_reason: "Could not open the PR.", blocked_from: "reviewing", block_kind: "pr" });
  await initiative.reopen(ref);
  assert.deepEqual([storyMeta(story).status, marker()], ["reviewing", "review-done"]);
});

test("retryStep starts one fresh session for a blocked story's step, round and cycle, and clears the block", async () => {
  const { root, worktree, story, labels } = fixture("a1");
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Cycles\n\n- [x] Cycle 1 — First\n- [ ] Cycle 2 — Second\n\n## Status\nimplement-blocked\n",
    "utf8",
  );
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: Its session is gone. Gave up after 2 retries.",
    blocked_from: "implementing",
    block_kind: "step",
    block_cause: "session-died",
    waiting_on: "permission",
    stalled: "Its last turn failed: boom",
    cause_tally: "session-died:2",
    round: 2,
    cycle: 2,
  });
  // The earlier session for the same step, round and cycle is closed, not gone.
  const { api, created } = fakePaseo([
    { id: "a1", labels: { ...labels, "loop-round": "2", "loop-cycle": "2" }, status: "closed" },
  ]);
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const result = await initiative.retryStep(api, ref);

  assert.deepEqual(result, { ok: true, error: null, agentId: "n1" });
  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"], agent.labels["loop-cycle"]]),
    [["implement", "2", "2"]],
  );
  assert.ok(created[0].labels["loop-retry"], "a fresh retry carries a loop-retry label");
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.agent, meta.blocked_reason, meta.blocked_from, meta.block_kind, meta.waiting_on, meta.stalled, meta.cause_tally],
    ["implementing", "n1", undefined, undefined, undefined, undefined, undefined, undefined],
  );
  assert.equal(readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker, "implement-running");
});

test("retryStep refuses a story that isn't blocked, has no step, or isn't there, and leaves it alone", async () => {
  const { root, story } = fixture("a1");
  const { api, created } = fakePaseo([]);
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const running = readFileSync(story, "utf8");
  const notBlocked = await initiative.retryStep(api, ref);
  assert.equal(notBlocked.ok, false);
  assert.equal(notBlocked.agentId, null);
  assert.equal(readFileSync(story, "utf8"), running);

  writeFrontmatter(story, { status: "blocked", blocked_reason: "Could not start.", blocked_from: "todo", block_kind: "start", step: null });
  const stepless = readFileSync(story, "utf8");
  const noStep = await initiative.retryStep(api, ref);
  assert.equal(noStep.ok, false);
  assert.equal(readFileSync(story, "utf8"), stepless);

  const missing = await initiative.retryStep(api, { ...ref, storyId: "S9" });
  assert.equal(missing.ok, false);
  assert.deepEqual(created, []);
});

test("closedPr gives a story's PR number while the PR is closed, and null once it isn't or there's none", async (t) => {
  t.after(() => ghPr(null));
  const { root, story } = fixture("a1");
  writeFrontmatter(story, { status: "blocked", blocked_reason: "PR #45 was closed without merging.", blocked_from: "pr-open", block_kind: "pr", pr: 45 });
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  ghPr("CLOSED");
  assert.equal(await initiative.closedPr(ref), 45);
  ghPr("OPEN");
  assert.equal(await initiative.closedPr(ref), null);
  ghPr(null);
  assert.equal(await initiative.closedPr(ref), null);
  assert.equal(await initiative.closedPr({ ...ref, storyId: "S9" }), null);
});

// The cost cap: a fake readCost, and the ending agent's live cost from lastUsage.
function capped(
  live: number,
  cap: number,
  outcome: "completed" | "failed" | "canceled" = "completed",
  marker = "implement-done",
  onCostCap?: (agentId: string) => void,
) {
  const fx = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, lastUsage: { totalCostUsd: live } }]);
  writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${marker}\n`, "utf8");
  const rows = [
    { at: "2026-10-01T10:00:00.000Z", agentId: "p0", step: "plan", event: "turn", initiative: "demo", story: "S1", costUsd: 1 },
  ] as unknown as TelemetryRow[];
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => cap, rows: async () => rows },
    onCostCap,
  );
  const event = { agentId: "a1", outcome: outcome === "failed" ? { kind: "failed", error: { message: "boom" } } : { kind: outcome } };
  const end = () => initiative.onTurnEnded(api, event as unknown as Parameters<typeof initiative.onTurnEnded>[1]);
  return { ...fx, api, created, end };
}

test("at 1x of the cap the story continues and logs once; no block, no card", async () => {
  // Arrange: $5.12 spent against a $5 cap.
  const hit: string[] = [];
  const fx = capped(4.12, 5, "completed", "implement-done", (id) => hit.push(id));
  // Act
  await fx.end();
  // Assert: it moved on to review, recorded the pass once, and raised no cap card.
  const meta = storyMeta(fx.story);
  assert.notEqual(meta.status, "blocked");
  assert.equal(meta.cap_passed, "5.12");
  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["review"]);
  assert.deepEqual(hit, []);
  assert.equal(loopLines(fx.story).filter((line) => /passed its cost cap/.test(line)).length, 1);

  // A second turn end past the cap doesn't log it again.
  writeFrontmatter(fx.story, { status: "implementing", step: "implement", agent: "a1" });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await fx.end();
  assert.equal(loopLines(fx.story).filter((line) => /passed its cost cap/.test(line)).length, 1);
});

test("at 3x of the cap it blocks as cost-cap with cause and alert cost-ceiling, calls onCostCap, and starts no next step", async () => {
  const hit: string[] = [];
  const fx = capped(14, 5, "completed", "implement-done", (id) => hit.push(id));
  await fx.end();
  const meta = storyMeta(fx.story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_kind, "cost-cap");
  assert.equal(meta.block_cause, "cost-ceiling");
  assert.equal(meta.alert, "cost-ceiling");
  assert.equal(meta.blocked_reason, "cost cap ($15.00 of $5)");
  assert.deepEqual(fx.created, []);
  assert.deepEqual(hit, ["a1"]);

  const under = capped(13.9, 5, "completed", "plan-done", (id) => hit.push(id));
  await under.end();
  assert.notEqual(storyMeta(under.story).status, "blocked");
  assert.deepEqual(hit, ["a1"]);
});

// The round 3 nudge: a review that fails at `round` ends the turn of agent a1; `onRoundNudge` sees `created` as it was then.
function nudging(send: (agentId: string, line: string, createdSoFar: number) => boolean | Promise<boolean>, spent?: number) {
  const fx = fixture("a1");
  const nudges: { agentId: string; line: string; spend?: string; createdSoFar: number }[] = [];
  let created: ReturnType<typeof fakePaseo>["created"] = [];
  const rows = (spent === undefined
    ? []
    : [{ at: "2026-10-01T10:00:00.000Z", agentId: "p0", step: "plan", event: "turn", initiative: "demo", story: "S1", costUsd: spent }]) as unknown as TelemetryRow[];
  const make = () =>
    createInitiativeLoop(
      async () => DEFAULT_LOOP_CONFIG,
      async () => FALLBACK_AGENT_CONFIG,
      noExtras,
      async () => null,
      spent === undefined ? undefined : { cap: async () => 5, rows: async () => rows },
      undefined,
      undefined,
      undefined,
      (agentId, line, spend) => {
        nudges.push({ agentId, line, spend, createdSoFar: created.length });
        return send(agentId, line, created.length);
      },
    );
  const failed = async (initiative: ReturnType<typeof make>, round: number) => {
    writeFrontmatter(fx.story, { status: "reviewing", step: "review", round, agent: "a1" });
    writeFileSync(
      join(fx.worktree, ".harness", "state.md"),
      "# S1 — Demo story\n\n## Status\nreview-failed\n\n## Review findings\n- [ ] blocking: a.ts:1 — wrong — fix\n",
      "utf8",
    );
    const fake = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review", "loop-round": String(round) } }]);
    created = fake.created;
    await initiative.onTurnEnded(fake.api, { agentId: "a1", outcome: { kind: "completed" } } as never);
    return { ...fake, tick: () => initiative.tick() };
  };
  return { ...fx, nudges, make, failed };
}

test("a review that fails at round 1 sends no nudge", async () => {
  const fx = nudging(() => true);
  const run = await fx.failed(fx.make(), 1);
  assert.deepEqual(run.created.map((agent) => agent.labels["loop-round"]), ["2"]);
  assert.deepEqual(fx.nudges, []);
  assert.equal(storyMeta(fx.story).round_nudged, undefined);
});

test("a review that fails at round 2 nudges once with the reviewer's agent id before the round 3 agent starts", async () => {
  const fx = nudging(() => true);
  const loop = fx.make();
  const run = await fx.failed(loop, 2);
  assert.deepEqual(run.created.map((agent) => agent.labels["loop-round"]), ["3"]);
  assert.equal(fx.nudges.length, 1);
  assert.equal(fx.nudges[0].agentId, "a1");
  assert.equal(fx.nudges[0].createdSoFar, 0);
  assert.equal(fx.nudges[0].line, "S1 (Demo story) has reached review round 3; the cap on rounds and spend is near.");
  assert.equal(storyMeta(fx.story).round_nudged, "3");
  // A restart is a new loop instance on the same story: the recorded nudge isn't sent again.
  await fx.failed(fx.make(), 2);
  assert.equal(fx.nudges.length, 1);
});

test("the nudge line shows the story's spend against the cap when readCost knows it", async () => {
  const fx = nudging(() => true, 4.2);
  await fx.failed(fx.make(), 2);
  assert.equal(
    fx.nudges[0].line,
    "S1 (Demo story) has reached review round 3, $4.20 of $5 spent; the cap on rounds and spend is near.",
  );
  // The spend goes to the channel as its own value, so the receiver needn't parse it out of the line.
  assert.equal(fx.nudges[0].spend, "$4.20 of $5");
});

test("a story already nudged is not sent again, and unknown spend passes no spend detail", async () => {
  const fx = nudging(() => true);
  const loop = fx.make();
  await fx.failed(loop, 2);
  assert.equal(fx.nudges[0].spend, undefined);
  await loop.tick();
  assert.equal(fx.nudges.length, 1);
});

test("a nudge nobody received stays pending: no round_nudged, and a later tick sends it once the channel is live", async () => {
  let live = false;
  const fx = nudging(() => live);
  const initiative = fx.make();
  await fx.failed(initiative, 2);
  assert.equal(fx.nudges.length, 1);
  assert.equal(storyMeta(fx.story).round_nudged, undefined);

  // The channel is still down: the tick tries again on the round 3 agent and records nothing.
  await initiative.tick();
  assert.equal(fx.nudges.length, 2);
  assert.equal(fx.nudges[1].agentId, "n1");
  assert.equal(storyMeta(fx.story).round_nudged, undefined);

  // The channel comes up: the next tick delivers it and records it, and a further tick stays quiet.
  live = true;
  await initiative.tick();
  assert.equal(fx.nudges.length, 3);
  assert.equal(storyMeta(fx.story).round_nudged, "3");
  await initiative.tick();
  assert.equal(fx.nudges.length, 3);
});

test("a failed turn at the cap blocks; a canceled one and one under the cap do not", async () => {
  const failed = capped(14, 5, "failed", "implement-running");
  await failed.end();
  assert.equal(storyMeta(failed.story).block_kind, "cost-cap");

  const canceled = capped(14, 5, "canceled");
  await canceled.end();
  assert.equal(storyMeta(canceled.story).status, "implementing");

  const under = capped(3.9, 5);
  await under.end();
  assert.notEqual(storyMeta(under.story).status, "blocked");
  assert.deepEqual(under.created.map((agent) => agent.labels["loop-step"]), ["review"]);
});

test("a story's cost_cap_usd overrides the base cap; no cost data and a pr-open story never block", async () => {
  const raised = capped(14, 5);
  writeFrontmatter(raised.story, { cost_cap_usd: 10 });
  await raised.end();
  assert.notEqual(storyMeta(raised.story).block_kind, "cost-cap");

  const lowered = capped(8, 5);
  writeFrontmatter(lowered.story, { cost_cap_usd: 3 });
  await lowered.end();
  assert.equal(storyMeta(lowered.story).blocked_reason, "cost cap ($9.00 of $3)");

  const open = capped(9, 5);
  writeFrontmatter(open.story, { status: "pr-open" });
  await open.end();
  assert.notEqual(storyMeta(open.story).block_kind, "cost-cap");
});

// Telemetry rows for story S1 in two phases: S1 of phase 2 ("2-b") has spent a lot, S1 of this fixture's phase ("1-meter") little.
function twoPhaseRows(phaseOneCost: number, phaseTwoCost: number) {
  const row = { at: "2026-10-01T10:00:00.000Z", step: "plan", event: "turn", initiative: "demo", story: "S1" };
  return [
    { ...row, agentId: "p1", phase: "1-meter", costUsd: phaseOneCost },
    { ...row, agentId: "p2", phase: "2-b", costUsd: phaseTwoCost },
  ] as unknown as TelemetryRow[];
}

test("the 3x ceiling counts only this story's phase: another phase's S1 over the cap does not block it", async () => {
  // Arrange: a $5 cap; phase 2's S1 spent $20, but this phase 1 S1 only $1.
  const fx = capped(0, 5, "completed", "implement-done");
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => twoPhaseRows(1, 20) },
  );
  // Act
  await initiative.onTurnEnded(fx.api, { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<typeof initiative.onTurnEnded>[1]);
  // Assert: it moved on to review instead of blocking on a cost cap.
  assert.notEqual(storyMeta(fx.story).block_kind, "cost-cap");
  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["review"]);
});

test("raiseCapTo measures spend in this story's phase only, so another phase's S1 spend doesn't refuse the cap", async () => {
  // Arrange: blocked on a $5 cap with $2 spent in this phase and $6 in phase 2.
  const fx = capBlocked("cost-cap", { cap_passed: "5.12" });
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => twoPhaseRows(2, 6) },
  );
  // Act and assert: $3 is above this phase's $2 spend, so it is accepted and the story reopens.
  assert.deepEqual(await initiative.raiseCapTo(fx.ref, 3), { error: null });
  assert.equal(storyMeta(fx.story).status, "implementing");
  // A cap at or below this phase's own spend is still refused.
  const again = capBlocked("cost-cap", { cap_passed: "5.12" });
  assert.notEqual((await initiative.raiseCapTo(again.ref, 2)).error, null);
});

test("a turn ending on a story that is already blocked keeps its block, even over the cap", async () => {
  const fx = capped(14, 5, "failed", "implement-running");
  writeFrontmatter(fx.story, { status: "blocked", blocked_from: "implementing", block_kind: "step", block_cause: "idle", blocked_reason: "Gave up" });
  await fx.end();
  const meta = storyMeta(fx.story);
  assert.equal(meta.block_kind, "step");
  assert.equal(meta.blocked_from, "implementing");
  assert.equal(meta.blocked_reason, "Gave up");
});

// Continue and Leave stopped on a cost-cap block.
function capBlocked(kind: string, extra: Record<string, unknown> = {}, spent = 0) {
  const fx = fixture("a1");
  const marker = "implement-done";
  const state = join(fx.worktree, ".harness", "state.md");
  writeFileSync(state, `# S1 — Demo story\n\n## Status\n${marker}\n`, "utf8");
  writeFrontmatter(fx.story, {
    status: "blocked",
    blocked_from: "implementing",
    block_kind: kind,
    blocked_reason: "cost cap ($5.12 of $5)",
    ...extra,
  });
  const rows = (
    spent ? [{ at: "2026-10-01T10:00:00.000Z", agentId: "p0", step: "plan", event: "turn", initiative: "demo", story: "S1", costUsd: spent }] : []
  ) as unknown as TelemetryRow[];
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => rows },
  );
  return { ...fx, state, initiative, ref: { repo: fx.root, initiative: "demo", storyId: "S1" } };
}

test("raiseCap adds the base cap to the story's cap and reopens it without touching the marker", async () => {
  const fx = capBlocked("cost-cap");
  const before = readFileSync(fx.state, "utf8");
  await fx.initiative.raiseCap(fx.ref);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, Number(meta.cost_cap_usd), meta.block_kind, meta.blocked_from], ["implementing", 10, undefined, undefined]);
  assert.equal(readFileSync(fx.state, "utf8"), before);

  const second = capBlocked("cost-cap", { cost_cap_usd: 10 });
  await second.initiative.raiseCap(second.ref);
  assert.equal(Number(storyMeta(second.story).cost_cap_usd), 15);

  const left = capBlocked("cost-cap-left");
  await left.initiative.raiseCap(left.ref);
  assert.deepEqual([storyMeta(left.story).status, Number(storyMeta(left.story).cost_cap_usd)], ["implementing", 10]);
});

test("leaveStopped marks a cost-cap block as left and keeps it blocked", async () => {
  const fx = capBlocked("cost-cap");
  await fx.initiative.leaveStopped(fx.ref);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind, meta.blocked_from], ["blocked", "cost-cap-left", "implementing"]);
});

test("raiseCap and leaveStopped refuse a story that isn't blocked on a cost cap", async () => {
  const other = capBlocked("ci");
  const before = readFileSync(other.story, "utf8");
  await other.initiative.raiseCap(other.ref);
  await other.initiative.leaveStopped(other.ref);
  await other.initiative.raiseCap({ ...other.ref, storyId: "S9" });
  assert.equal(readFileSync(other.story, "utf8"), before);

  const left = capBlocked("cost-cap-left");
  const leftBefore = readFileSync(left.story, "utf8");
  await left.initiative.leaveStopped(left.ref);
  assert.equal(readFileSync(left.story, "utf8"), leftBefore);
});

test("retryStep on a cost-cap block raises the cap, so the fresh step isn't blocked again", async () => {
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 });
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);
  const result = await fx.initiative.retryStep(api, fx.ref);
  assert.equal(result.ok, true);
  assert.equal(created.length, 1);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, Number(meta.cost_cap_usd), meta.block_kind], ["implementing", 10, undefined]);
});

test("raiseCapTo writes the chosen cap and reopens; it refuses a cap at or below spend and a story not blocked on a cost cap", async () => {
  // Arrange: a story blocked on its cost cap with $6 spent.
  const fx = capBlocked("cost-cap", { cap_passed: "5.12" }, 6);
  const before = readFileSync(fx.story, "utf8");

  // Act and assert: a cap at or below spend is refused and the story is left alone.
  assert.notEqual((await fx.initiative.raiseCapTo(fx.ref, 6)).error, null);
  assert.notEqual((await fx.initiative.raiseCapTo(fx.ref, 4)).error, null);
  assert.equal(readFileSync(fx.story, "utf8"), before);

  // Act and assert: a cap above spend is written as chosen (not base + cap) and the story reopens.
  assert.deepEqual(await fx.initiative.raiseCapTo(fx.ref, 7.5), { error: null });
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, Number(meta.cost_cap_usd), meta.block_kind, meta.cap_passed], ["implementing", 7.5, undefined, undefined]);

  // A story blocked on something else is refused and left alone.
  const other = capBlocked("ci", {}, 1);
  const otherBefore = readFileSync(other.story, "utf8");
  assert.notEqual((await other.initiative.raiseCapTo(other.ref, 50)).error, null);
  assert.equal(readFileSync(other.story, "utf8"), otherBefore);
});

test("retryStep with capUsd gives an ended session the chosen cap rather than base + cap", async () => {
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 });
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);
  const result = await fx.initiative.retryStep(api, fx.ref, { capUsd: 8 });
  assert.equal(result.ok, true);
  assert.equal(created.length, 1);
  assert.equal(Number(storyMeta(fx.story).cost_cap_usd), 8);
});

test("retryStep with a capUsd at or below spend is refused and starts nothing", async () => {
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 }, 6);
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);
  const result = await fx.initiative.retryStep(api, fx.ref, { capUsd: 6 });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /above its spend/);
  assert.equal(created.length, 0);
});

// Writes one brief log of a failing test run into the worktree, as the brief wrapper would.
function failingLog(worktree: string, name: string, test: string) {
  mkdirSync(join(worktree, ".harness", "logs"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "logs", name), `brief: exit 1\nnot ok 1 - ${test}\n# tests 3\n# fail 1\n`, "utf8");
}

test("a running step whose turn has 3 failing test runs gets one steered nudge, and not another", async () => {
  const { worktree, story, labels } = fixture("a1");
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  const { api, sent } = fakePaseo([{ id: "a1", labels, status: "running", activeTurn: { turnId: "t1", startedAt } }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.match(sent[0].text, /You look stuck: .*parses a turn/);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "same-test-failing:1");
  assert.ok(Date.parse(meta.mid_nudged ?? ""));
  assert.equal(meta.mid_turn, "t1");
  assert.deepEqual([meta.backoff_until, meta.stalled, meta.status], [undefined, undefined, "implementing"]);
});

// Makes the fixture's worktree a git repo with one commit, so its fingerprint is real.
function gitWorktree(worktree: string) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(worktree, "a.txt"), "one\n", "utf8");
  git("add", "a.txt");
  git("commit", "-q", "-m", "init");
}

function idleFixture(midTurn: string, minutesAgo: number, fingerprint?: string) {
  const fx = fixture("a1");
  gitWorktree(fx.worktree);
  const changed = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  writeFrontmatter(fx.story, {
    mid_turn: midTurn,
    mid_fingerprint: fingerprint ?? worktreeFingerprint(fx.worktree),
    mid_changed: changed,
    mid_nudged: "2026-10-11T09:00:00.000Z",
  });
  return { ...fx, changed };
}

const runningTurn = (labels: Record<string, string>) => [
  { id: "a1", labels, status: "running", activeTurn: { turnId: "t1", startedAt: new Date(Date.now() - 60_000).toISOString() } },
];

test("a running Implement turn with no file edits for 21 minutes gets one steered nudge", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.match(sent[0].text, /You look stuck: no file edits in 20 minutes/);
  const meta = storyMeta(fx.story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.ok(Date.parse(meta.mid_nudged ?? ""));
});

test("a new turn id resets the mid-turn fields and sends no nudge, however old the stored change", async () => {
  const fx = idleFixture("t0", 60);
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(fx.story);
  assert.equal(meta.mid_turn, "t1");
  assert.equal(meta.mid_nudged, undefined);
  assert.equal(meta.cause_tally, undefined);
  // The fresh turn's first sight of the worktree starts its own idle clock.
  assert.equal(meta.mid_fingerprint, worktreeFingerprint(fx.worktree) ?? "");
  assert.ok(Date.now() - Date.parse(meta.mid_changed ?? "") < 60_000);
});

test("a fingerprint change within a turn records a new mid_changed without a nudge", async () => {
  const fx = idleFixture("t1", 60, "stale-fingerprint");
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(fx.story);
  assert.equal(meta.mid_fingerprint, worktreeFingerprint(fx.worktree) ?? "");
  assert.ok(Date.now() - Date.parse(meta.mid_changed ?? "") < 60_000);
});

test("evidence again after the mid-turn nudge blocks the story as stuck and interrupts the turn", async () => {
  const { worktree, story, labels } = fixture("a1");
  const nudged = new Date(Date.now() - 30_000).toISOString();
  writeFrontmatter(story, { mid_turn: "t1", mid_nudged: nudged, cause_tally: "same-test-failing:2", advised_for: "implement:1" });
  // Runs from before the nudge are old evidence; three newer failing runs are new.
  failingLog(worktree, "implement-2026-10-11T09-00-01.log", "old failure");
  utimesSync(join(worktree, ".harness", "logs", "implement-2026-10-11T09-00-01.log"), new Date(Date.now() - 50_000), new Date(Date.now() - 50_000));
  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  const { api, sent } = fakePaseo(runningTurn(labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.match(meta.blocked_reason ?? "", /^stuck: .*parses a turn/);
  assert.equal(meta.block_kind, "stuck");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "interrupt" });
  assert.match(sent[0].text, /The loop blocked this story as stuck: .*stop and wait/);
});

test("a mid-turn stuck block records which signal fired, and an acknowledged signal does not block", async () => {
  const run = async (ack: Record<string, string>) => {
    const { worktree, story, labels } = fixture("a1");
    writeFrontmatter(story, { mid_turn: "t1", mid_nudged: new Date(Date.now() - 30_000).toISOString(), cause_tally: "same-test-failing:2", advised_for: "implement:1", ...ack });
    for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
    const { api, sent } = fakePaseo(runningTurn(labels));
    const initiative = loop();
    initiative.rememberHost(api);
    await initiative.tick();
    return { sent, meta: storyMeta(story) };
  };

  const unacked = await run({});
  assert.deepEqual([unacked.meta.status, unacked.meta.stuck_signal], ["blocked", "mid-fail"]);

  const acked = await run({ stuck_ack: "fail-tests" });
  assert.equal(acked.sent.length, 0);
  assert.deepEqual([acked.meta.status, acked.meta.stuck_signal], ["implementing", undefined]);
});

test("runs from before the mid-turn nudge are not evidence again", async () => {
  const { worktree, story, labels } = fixture("a1");
  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  writeFrontmatter(story, { mid_turn: "t1", mid_nudged: new Date(Date.now() + 60_000).toISOString(), cause_tally: "same-test-failing:2" });
  const { api, sent } = fakePaseo(runningTurn(labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a passing test run after the mid-turn nudge clears both nudge fields and sends nothing", async () => {
  const { worktree, story, labels } = fixture("a1");
  writeFrontmatter(story, { mid_turn: "t1", mid_nudged: new Date(Date.now() - 30_000).toISOString(), cause_tally: "same-test-failing:1" });
  mkdirSync(join(worktree, ".harness", "logs"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "logs", "implement-2026-10-11T10-00-01.log"), "brief: exit 0\n# tests 3\n# pass 3\n# fail 0\n", "utf8");
  const { api, sent } = fakePaseo(runningTurn(labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(story);
  assert.deepEqual([meta.cause_tally, meta.mid_nudged, meta.status], [undefined, undefined, "implementing"]);
});

test("a fingerprint change after the mid-turn nudge clears both nudge fields and sends nothing", async () => {
  const fx = idleFixture("t1", 60, "stale-fingerprint");
  writeFrontmatter(fx.story, { cause_tally: "idle:1" });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.cause_tally, meta.mid_nudged, meta.status], [undefined, undefined, "implementing"]);
});

test("idle evidence after a mid-turn nudge counts from the nudge, so it does not block on the next tick", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.equal(storyMeta(fx.story).status, "implementing");
  assert.ok(Date.now() - Date.parse(storyMeta(fx.story).mid_changed ?? "") < 60_000);
});

test("a turn with no start time counts runs from when the tick first saw it", async () => {
  const { worktree, labels } = fixture("a1");
  const old = new Date(Date.now() - 10 * 60_000);
  for (const stamp of ["01", "02", "03"]) {
    failingLog(worktree, `implement-2026-10-11T09-50-${stamp}.log`, "parses a turn");
    utimesSync(join(worktree, ".harness", "logs", `implement-2026-10-11T09-50-${stamp}.log`), old, old);
  }
  const { api, sent } = fakePaseo([{ id: "a1", labels, status: "running", activeTurn: { turnId: "t1", startedAt: null } }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(sent.length, 0);

  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  await initiative.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
});

test("a steered nudge that fails to send still counts against the cause", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const baseSend = api.sendToStep.bind(api);
  api.sendToStep = async (id, text, options) => {
    if (options?.activeTurnBehavior === "steer") {
      sent.push({ id, text, options });
      throw new Error("agent busy");
    }
    return baseSend(id, text, options);
  };
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  const meta = storyMeta(fx.story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.ok(Date.parse(meta.mid_nudged ?? ""));
  assert.equal(meta.status, "implementing");
});

test("a brief run still going keeps a 21-minute idle Implement turn from being nudged", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  mkdirSync(join(fx.worktree, ".harness", "logs"), { recursive: true });
  const marker = join(fx.worktree, ".harness", "logs", `implement-${process.pid}.running`);
  writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 21 * 60_000).toISOString() }), "utf8");
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(sent.length, 0);

  // Past the hour cap the run no longer excuses idleness.
  writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 61 * 60_000).toISOString() }), "utf8");
  await initiative.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /You look stuck: no file edits in 20 minutes/);
});

// A running turn whose timeline shows one shell call running since `minutesAgo`.
const runningCall = (labels: Record<string, string>, minutesAgo: number, command = "npm run typecheck") => [
  {
    ...runningTurn(labels)[0],
    timeline: [
      {
        turnId: "t1",
        timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        item: { type: "tool_call", status: "running", name: "Bash", detail: { type: "shell", command } },
      },
    ],
  },
];

test("a tool call still running, without brief, keeps a 21-minute idle Implement turn from being nudged", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningCall(fx.labels, 21));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  assert.deepEqual([storyMeta(fx.story).status, storyMeta(fx.story).cause_tally], ["implementing", undefined]);
});

test("a tool call running over an hour interrupts with a counted idle nudge, then blocks on the third", async () => {
  const fx = idleFixture("t1", 61);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningCall(fx.labels, 61));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  // The first two interrupt the call with a nudge and count as idle; the story keeps running.
  assert.deepEqual(sent.map((item) => item.options), [{ activeTurnBehavior: "interrupt" }, { activeTurnBehavior: "interrupt" }]);
  assert.match(sent[0].text, /You look stuck: one command running over 60 minutes/);
  assert.deepEqual([storyMeta(fx.story).status, storyMeta(fx.story).cause_tally], ["implementing", "idle:2"]);

  await initiative.tick();

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind, meta.block_cause, meta.blocked_reason], ["blocked", "stuck", "idle", "stuck: one command running over 60 minutes"]);
  assert.match(sent[2].text, /stuck: one command running over 60 minutes; stop and wait/);
});

test("a timeline that can't be read falls back to the brief marker and never blocks on its own", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  mkdirSync(join(fx.worktree, ".harness", "logs"), { recursive: true });
  const marker = join(fx.worktree, ".harness", "logs", `implement-${process.pid}.running`);
  writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 21 * 60_000).toISOString() }), "utf8");
  const agents = runningTurn(fx.labels).map((agent) => ({ ...agent, timeline: "fail" as const }));
  const { api, sent } = fakePaseo(agents);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(sent.length, 0);
  assert.equal(storyMeta(fx.story).status, "implementing");

  // Without the marker it is plain idleness again: one steered nudge, no block.
  rmSync(marker);
  await initiative.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.equal(storyMeta(fx.story).status, "implementing");
});

// Characterization of reconcile's transitions, pinned before the loop becomes a tree (story S1).

test("a Plan turn that ends without plan-done is awaiting approval, not stalled", async () => {
  const fx = planDone();
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-running\n", "utf8");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.equal(fx.created.length, 0);
  assert.equal(storyMeta(fx.story).status, "awaiting-approval");
  assert.equal(storyMeta(fx.story).stalled, undefined);
});

// A Plan turn that ended asking for approval, in an initiative whose initiative.md sets `approve: auto`.
function autoApproveFixture(approve = "auto") {
  const fx = fixture("a1");
  writeFrontmatter(join(fx.root, ".harness", "initiatives", "demo", "initiative.md"), { approve });
  writeFrontmatter(fx.story, { status: "planning", step: "plan" });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-running\n\n## Plan\n\nAdd the meter.\n", "utf8");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "plan" } }]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];
  return { ...fx, api, created, sent, turnEnded };
}

test("approve: auto approves a plan once: the planner gets the Approve message and the story keeps planning", async () => {
  const fx = autoApproveFixture();

  await loop().onTurnEnded(fx.api, fx.turnEnded);

  assert.deepEqual(fx.sent.map((item) => [item.id, item.text]), [["a1", APPROVE_MESSAGE]]);
  assert.equal(storyMeta(fx.story).status, "planning");
  assert.equal(storyMeta(fx.story).auto_approved, "plan");
  assert.equal(fx.created.length, 0);

  // The planner asks again after the approval: that one waits for a person.
  await loop().onTurnEnded(fx.api, fx.turnEnded);
  assert.equal(fx.sent.length, 1);
  assert.equal(storyMeta(fx.story).status, "awaiting-approval");
});

test("approve: auto picks up a story already waiting at the plan gate on the next tick", async () => {
  const fx = autoApproveFixture();
  writeFrontmatter(fx.story, { status: "awaiting-approval" });
  const initiative = loop();
  initiative.rememberHost(fx.api);

  await initiative.tick();

  assert.deepEqual(fx.sent.map((item) => item.text), [APPROVE_MESSAGE]);
  assert.equal(storyMeta(fx.story).status, "planning");
});

test("approve: auto doesn't approve a planner that wrote no plan (its session died or hit a usage limit)", async () => {
  const fx = autoApproveFixture();
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-running\n\n## Plan\n\n## Open decisions\n", "utf8");

  await loop().onTurnEnded(fx.api, fx.turnEnded);

  assert.equal(fx.sent.length, 0);
  assert.equal(storyMeta(fx.story).auto_approved, undefined);
});

test("without approve: auto the plan gate still waits for a person", async () => {
  const fx = autoApproveFixture("manual");

  await loop().onTurnEnded(fx.api, fx.turnEnded);

  assert.equal(fx.sent.length, 0);
  assert.equal(storyMeta(fx.story).status, "awaiting-approval");
});

// A finished Implement step in a worktree repo with a file to commit; `state` is the whole state.md.
function implementEnded(state: string, frontmatter: Record<string, string | number | null>, labels: Record<string, string>) {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, frontmatter);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), state, "utf8");
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, ...labels } }]);
  return { ...fx, api, created, git, end: (initiative = loop()) => initiative.onTurnEnded(api, completed) };
}

test("with subagentCycles off, a cycle agent's implement-done starts the next cycle's own agent at round 1", async () => {
  const fx = implementEnded(
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n- [ ] Cycle 3 — Resets: reset test → reset\n",
    { cycle: 1 },
    { "loop-cycle": "1" },
  );

  await fx.end(
    createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }), async () => FALLBACK_AGENT_CONFIG, noExtras),
  );

  assert.equal(fx.git("log", "--format=%s"), "Reads");
  assert.deepEqual(
    fx.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"], agent.labels["loop-cycle"], agent.labels["loop-cycles"]]),
    [["implement", "1", "2", undefined]],
  );
  assert.match(fx.created[0].prompt ?? "", /## Cycle 2 only/);
  assert.equal(storyMeta(fx.story).cycle, "2");
});

test("a fix round's implement-done starts Review at that round and commits 'Fix review findings' without a subject", async () => {
  const fx = implementEnded("# S1 — Demo story\n\n## Status\nimplement-done\n", { round: 2 }, { "loop-round": "2" });

  await fx.end();

  assert.equal(fx.git("log", "--format=%s"), "Fix review findings");
  assert.deepEqual(fx.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["review", "2"]]);
  assert.equal(storyMeta(fx.story).status, "reviewing");
  assert.equal(storyMeta(fx.story).round, "2");
});

test("implement-blocked puts its detail in blocked_reason, or a default pointing at the session", async () => {
  const detailed = implementEnded("# S1 — Demo story\n\n## Status\nimplement-blocked\nNeeds a key.\n", {}, {});
  await detailed.end();
  assert.equal(storyMeta(detailed.story).status, "blocked");
  assert.equal(storyMeta(detailed.story).blocked_reason, "Needs a key.");
  assert.equal(detailed.created.length, 0);

  const bare = implementEnded("# S1 — Demo story\n\n## Status\nimplement-blocked\n", {}, {});
  await bare.end();
  assert.equal(storyMeta(bare.story).blocked_reason, "Implement is blocked; open its session.");
});

test("a marker written mid-turn is ignored by the tick until the turn ends, then acted on once", async () => {
  const fx = implementEnded("# S1 — Demo story\n\n## Status\nimplement-done\n", {}, {});
  const running = fakePaseo([{ id: "a1", labels: fx.labels, status: "running" }]);
  const initiative = loop();
  initiative.rememberHost(running.api);

  await initiative.tick();

  assert.equal(running.created.length, 0);
  assert.equal(storyMeta(fx.story).step, "implement");
  assert.equal(fx.git("rev-list", "--all", "--count"), "0");
  assert.match(fx.git("status", "--porcelain"), /meter\.ts/);

  await initiative.onTurnEnded(fx.api, completed);

  assert.equal(fx.git("log", "--format=%s"), "Demo story");
  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["review"]);
});

// A story at review-done whose feature branch has one unpushed change over origin/main.
function reviewPassed() {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "review" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);
  return { ...fx, api, git };
}

test("a clean review-done pushes the branch and records the open PR as pr-open with ci pending", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.step, meta.pr, meta.ci], ["pr-open", "pr", "45", "pending"]);
  assert.equal(meta.agent, undefined);
  assert.equal(fx.git("log", "-1", "--format=%s"), "Commit remaining changes");
  assert.match(fx.git("ls-remote", "--heads", "origin", "feature/s1"), /refs\/heads\/feature\/s1/);
  assert.match(readFileSync(join(fx.worktree, ".harness", "state.md"), "utf8"), /pr-done\nhttps:\/\/pr\/45/);
});

test("coverage: opening the PR writes the story's coverage snapshot in the initiative dir", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();

  await loop().onTurnEnded(fx.api, completed);

  const file = join(fx.root, ".harness", "initiatives", "demo", "coverage", "S1.json");
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as { storyId: string; base: string | null; headSha: string | null };
  assert.deepEqual([snapshot.storyId, snapshot.base, snapshot.headSha], ["S1", "origin/main", fx.git("rev-parse", "HEAD")]);
});

test("openPr writes no snapshot when the repo has verify commands, and does when it has none", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const snapshotFile = (fx: { root: string }) => join(fx.root, ".harness", "initiatives", "demo", "coverage", "S1.json");
  const verified = reviewPassed();
  mkdirSync(join(verified.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(verified.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"] } }), "utf8");
  const withRunner = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, noExtras, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passingVerifyDriver());
  await withRunner.onTurnEnded(verified.api, completed);
  await withRunner.tick();
  assert.deepEqual([storyMeta(verified.story).status, existsSync(snapshotFile(verified))], ["pr-open", false]);
  const plain = reviewPassed();
  await loop().onTurnEnded(plain.api, completed);
  assert.equal(storyMeta(plain.story).status, "pr-open");
  assert.equal(existsSync(snapshotFile(plain)), true);
});

test("coverage: a snapshot that can't be written warns and leaves the story pr-open", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();
  // A file where the coverage folder should be makes the write fail.
  writeFileSync(join(fx.root, ".harness", "initiatives", "demo", "coverage"), "not a folder", "utf8");
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.pr, meta.ci], ["pr-open", "45", "pending"]);
  assert.equal(warn.mock.calls.length, 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /coverage/i);
});

test("commits that touch .harness block the story", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();
  // A .harness file committed by hand (force past the ignore), which commitStory would never stage.
  fx.git("add", "-f", ".harness/state.md");
  fx.git("commit", "-q", "-m", "keep the working file");

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind], ["blocked", "pr"]);
  assert.match(String(meta.blocked_reason), /^Could not open the PR: Refusing to push: .*\.harness\/state\.md/);
  assert.equal(fx.git("ls-remote", "--heads", "origin", "feature/s1"), "");
});

test("a PR that can't be opened blocks the story with kind pr and the reason", async (t) => {
  t.after(() => ghPr(null));
  ghPr(null);
  const fx = reviewPassed();

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind], ["blocked", "pr"]);
  assert.match(meta.blocked_reason ?? "", /^Could not open the PR: /);
});

test("a PR that still can't be opened after Retry keeps one open Blocked entry and resolves nothing", async (t) => {
  t.after(() => ghPr(null));
  ghPr(null);
  const fx = reviewPassed();
  const initiative = loop();

  await initiative.onTurnEnded(fx.api, completed);
  assert.equal(storyMeta(fx.story).status, "blocked");
  // Retry puts the story back on its step; review-done is still in state.md and the PR still fails.
  writeFrontmatter(fx.story, { status: "reviewing", blocked_reason: null, blocked_from: null, blocked_at: null, block_kind: null });
  await initiative.onTurnEnded(fx.api, completed);

  assert.equal(storyMeta(fx.story).status, "blocked");
  const titles = readOutcome(readFileSync(fx.story, "utf8")).entries.map((entry) => entry.title);
  assert.deepEqual(titles, ["Blocked"]);
});

test("pr-done resolves an open Block in the story's Outcome", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "pr" });
  writeFileSync(fx.story, `${readFileSync(fx.story, "utf8")}\n## Outcome\n\n### Blocked\n- Could not open the PR: boom\n`, "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\npr-done\nhttps://pr/45\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "pr" } }]);

  await loop().onTurnEnded(api, completed);

  const text = readFileSync(fx.story, "utf8");
  assert.equal(storyMeta(fx.story).status, "pr-open");
  assert.match(text, /### Blocked \(resolved: Open PR finished\)\n- Could not open the PR: boom/);
  assert.doesNotMatch(text, /### Blocked\n/);
});

test("pr-done with no PR yet on a tick leaves the open Blocked entry open", async (t) => {
  t.after(() => ghPr(null));
  ghPr(null);
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "pr" });
  writeFileSync(fx.story, `${readFileSync(fx.story, "utf8")}\n## Outcome\n\n### Blocked\n- Open PR finished but there is no open PR for feature/s1.\n`, "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\npr-done\nhttps://pr/45\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "pr" } }]);
  const initiative = loop();
  // A turn end for an unrelated agent only hands the loop its host; the tick then sees pr-done without a turn end.
  await initiative.onTurnEnded(api, ended("other", { kind: "completed" }));

  await initiative.tick();

  const titles = readOutcome(readFileSync(fx.story, "utf8")).entries.map((entry) => entry.title);
  assert.deepEqual(titles, ["Blocked"]);
});

test("a pr step that wrote pr-done records the open PR; at turn end with no PR the story blocks", async (t) => {
  t.after(() => ghPr(null));
  const prStep = () => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { status: "reviewing", step: "pr" });
    writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\npr-done\nhttps://pr/45\n", "utf8");
    const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "pr" } }]);
    return { ...fx, api };
  };

  ghPr("OPEN");
  const open = prStep();
  await loop().onTurnEnded(open.api, completed);
  const meta = storyMeta(open.story);
  assert.deepEqual([meta.status, meta.pr, meta.ci], ["pr-open", "45", "pending"]);

  ghPr(null);
  const none = prStep();
  await loop().onTurnEnded(none.api, completed);
  assert.deepEqual([storyMeta(none.story).status, storyMeta(none.story).block_kind], ["blocked", "pr"]);
  assert.equal(storyMeta(none.story).blocked_reason, "Open PR finished but there is no open PR for feature/s1.");
});

test("a Fix CI agent's fix-done pushes its commit to origin", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "HEAD");
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const pushed = () => git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
  const before = pushed();
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nfix-done\nS1: Wait for the meter\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "fix" } }]);

  await loop().onTurnEnded(api, completed);

  assert.equal(git("log", "-1", "--format=%s"), "Wait for the meter");
  assert.notEqual(pushed(), before);
  assert.equal(pushed(), git("rev-parse", "HEAD"));
});

// The first prompt the engine creates for each step, from the default pipeline.
async function stepPrompts() {
  const impl = planDone();
  await loop().onTurnEnded(impl.api, impl.turnEnded("a1"));
  const review = implementEnded("# S1 — Demo story\n\n## Status\nimplement-done\n", {}, {});
  await review.end();
  const plan = await startNewStory();
  const diagnose = await startNewStory({ frontmatter: "track: diagnose\n" });
  return {
    plan: plan.created[0].prompt ?? "",
    diagnose: diagnose.created[0].prompt ?? "",
    implement: impl.created[0].prompt ?? "",
    review: review.created[0].prompt ?? "",
    implementMeta: storyMeta(impl.story),
  };
}

test("the engine's Implement and Review prompts carry the testing-guidelines line; Plan and Diagnose do not", async () => {
  const prompts = await stepPrompts();
  const path = ".harness/skills/testing-guidelines/SKILL.md";

  assert.ok(prompts.implement.includes(`Read the testing guidelines in \`${path}\``), prompts.implement);
  assert.ok(prompts.review.includes(`Judge every new or changed test against the testing guidelines in \`${path}\``), prompts.review);
  assert.equal(prompts.plan.includes("testing guidelines"), false);
  assert.equal(prompts.diagnose.includes("testing guidelines"), false);
});

test("the engine's Plan, Implement and Review prompts carry the kit's engineering principles; Diagnose does not", async () => {
  // Arrange: an installed plugin whose rules/engineering.md holds a marker line.
  const plugin = mkdtempSync(join(tmpdir(), "loop-principles-plugin-"));
  const home = mkdtempSync(join(tmpdir(), "loop-principles-home-"));
  const marker = "KIT-PRINCIPLES-MARKER smallest diff";
  mkdirSync(join(plugin, "skills"), { recursive: true });
  mkdirSync(join(plugin, "rules"), { recursive: true });
  writeFileSync(join(plugin, "rules", "engineering.md"), `${marker}\n`);
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { orchestrator: { path: plugin } } }));
  const saved = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const prompts = await stepPrompts();

    for (const prompt of [prompts.plan, prompts.implement, prompts.review]) {
      assert.ok(prompt.includes(marker), prompt);
    }
    assert.equal(prompts.diagnose.includes(marker), false);
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    rmSync(plugin, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("with the default pipeline the engine's Plan, Implement and Review prompts name no kit skill", async () => {
  const prompts = await stepPrompts();

  for (const prompt of [prompts.plan, prompts.implement, prompts.review]) {
    assert.doesNotMatch(prompt, /story-plan|story-impl|story-review/);
  }
  assert.match(prompts.plan, /Also use these skills: stacked-prs\./);
  // A story with no shape reads as a feature, whose Implement loads the kit's tdd (shared/story-shape.ts).
  assert.match(prompts.implement, /Also use these skills: tdd \(\.agents\/skills\/tdd\/SKILL\.md\)\./);
  assert.doesNotMatch(prompts.review, /Also use these skills/);
  assert.equal(prompts.implementMeta.step_skills, "tdd (.agents/skills/tdd/SKILL.md)");
});

// A repo's light Review: the Review after an Implement step, with peer-review as the repo's Review extra.
async function reviewAfterImplement(round: number, reviewMode?: "light") {
  const fx = fixture("a1");
  execFileSync("git", ["config", "user.email", "loop@test"], { cwd: fx.worktree });
  execFileSync("git", ["config", "user.name", "Loop"], { cwd: fx.worktree });
  mkdirSync(join(fx.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(
    join(fx.worktree, ".orchestrator", "pipeline.json"),
    JSON.stringify({ phases: { review: { extras: [{ name: "peer-review", source: "kit" }] } }, ...(reviewMode ? { reviewMode } : {}) }),
  );
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFrontmatter(fx.story, { round });
  const findings = round > 1 ? "\n## Review findings\n- [x] blocking: meter.ts:1 — wrong — fix it\n" : "";
  writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\nimplement-done\nFix the meter\n${findings}`, "utf8");
  const labels = { ...fx.labels, "loop-round": String(round) };
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }));
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["review"]);
  const resumed = await initiative.resumePrompt(created[0].labels);
  return { prompt: created[0].prompt ?? "", resumed: resumed ?? "", meta: storyMeta(fx.story), round: created[0].labels["loop-round"] };
}

test("a repo without reviewMode keeps the full Review, with peer-review in every round", async () => {
  for (const round of [1, 2]) {
    const { prompt } = await reviewAfterImplement(round);
    assert.match(prompt, /Also use these skills: peer-review/, `round ${round}`);
    assert.match(prompt, /The full test suite, lint and build pass \(run them/, `round ${round}`);
  }
});

test("a repo's light Review keeps peer-review in round 1 and drops it, and the full checks, after", async () => {
  const first = await reviewAfterImplement(1, "light");
  assert.match(first.prompt, /Also use these skills: peer-review/);
  assert.match(first.prompt, /Run only the story's own test commands/);
  assert.doesNotMatch(first.prompt, /The full test suite, lint and build pass \(run them/);
  assert.match(first.resumed, /Run only the story's own test commands/);
  assert.equal(first.round, "1");

  const later = await reviewAfterImplement(2, "light");
  assert.equal(later.round, "2");
  assert.match(later.prompt, /check the review fixes/);
  assert.doesNotMatch(later.prompt, /Also use these skills/);
  assert.doesNotMatch(later.prompt, /Review the diff with the `peer-review` skill/);
  assert.equal(later.meta.step_skills ?? "", "");
  assert.match(later.resumed, /check the review fixes/);
  assert.doesNotMatch(later.resumed, /Also use these skills/);
});

// A loop whose factory adopts the given story files (as namedStories would give them).
const adoptingLoop = (...stories: string[]) =>
  createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: () => [] },
    undefined,
    async () => new Set(stories.map((file) => realpathSync(file))),
  );

// A fake Paseo that records the workspaces the loop tries to create for a story, then refuses them.
function workspaceSpy() {
  const { api, created } = fakePaseo([]);
  const requests: unknown[] = [];
  api.listProjects = async () => [];
  api.createStoryWorkspace = async (request) => {
    requests.push(request);
    throw new Error("stop");
  };
  return { api, created, requests };
}

test("a todo story starts unless the factory adopted it, then the loop leaves it alone", async () => {
  const todo = () => {
    const fx = fixture();
    writeFrontmatter(fx.story, { status: "todo", agent: null, worktree: null, step: null, workspace: null });
    return fx;
  };
  const warn = mock.method(console, "warn", () => {});
  const free = todo();
  const open = workspaceSpy();
  const plain = loop();
  plain.rememberHost(open.api);
  await plain.tick();
  assert.equal(open.requests.length, 1, "a story nobody adopted starts");

  const owned = todo();
  const held = workspaceSpy();
  const initiative = adoptingLoop(owned.story);
  initiative.rememberHost(held.api);
  await initiative.tick();
  warn.mock.restore();
  assert.equal(held.requests.length, 0);
  assert.equal(storyMeta(owned.story).status, "todo");
  assert.ok(free.story);
});

test("retry, turn end and reopen on an adopted story do nothing", async () => {
  const { story, root, api, created, turnEnded } = planDone();
  const initiative = adoptingLoop(story);
  await initiative.onTurnEnded(api, turnEnded("a1"));
  assert.equal(created.length, 0);

  writeFrontmatter(story, { status: "blocked", blocked_from: "planning", block_kind: "step" });
  const ref = { repo: root, initiative: "demo", storyId: "S1" };
  const retry = await initiative.retryStep(api, ref);
  assert.equal(retry.ok, false);
  assert.match(retry.error ?? "", /belongs to a factory slice/);
  assert.equal(created.length, 0);

  await initiative.reopen(ref);
  await initiative.raiseCap(ref);
  assert.equal(storyMeta(story).status, "blocked");
});

test("a failing factory read adopts nothing and doesn't fail the sweep", async () => {
  const { story } = fixture();
  writeFrontmatter(story, { status: "todo", agent: null, worktree: null, step: null, workspace: null });
  const { api, requests } = workspaceSpy();
  const warn = mock.method(console, "warn", () => {});
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    undefined,
    undefined,
    async () => {
      throw new Error("unreadable");
    },
  );
  initiative.rememberHost(api);
  await initiative.tick();
  warn.mock.restore();
  assert.equal(requests.length, 1);
});

// A factory slice's build agent: the story and the slice's state.md name it, and its labels carry the slice, not an initiative.
function sliceFixture(agent = "a1") {
  const root = mkdtempSync(join(tmpdir(), "slice-repo-"));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const story = join(root, "story.md");
  writeFileSync(
    story,
    `---\nid: S1\ntitle: Demo story\nstatus: implementing\nstep: implement\nround: 1\nworktree: ${worktree}\nagent: ${agent}\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-running\n", "utf8");
  const home = join(root, ".harness", "factory");
  const dir = join(home, "missions", "m1", "slices", "s1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "project.md"), "Ship.\n");
  writeFileSync(join(home, "missions", "m1", "mission.md"), "Land one slice.\n");
  writeFileSync(join(dir, "spec.md"), "Build it.\n");
  const state = join(dir, "state.md");
  writeFileSync(state, `---\nphase: build\nrun: on\nseat: builder\nagent: ${agent}\nworktree: ${worktree}\nstory: ${story}\n---\n`, "utf8");
  const labels = {
    kind: "factory-seat",
    seat: "builder",
    "factory-slice": "s1",
    "factory-mission": "m1",
    "loop-step": "implement",
    "loop-round": "1",
  };
  return { root, worktree, story, state, labels };
}

// A loop that finds the factory at `root`, as the plugin does with the harness repo.
const sliceLoop = (root: string) =>
  createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    undefined,
    undefined,
    undefined,
    async () => root,
  );

test("handOver with factory-slice labels moves the slice's agent and the story's, only when they name the old id", async () => {
  const { root, story, state, labels } = sliceFixture("a1");
  const initiative = sliceLoop(root);

  await initiative.handOver(labels, "a1", "a2");
  assert.equal(storyMeta(story).agent, "a2");
  assert.equal(storyMeta(state).agent, "a2");

  await initiative.handOver(labels, "a1", "a3");
  assert.equal(storyMeta(story).agent, "a2");
  assert.equal(storyMeta(state).agent, "a2");
});

test("resumePrompt and stepActive find a slice's story by its factory-slice labels, with no initiative", async () => {
  const { root, worktree, labels } = sliceFixture("a1");
  const initiative = sliceLoop(root);

  const prompt = await initiative.resumePrompt(labels);
  assert.ok(prompt);
  assert.match(prompt, /^Implement for story S1 — Demo story\.$/m);
  assert.match(prompt, /## This step: implement the story/);
  assert.ok(prompt.endsWith(`\n\n${RESUME_LINE}`));
  assert.equal(await initiative.resumePrompt({ ...labels, "factory-slice": "s9" }), null);

  assert.equal(await initiative.stepActive(labels, "a1"), true);
  assert.equal(await initiative.stepActive(labels, "other"), false);
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nimplement-done\n", "utf8");
  assert.equal(await initiative.stepActive(labels, "a1"), false);
});

test("a slice agent's labels find nothing when the loop has no factory", async () => {
  const { labels, story } = sliceFixture("a1");
  const initiative = loop();
  await initiative.handOver(labels, "a1", "a2");
  assert.equal(storyMeta(story).agent, "a1");
  assert.equal(await initiative.resumePrompt(labels), null);
});

const passedCheck = { ...failedCheck, conclusion: "SUCCESS" };

for (const autoMerge of [false, true]) {
  test(`an open PR GitHub calls CONFLICTING blocks the story despite green checks (autoMerge ${autoMerge})`, async (t) => {
    t.after(() => ghPr(null));
    const { story, worktree, labels } = fixture("a1");
    if (autoMerge) {
      mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
      writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge: true }));
    }
    writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "green" });
    const { api } = fakePaseo([{ id: "a1", labels }]);
    const initiative = loop();
    initiative.rememberHost(api);
    rmSync(ghCalls, { force: true });

    ghPr("OPEN", [passedCheck], undefined, "abc", "CONFLICTING");
    await initiative.tick();

    const meta = storyMeta(story);
    assert.deepEqual([meta.status, meta.block_kind, meta.ci], ["blocked", "pr", undefined]);
    assert.equal(meta.blocked_reason, "PR #45 conflicts with its base: GitHub can't merge it until the branch is updated.");
    assert.match(readFileSync(story, "utf8"), /## Outcome[\s\S]*### Blocked\n- PR #45 conflicts/);
    assert.doesNotMatch(readFileSync(ghCalls, "utf8"), /pr merge/);
  });
}

test("a watched merge writes the merge commit into the story", async (t) => {
  t.after(() => ghPr(null));
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "green" });
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("MERGED", [], "2026-12-07T06:10:00Z", "abc", "MERGEABLE", "deadbeef");
  await initiative.tick();

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.merged_at, meta.merge_commit], ["merged", "2026-12-07T06:10:00Z", "deadbeef"]);
});

test("an auto-merge that fails because the PR is already merged leaves the story merged, not blocked", async (t) => {
  t.after(() => {
    ghPr(null);
    rmSync(ghAfterMerge, { force: true });
  });
  const { story, worktree, labels } = fixture("a1");
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge: true }));
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "green" });
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);
  rmSync(ghCalls, { force: true });

  // Arrange: green and open at first; `gh pr merge` fails, and the view after it says MERGED.
  ghPr("OPEN", [passedCheck]);
  writeFileSync(
    ghAfterMerge,
    JSON.stringify({ number: 45, url: "https://pr/45", state: "MERGED", headRefOid: "abc", statusCheckRollup: [], mergedAt: "2026-12-07T06:10:00Z", mergeable: "UNKNOWN", mergeCommit: { oid: "cafe01" } }),
  );
  await initiative.tick();

  assert.match(readFileSync(ghCalls, "utf8"), /pr merge/);
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.merged_at, meta.merge_commit, meta.block_kind, meta.blocked_reason],
    ["merged", "2026-12-07T06:10:00Z", "cafe01", undefined, undefined],
  );
});

const conflictBlock = {
  status: "blocked",
  step: "pr",
  agent: null,
  pr: 45,
  block_kind: "pr",
  blocked_from: "pr-open",
  blocked_reason: "PR #45 conflicts with its base: GitHub can't merge it until the branch is updated.",
};

test("a story blocked on a PR conflict is recorded merged once someone merges the PR", async (t) => {
  t.after(() => ghPr(null));
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, conflictBlock);
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("MERGED", [], "2026-12-07T06:10:00Z");
  await initiative.tick();

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.merged_at, meta.block_kind, meta.blocked_reason], ["merged", "2026-12-07T06:10:00Z", undefined, undefined]);
});

test("a story blocked on a PR conflict goes back to pr-open once the branch no longer conflicts", async (t) => {
  t.after(() => ghPr(null));
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, conflictBlock);
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("OPEN", [passedCheck]);
  await initiative.tick();

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.block_kind, meta.ci], ["pr-open", undefined, "green"]);
});

test("a story blocked on a PR stays blocked while the PR still conflicts or was closed", async (t) => {
  t.after(() => ghPr(null));
  for (const [state, mergeable] of [["OPEN", "CONFLICTING"], ["CLOSED", "MERGEABLE"]]) {
    const { story, labels } = fixture("a1");
    writeFrontmatter(story, conflictBlock);
    const { api } = fakePaseo([{ id: "a1", labels }]);
    const initiative = loop();
    initiative.rememberHost(api);

    ghPr(state, [passedCheck], undefined, "abc", mergeable);
    await initiative.tick();

    assert.deepEqual([storyMeta(story).status, storyMeta(story).block_kind], ["blocked", "pr"], `${state} ${mergeable}`);
  }
});

test("an open PR GitHub is still computing (UNKNOWN) stays pr-open", async (t) => {
  t.after(() => ghPr(null));
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("OPEN", [passedCheck], undefined, "abc", "UNKNOWN");
  await initiative.tick();

  assert.deepEqual([storyMeta(story).status, storyMeta(story).ci], ["pr-open", "green"]);
});

test("resumePrompt for a Review whose plan has a Feature card with no map row carries the blocking line", async () => {
  // Arrange: a Review step on a story whose plan has the card `login` and no map file
  const { worktree, story, labels } = fixture();
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nimplement-done\n\n## Plan\nDo it.\n\n**Feature:** `login`\n\n## Cycles\n", "utf8");
  writeFrontmatter(story, { step: "review" });
  // Act
  const prompt = await loop().resumePrompt({ ...labels, "loop-step": "review" });
  // Assert
  assert.match(prompt ?? "", /`blocking:` line[^\n]*feature map[^\n]*login/i);
});

test("gateStory reports the stuck signal and the pause reset", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, { stuck_signal: "idle", paused_until: "2026-10-11T20:20:00.000Z" });

  const gate = await loop().gateStory({ repo: root, initiative: "demo", storyId: "S1" });

  assert.equal(gate?.stuckSignal, "idle");
  assert.equal(gate?.pausedUntil, "2026-10-11T20:20:00.000Z");
  writeFrontmatter(story, { stuck_signal: null, paused_until: null });
  const bare = await loop().gateStory({ repo: root, initiative: "demo", storyId: "S1" });
  assert.deepEqual([bare?.stuckSignal, bare?.pausedUntil], [null, null]);
});

test("resumeStuck reopens a stuck story and acknowledges the signal that blocked it", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: stuck.",
    blocked_from: "implementing",
    block_kind: "stuck",
    stuck_signal: "fail-tests",
    idle_turns: 3,
    stuck_nudged: 1,
  });

  const result = await loop().resumeStuck({ repo: root, initiative: "demo", storyId: "S1" });

  assert.deepEqual(result, { error: null, signal: "fail-tests" });
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.block_kind, meta.blocked_reason, meta.idle_turns, meta.stuck_nudged, meta.stuck_ack, meta.stuck_signal],
    ["implementing", undefined, undefined, undefined, undefined, "fail-tests", undefined],
  );
});

test("resumeStuck refuses a story that isn't stuck, with its state, and leaves it alone", async () => {
  const { root, story } = fixture("a1");
  const ref = { repo: root, initiative: "demo", storyId: "S1" };
  const running = readFileSync(story, "utf8");

  const notBlocked = await loop().resumeStuck(ref);
  assert.equal(notBlocked.signal, null);
  assert.match(notBlocked.error ?? "", /S1 is now implementing, not blocked/);
  assert.equal(readFileSync(story, "utf8"), running);

  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "ci" });
  const blockedCi = readFileSync(story, "utf8");
  const wrongKind = await loop().resumeStuck(ref);
  assert.match(wrongKind.error ?? "", /S1 is blocked on ci, not stuck/);
  assert.equal(readFileSync(story, "utf8"), blockedCi);

  const missing = await loop().resumeStuck({ ...ref, storyId: "S9" });
  assert.ok(missing.error);
});

test("retryStep with stuckAck keeps the acknowledgement on the fresh step", async () => {
  const { root, story, labels } = fixture("a1");
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "stuck", stuck_signal: "idle" });
  const { api } = fakePaseo([{ id: "a1", labels, status: "closed" }]);

  const result = await loop().retryStep(api, { repo: root, initiative: "demo", storyId: "S1" }, { stuckAck: "idle" });

  assert.equal(result.ok, true);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.stuck_ack, meta.stuck_signal], ["implementing", "idle", undefined]);
});

test("retryStep with stuckOnly takes the ack from the story's stuck signal, and refuses a block that is no longer stuck", async () => {
  const { root, story, labels } = fixture("a1");
  const ref = { repo: root, initiative: "demo", storyId: "S1" };
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "ci", stuck_signal: "idle" });
  const { api } = fakePaseo([{ id: "a1", labels, status: "closed" }]);
  const before = readFileSync(story, "utf8");

  const refused = await loop().retryStep(api, ref, { stuckOnly: true });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /S1 is blocked on ci, not stuck/);
  assert.equal(readFileSync(story, "utf8"), before);

  writeFrontmatter(story, { block_kind: "stuck" });
  const result = await loop().retryStep(api, ref, { stuckOnly: true });
  assert.equal(result.ok, true);
  assert.equal(storyMeta(story).stuck_ack, "idle");
});

test("clearPause clears a pause whose reset has passed, and refuses before the reset or when there is none", async () => {
  const { root, story } = fixture("a1");
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const none = await loop().clearPause(ref);
  assert.ok(none.error, "no pause to clear");

  const future = new Date(Date.now() + 3_600_000).toISOString();
  writeFrontmatter(story, { paused_until: future, paused_for: "usage" });
  const before = readFileSync(story, "utf8");
  const early = await loop().clearPause(ref);
  assert.ok(early.error, "reset not passed");
  assert.equal(readFileSync(story, "utf8"), before);

  writeFrontmatter(story, { paused_until: new Date(Date.now() - 60_000).toISOString() });
  const cleared = await loop().clearPause(ref);
  assert.equal(cleared.error, null);
  const meta = storyMeta(story);
  assert.deepEqual([meta.paused_until, meta.paused_for], [undefined, undefined]);
});

test("retryStep with paused starts a fresh step for a non-blocked story whose pause has passed", async () => {
  const { root, story, labels } = fixture("a1");
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 60_000).toISOString() });
  const { api, created } = fakePaseo([{ id: "a1", labels, status: "closed" }]);
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const refused = await loop().retryStep(api, ref);
  assert.equal(refused.ok, false);
  assert.equal(created.length, 0);

  const result = await loop().retryStep(api, ref, { paused: true });

  assert.deepEqual(result, { ok: true, error: null, agentId: "n1" });
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.agent, meta.paused_until], ["implementing", "n1", undefined]);
});

// A repo whose only story is todo, so a start attempt shows up as a workspace request.
function todoPhase() {
  const fx = fixture();
  writeFrontmatter(fx.story, { status: "todo", agent: null, worktree: null, step: null, workspace: null });
  const phaseFile = join(dirname(dirname(fx.story)), "phase.md");
  return { ...fx, phaseFile, ref: { repo: fx.root, initiative: "demo", phase: "1-meter" } };
}

test("a held phase starts nothing and says so; after releasePhase the next tick starts the story", async () => {
  const { phaseFile, story, ref } = todoPhase();
  const warn = mock.method(console, "warn", () => {});
  const spy = workspaceSpy();
  const initiative = loop();
  initiative.rememberHost(spy.api);

  // Holding writes `hold: true` to phase.md, and the tick leaves the ready story alone.
  const held = await initiative.holdPhase(ref);
  assert.equal(held.error, null);
  assert.equal(frontmatter(readFileSync(phaseFile, "utf8")).hold, "true");
  await initiative.tick();
  assert.equal(spy.requests.length, 0);
  assert.equal(storyMeta(story).status, "todo");

  // Holding again is refused, and the answer is the current state.
  const again = await initiative.holdPhase(ref);
  assert.match(again.error ?? "", /already held/);
  assert.equal(again.held, true);

  // Release: the hold is cleared and the same story now starts.
  const released = await initiative.releasePhase(ref);
  assert.equal(released.error, null);
  assert.equal(frontmatter(readFileSync(phaseFile, "utf8")).hold, undefined);
  await initiative.tick();
  warn.mock.restore();
  assert.equal(spy.requests.length, 1);

  // Releasing a phase that isn't held is refused with its state.
  const notHeld = await initiative.releasePhase(ref);
  assert.match(notHeld.error ?? "", /isn't held/);
  assert.equal(notHeld.held, false);
});

test("legacy hold: a phase whose every todo story has blocked_by reads as held; release clears only `hold` and names real dependencies", async () => {
  const { story, ref } = todoPhase();
  const second = join(dirname(story), "02-next.md");
  writeFileSync(second, "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const phaseDir = dirname(dirname(story));
  const initiative = loop();

  // One todo story without blocked_by: the phase isn't held.
  writeFrontmatter(story, { blocked_by: "hold" });
  assert.equal(phaseHeld(phaseDir), false);

  // Every todo story has blocked_by: the phase reads as held, with no `hold:` field in phase.md.
  writeFrontmatter(second, { blocked_by: "orchestrator loop-tree phase 1" });
  assert.equal(phaseHeld(phaseDir), true);

  // Release clears the exact `hold` value, leaves the real dependency, and says which story waits on it.
  const released = await initiative.releasePhase(ref);
  assert.equal(released.error, null);
  assert.equal(storyMeta(story).blocked_by, undefined);
  assert.equal(storyMeta(second).blocked_by, "orchestrator loop-tree phase 1");
  assert.deepEqual(released.realDependencies, [{ storyId: "S2", blockedBy: "orchestrator loop-tree phase 1" }]);

  // A trimmed `hold` counts; a phase with only a real dependency left has nothing to release.
  writeFrontmatter(story, { blocked_by: " hold " });
  assert.equal((await initiative.releasePhase(ref)).error, null);
  assert.equal(storyMeta(story).blocked_by, undefined);
  const nothing = await initiative.releasePhase(ref);
  assert.match(nothing.error ?? "", /isn't held.*S2: orchestrator loop-tree phase 1/);
  assert.equal(storyMeta(second).blocked_by, "orchestrator loop-tree phase 1");
});

test("a story with hold: true is skipped while its siblings start", async () => {
  const { story } = todoPhase();
  writeFrontmatter(story, { hold: "true" });
  writeFileSync(join(dirname(story), "02-next.md"), "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const warn = mock.method(console, "warn", () => {});
  const spy = workspaceSpy();
  const initiative = loop();
  initiative.rememberHost(spy.api);

  await initiative.tick();
  warn.mock.restore();

  // Only S2 was asked for a workspace; S1 stayed todo.
  assert.equal(spy.requests.length, 1);
  assert.equal(storyMeta(story).status, "todo");
});

test("a held phase still watches a running story's PR: it is recorded merged while the held sibling stays todo", async (t) => {
  t.after(() => ghPr(null));
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  writeFileSync(join(dirname(story), "02-next.md"), "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const phaseFile = join(dirname(dirname(story)), "phase.md");
  writeFileSync(phaseFile, "---\nphase: 1\ntitle: Meter\nhold: true\n---\n", "utf8");
  const spy = workspaceSpy();
  const initiative = loop();
  initiative.rememberHost(spy.api);

  // The PR merges while the phase is held.
  ghPr("MERGED");
  await initiative.tick();

  // The watch ran (S1 merged); the hold still kept S2 from starting.
  assert.equal(storyMeta(story).status, "merged");
  assert.equal(storyMeta(join(dirname(story), "02-next.md")).status, "todo");
  assert.equal(spy.requests.length, 0);
  assert.ok(labels);
});

test("markDiscovered and holdStory write one field on a todo story; a story that moved on is refused with its state", async () => {
  const { root, story } = todoPhase();
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  // Keep: the story stays todo and is marked seen.
  const kept = await initiative.markDiscovered(ref);
  assert.deepEqual([kept.error, kept.status], [null, "todo"]);
  assert.equal(storyMeta(story).discovered_seen, "true");

  // Hold: the story stays todo and `advance` skips it (see the held-story test).
  const held = await initiative.holdStory(ref);
  assert.deepEqual([held.error, held.status], [null, "todo"]);
  assert.equal(storyMeta(story).hold, "true");

  // The story started meanwhile: both are refused, the file is untouched, and the answer is its state.
  writeFrontmatter(story, { status: "implementing", discovered_seen: null, hold: null });
  const before = readFileSync(story, "utf8");
  const lateKeep = await initiative.markDiscovered(ref);
  const lateHold = await initiative.holdStory(ref);
  assert.match(lateKeep.error ?? "", /implementing/);
  assert.equal(lateKeep.status, "implementing");
  assert.match(lateHold.error ?? "", /implementing/);
  assert.equal(readFileSync(story, "utf8"), before);
  assert.match((await initiative.holdStory({ ...ref, storyId: "S9" })).error ?? "", /isn't on that board/);
});

test("wouldStart lists the ready stories that fit the free parallel slots, counting a legacy-held story when releasing", async () => {
  const { story, ref } = todoPhase();
  const second = join(dirname(story), "02-next.md");
  writeFileSync(second, "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const initiative = loop();

  // The default is one slot, so only the first ready story; a raised setting adds the second.
  assert.deepEqual(await initiative.wouldStart(ref), ["S1"]);
  assert.deepEqual(await initiative.wouldStart(ref, 2), ["S1", "S2"]);

  // A story already running takes a slot.
  writeFrontmatter(second, { status: "implementing" });
  assert.deepEqual(await initiative.wouldStart(ref, 2), ["S1"]);
  assert.deepEqual(await initiative.wouldStart(ref, 1), []);

  // A story held with the legacy marker would start once the phase is released; a real dependency would not.
  writeFrontmatter(second, { status: "todo", blocked_by: "hold" });
  writeFrontmatter(story, { blocked_by: "some other work" });
  assert.deepEqual(await initiative.wouldStart(ref, 2), ["S2"]);
});

test("wouldStartAll lists what a proposed parallel starts across the loop-on initiatives; a held phase adds nothing", async () => {
  const { story, phaseFile } = todoPhase();
  const second = join(dirname(story), "02-next.md");
  writeFileSync(second, "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const initiative = loop();

  assert.deepEqual(await initiative.wouldStartAll(1), ["S1"]);
  assert.deepEqual(await initiative.wouldStartAll(2), ["S1", "S2"]);

  // A held phase starts nothing at any value, and a stopped initiative is left out.
  writeFileSync(phaseFile, "---\nphase: 1\ntitle: Meter\nhold: true\n---\n", "utf8");
  assert.deepEqual(await initiative.wouldStartAll(2), []);
  writeFileSync(phaseFile, "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFrontmatter(join(dirname(dirname(dirname(dirname(story)))), "initiative.md"), { loop: "off" });
  assert.deepEqual(await initiative.wouldStartAll(2), []);
});

test("fill runs one advance per loop-on initiative: it starts a ready story at once, without a full tick", async () => {
  todoPhase();
  const warn = mock.method(console, "warn", () => {});
  const spy = workspaceSpy();
  const initiative = loop();
  initiative.rememberHost(spy.api);

  await initiative.fill();
  warn.mock.restore();
  assert.equal(spy.requests.length, 1);
});

// A story blocked at the review round limit: Review has run `round` rounds and a blocking finding is open.
function roundBlocked(extra: Record<string, unknown> = {}, reason?: string) {
  const fx = fixture("a1");
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n- [ ] blocking: handle the empty list\n- [x] blocking: fixed one\n- [ ] non-blocking: rename a helper\n",
    "utf8",
  );
  writeFrontmatter(fx.story, {
    status: "blocked",
    block_kind: "step",
    step: "review",
    round: 3,
    blocked_reason:
      reason ?? `Review still has 1 blocking finding after ${DEFAULT_LOOP_CONFIG.reviewRounds} rounds; see ## Review findings in the worktree.`,
    ...extra,
  });
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => [] },
  );
  return { ...fx, initiative, ref: { repo: fx.root, initiative: "demo", storyId: "S1" } };
}

test("grantRound refuses a story that isn't blocked at the round limit and leaves it alone", async () => {
  // Arrange: a cost-cap block, a review block for another reason, and a story that isn't blocked.
  const { host, created } = fakePaseo([]);
  const cases = [
    capBlocked("cost-cap"),
    roundBlocked({}, "Review agent ended without a verdict."),
    roundBlocked({ status: "implementing", block_kind: null, blocked_reason: null }),
  ];
  for (const fx of cases) {
    const before = readFileSync(fx.story, "utf8");
    // Act and assert: refused with an error, nothing written, no agent started.
    assert.notEqual((await fx.initiative.grantRound(host, fx.ref)).error, null);
    assert.equal(readFileSync(fx.story, "utf8"), before);
  }
  assert.equal(created.length, 0);
});

test("grantRound at the limit writes extra_rounds and starts Implement for the next round", async () => {
  // Arrange: blocked after round 3, nothing granted yet.
  const fx = roundBlocked({ round: 3 });
  const { host, created } = fakePaseo([]);

  // Act
  const result = await fx.initiative.grantRound(host, fx.ref);

  // Assert: one more round is granted, the block is gone, and Implement round 4 started.
  assert.equal(result.error, null);
  const meta = storyMeta(fx.story);
  assert.deepEqual([Number(meta.extra_rounds), meta.block_kind, meta.status === "blocked"], [1, undefined, false]);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels?.["loop-step"], "implement");
  assert.equal(created[0].labels?.["loop-round"], "4");

  // A second grant on the same story adds to what was granted.
  const again = roundBlocked({ round: 4, extra_rounds: 1 });
  await again.initiative.grantRound(fakePaseo([]).host, again.ref);
  assert.equal(Number(storyMeta(again.story).extra_rounds), 2);
});

test("grantRound leaves extra_rounds as it was when the Implement start fails, so a retry counts one round", async () => {
  // Arrange: workspace creation fails, as when Paseo is down.
  const fx = roundBlocked({ round: 3, extra_rounds: 1 });
  const { host } = fakePaseo([]);
  const failing: LoopHost = { ...host, startStepAgent: async () => { throw new Error("paseo is down"); } };

  // Act
  const result = await fx.initiative.grantRound(failing, fx.ref);

  // Assert: the error comes back, the story is still blocked, and the earlier grant is the only one counted.
  assert.equal(result.error, "paseo is down");
  const meta = storyMeta(fx.story);
  assert.deepEqual([Number(meta.extra_rounds), meta.status], [1, "blocked"]);

  // A retry with Paseo back adds exactly one.
  assert.equal((await fx.initiative.grantRound(host, fx.ref)).error, null);
  assert.equal(Number(storyMeta(fx.story).extra_rounds), 2);
});

test("capInfo and roundInfo return the facts the confirm needs, and null for an unknown story", async () => {
  // Arrange
  const capped = capBlocked("cost-cap", { cost_cap_usd: 10 });
  const rounds = roundBlocked({ round: 3, extra_rounds: 1 });

  // Assert: the story's cap and the base cap; the round, its limit with the grant, and open blocking findings.
  assert.deepEqual(await capped.initiative.capInfo(capped.ref), { capUsd: 10, baseUsd: 5 });
  assert.deepEqual(await rounds.initiative.roundInfo(rounds.ref), {
    round: 3,
    limit: DEFAULT_LOOP_CONFIG.reviewRounds + 1,
    findings: ["handle the empty list"],
  });
  assert.equal(await capped.initiative.capInfo({ ...capped.ref, storyId: "S9" }), null);
  assert.equal(await rounds.initiative.roundInfo({ ...rounds.ref, storyId: "S9" }), null);
});

// A pr-open story at PR #45 with a loop that has a host, for the button merge.
function prOpen(extra: Record<string, unknown> = {}) {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "green", ...extra });
  const initiative = loop();
  initiative.rememberHost(fakePaseo([{ id: "a1", labels: fx.labels }]).api);
  rmSync(ghCalls, { force: true });
  return { ...fx, initiative, ref: { repo: fx.root, initiative: "demo", storyId: "S1" } };
}

test("mergeStory merges the head you confirmed and records the merge and its commit", async (t) => {
  t.after(() => {
    ghPr(null);
    rmSync(ghOnMerge, { force: true });
  });
  // Arrange: green at head abc; once merged, the view says MERGED with a merge commit.
  const { story, initiative, ref } = prOpen();
  ghPr("OPEN", [passedCheck]);
  writeFileSync(
    ghOnMerge,
    JSON.stringify({ number: 45, url: "https://pr/45", state: "MERGED", headRefOid: "abc", statusCheckRollup: [], mergedAt: "2026-12-07T06:10:00Z", mergeable: "UNKNOWN", mergeCommit: { oid: "cafe01" } }),
  );

  // Act
  const result = await initiative.mergeStory(ref, "abc");

  // Assert: gh was told to match the head, and the story is merged with its commit.
  assert.deepEqual(result, { ok: true, error: null });
  assert.match(readFileSync(ghCalls, "utf8"), /pr merge 45 --merge --match-head-commit abc/);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.merged_at, meta.merge_commit], ["merged", "2026-12-07T06:10:00Z", "cafe01"]);
});

test("mergeStory refuses a head that moved since the confirm and never runs gh pr merge", async (t) => {
  t.after(() => ghPr(null));
  const { story, initiative, ref } = prOpen();
  ghPr("OPEN", [passedCheck], undefined, "def");

  const result = await initiative.mergeStory(ref, "abc");

  assert.deepEqual(result, { ok: false, error: "PR #45 has new commits; check CI again" });
  assert.doesNotMatch(readFileSync(ghCalls, "utf8"), /pr merge/);
  assert.equal(storyMeta(story).status, "pr-open");
});

test("mergeStory refuses a PR that isn't green and a story that isn't pr-open", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: checks still failing on the confirmed head.
  const failing = prOpen();
  ghPr("OPEN", [failedCheck]);
  assert.deepEqual(await failing.initiative.mergeStory(failing.ref, "abc"), { ok: false, error: "PR #45 isn't green; check CI again" });
  assert.equal(storyMeta(failing.story).status, "pr-open");
  assert.doesNotMatch(readFileSync(ghCalls, "utf8"), /pr merge/);

  // Arrange: a story that is still implementing has no PR to merge.
  const early = prOpen();
  writeFrontmatter(early.story, { status: "implementing", step: "implement", pr: null });
  ghPr("OPEN", [passedCheck]);
  const result = await early.initiative.mergeStory(early.ref, "abc");
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /S1 has no open PR/);
  assert.equal(storyMeta(early.story).status, "implementing");
});

test("mergeStory records a PR that is already merged and does not merge again", async (t) => {
  t.after(() => ghPr(null));
  const { story, initiative, ref } = prOpen();
  ghPr("MERGED", [], "2026-12-07T06:10:00Z", "abc", "MERGEABLE", "beef02");

  const result = await initiative.mergeStory(ref, "abc");

  assert.deepEqual(result, { ok: true, error: null });
  assert.doesNotMatch(readFileSync(ghCalls, "utf8"), /pr merge/);
  assert.deepEqual([storyMeta(story).status, storyMeta(story).merge_commit], ["merged", "beef02"]);
});

test("mergeInfo returns the PR, its url, head and CI for the confirm, and null for an unknown story", async (t) => {
  t.after(() => ghPr(null));
  const { initiative, ref } = prOpen();
  ghPr("OPEN", [passedCheck]);

  assert.deepEqual(await initiative.mergeInfo(ref), { pr: 45, url: "https://pr/45", headSha: "abc", ci: "green", verify: null });
  assert.equal(await initiative.mergeInfo({ ...ref, storyId: "S9" }), null);
});

// A story blocked on its PR's conflict, with a loop that has a host and a fake Paseo to watch.
function conflicted(extra: Record<string, unknown> = {}) {
  const fx = fixture("a1", "demo-app");
  writeFrontmatter(fx.story, { ...conflictBlock, ...extra });
  const paseo = fakePaseo([]);
  const initiative = loop();
  initiative.rememberHost(paseo.api);
  return { ...fx, ...paseo, initiative, ref: { repo: fx.root, initiative: "demo", storyId: "S1" } };
}

test("fixConflicts starts one conflict-fixer agent in the story workspace and records it", async () => {
  // Arrange
  const { story, initiative, ref, api, created, labels } = conflicted();

  // Act
  const result = await initiative.fixConflicts(api, ref);

  // Assert: one agent, in the story's workspace, with the Fix CI model and the conflict-fixer labels.
  assert.deepEqual(result, { agentId: "n1", error: null });
  assert.equal(created.length, 1);
  assert.equal(created[0].workspace, "ws1");
  assert.equal(created[0].config?.provider, FALLBACK_AGENT_CONFIG.provider);
  assert.deepEqual(created[0].labels, {
    kind: "conflict-fixer",
    "loop-repo": labels["loop-repo"],
    "loop-initiative": "demo",
    "loop-phase": "1-meter",
    "loop-story": "S1",
  });
  // The prompt names the branch and the base (origin/ removed), the tests, the commit and the push.
  const prompt = created[0].prompt ?? "";
  assert.match(prompt, /feature\/s1/);
  assert.match(prompt, /merge origin\/main/i);
  assert.match(prompt, /\.harness\/bin\/brief npm test/);
  assert.match(prompt, /commit/i);
  assert.match(prompt, /push/i);
  assert.equal(storyMeta(story).conflict_fixer, "n1");
  assert.equal(storyMeta(story).status, "blocked");
});

test("fixConflicts refuses a second fixer while the first is running, then starts a new one once it ended", async () => {
  // Arrange
  const { initiative, ref, api, created, live } = conflicted();
  await initiative.fixConflicts(api, ref);
  live[0].status = "running";

  // Act
  const second = await initiative.fixConflicts(api, ref);

  // Assert: refused, and no second agent started.
  assert.equal(second.error, "A conflict fixer is already running");
  assert.equal(created.length, 1);

  // Act: the first one ends.
  live[0].status = "idle";
  const third = await initiative.fixConflicts(api, ref);

  // Assert
  assert.deepEqual(third, { agentId: "n2", error: null });
  assert.equal(created.length, 2);
});

test("fixConflicts refuses a story that isn't blocked on a conflict, and an adopted story", async () => {
  // Arrange: blocked on its PR for another reason, a pr-open story, and a story a factory slice owns.
  const closed = conflicted({ blocked_reason: "PR #45 was closed without merging." });
  const open = conflicted({ status: "pr-open", block_kind: null, blocked_reason: null });
  const owned = conflicted();
  const adopting = adoptingLoop(owned.story);
  adopting.rememberHost(owned.api);

  // Assert: each is refused and starts nothing.
  for (const fx of [closed, open]) {
    const result = await fx.initiative.fixConflicts(fx.api, fx.ref);
    assert.deepEqual([result.agentId, result.error], [null, `${fx.ref.storyId} isn't blocked on a PR conflict.`]);
    assert.equal(fx.created.length, 0);
  }
  const refused = await adopting.fixConflicts(owned.api, owned.ref);
  assert.match(refused.error ?? "", /belongs to a factory slice/);
  assert.equal(owned.created.length, 0);
});

test("reopening a conflict-blocked story whose PR no longer conflicts clears conflict_fixer", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: a fixer was started and has pushed; the PR no longer conflicts.
  const { story, initiative, ref, api } = conflicted();
  await initiative.fixConflicts(api, ref);
  assert.equal(storyMeta(story).conflict_fixer, "n1");
  ghPr("OPEN", [passedCheck]);

  // Act
  await initiative.tick();

  // Assert
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.conflict_fixer], ["pr-open", undefined]);
});

test("fixConflicts starts the helper on the Fix CI step's profile, not another step's", async () => {
  // Arrange: only the fix phase has a profile (grok); every other step falls back to claude.
  const { story, ref, api, created } = conflicted();
  api.readRunnerProfiles = async () =>
    ({ daemon: { agentProfiles: [grokProfile] } }) as unknown as Awaited<ReturnType<LoopHost["readRunnerProfiles"]>>;
  const fixPhase = DEFAULT_PHASES.map((phase) => (phase.id === STEP_PHASES.fix ? { ...phase, profile: "grok" } : phase));
  const initiative = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => ({ provider: "claude" }), async () => ({ phases: fixPhase, sources: [] }));
  initiative.rememberHost(api);

  // Act
  const result = await initiative.fixConflicts(api, ref);

  // Assert
  assert.equal(result.error, null);
  assert.equal(created[0].config?.provider, "cursor/grok-4.7");
  assert.equal(storyMeta(story).conflict_fixer, "n1");
});

test("a conflict fixer's turn ending clears conflict_fixer and keeps the block, however it ended", async (t) => {
  t.after(() => ghPr(null));
  for (const kind of ["completed", "failed", "canceled"]) {
    // Arrange: a fixer was started; the PR still conflicts.
    const { story, initiative, ref, api } = conflicted();
    await initiative.fixConflicts(api, ref);
    assert.equal(storyMeta(story).conflict_fixer, "n1");

    // Act
    await initiative.onTurnEnded(api, { agentId: "n1", outcome: { kind } } as unknown as Parameters<typeof initiative.onTurnEnded>[1]);

    // Assert: still blocked on the conflict, but Fix conflicts is offered again.
    const meta = storyMeta(story);
    assert.deepEqual([kind, meta.status, meta.block_kind, meta.conflict_fixer], [kind, "blocked", "pr", undefined]);
  }
});

test("mergeStory refuses a story a factory slice has adopted", async (t) => {
  t.after(() => ghPr(null));
  const { story, ref } = prOpen();
  ghPr("OPEN", [passedCheck]);
  const adopting = adoptingLoop(story);

  const result = await adopting.mergeStory(ref, "abc");

  assert.deepEqual(result, { ok: false, error: "S1 belongs to a factory slice." });
  assert.equal(existsSync(ghCalls) ? readFileSync(ghCalls, "utf8") : "", "");
});

test("mergeStory refuses without a Paseo host and merges nothing", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: a loop that never saw a host.
  const { story, ref } = prOpen();
  const hostless = loop();
  ghPr("OPEN", [passedCheck]);

  // Act
  const result = await hostless.mergeStory(ref, "abc");

  // Assert
  assert.deepEqual(result, { ok: false, error: "The loop isn't connected to Paseo." });
  assert.equal(storyMeta(story).status, "pr-open");
});

// What the loop wrote to the story's initiative: the plain-words lines, oldest first.
const loopLines = (story: string) =>
  readActivity([activityFile(dirname(dirname(dirname(dirname(story)))))], { who: "loop" })
    .reverse()
    .map((entry) => entry.text);

test("starting a story writes a Loop started line and a step-started line to its initiative's activity", async () => {
  // Arrange + Act: a todo story started by the loop.
  const { story } = await startNewStory();

  // Assert: both lines name the story.
  const lines = loopLines(story);
  assert.ok(lines.includes("Loop started S1"), lines.join(" | "));
  assert.ok(lines.some((line) => /^Plan started S1/.test(line)), lines.join(" | "));
});

test("blocking a story as stuck writes one Loop blocked line with the kind", async () => {
  // Arrange: a story already nudged, so the next stuck turn end blocks it.
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 3, cause_tally: "idle:2" });
  const { api } = fakePaseo([{ id: "a1", labels }]);

  // Act
  await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));

  // Assert
  assert.equal(storyMeta(story).status, "blocked");
  assert.deepEqual(loopLines(story), ["Loop is giving up on S1 (idle)", "Loop blocked S1 (stuck)"]);
});

test("a usage pause and its resume each write one line", async () => {
  // Arrange: a turn that hit the usage limit.
  const { root, story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  // Act: pause, then let the reset pass and resume.
  await initiative.onTurnEnded(api, ended("a1", { kind: "failed", error: { message: limitMessage(new Date(Date.now() + 3_600_000)) } }));
  assert.equal(loopLines(story).length, 1, "one line for the pause");
  assert.match(loopLines(story)[0], /^Loop paused S1/);
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 60_000).toISOString() });
  await initiative.clearPause({ repo: root, initiative: "demo", storyId: "S1" });

  // Assert
  const lines = loopLines(story);
  assert.equal(lines.length, 2, lines.join(" | "));
  assert.equal(lines[1], "Loop resumed S1");
});

test("opening a PR writes a Loop opened PR line", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: a reviewed story whose branch has a commit over main; GitHub already knows the branch's PR (#45).
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "review" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  git("commit", "-q", "--allow-empty", "-m", "work");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  ghPr("OPEN");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);

  // Act
  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }));

  // Assert
  assert.equal(storyMeta(fx.story).status, "pr-open");
  assert.ok(loopLines(fx.story).includes("Loop opened PR #45 for S1"), loopLines(fx.story).join(" | "));
});

test("an auto-merge writes a Loop auto-merged line, and the merge it leads to writes a merged line", async (t) => {
  t.after(() => {
    ghPr(null);
    rmSync(ghOnMerge, { force: true });
  });
  // Arrange: a green open PR with autoMerge on; once merged, the view says MERGED.
  const { story, worktree, initiative } = prOpen();
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge: true }));
  ghPr("OPEN", [passedCheck]);
  writeFileSync(
    ghOnMerge,
    JSON.stringify({ number: 45, url: "https://pr/45", state: "MERGED", headRefOid: "abc", statusCheckRollup: [], mergedAt: "2026-12-07T06:10:00Z", mergeable: "UNKNOWN", mergeCommit: { oid: "cafe01" } }),
  );

  // Act: one tick merges; the next sees the merge and records it.
  await initiative.tick();
  assert.deepEqual(loopLines(story), ["Loop auto-merged PR #45"]);
  await initiative.tick();

  // Assert
  assert.equal(storyMeta(story).status, "merged");
  assert.deepEqual(loopLines(story), ["Loop auto-merged PR #45", "S1 merged (PR #45)"]);
});

test("Retry on a cost-cap block writes a line saying the loop raised the cap", async () => {
  // Arrange: blocked on a $5 cap.
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 });
  const { api } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);

  // Act
  await fx.initiative.retryStep(api, fx.ref);

  // Assert: base $5 plus $5.
  assert.ok(loopLines(fx.story).includes("Loop raised S1's cap to $10 before retrying"), loopLines(fx.story).join(" | "));
});

test("Retry with a cap a person typed writes a You line, not a Loop line", async () => {
  // Arrange
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 });
  const { api } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);

  // Act
  await fx.initiative.retryStep(api, fx.ref, { capUsd: 12 });

  // Assert
  assert.deepEqual(loopLines(fx.story).filter((l) => /cap/.test(l)), []);
  const lines = readActivity([activityFile(dirname(dirname(dirname(dirname(fx.story)))))], { who: "you" });
  assert.ok(lines.some((l) => l.who === "you" && l.text === "You raised S1's cap to $12 before retrying"), JSON.stringify(lines));
});

test("a stalled story waiting on its advisor is not nudged, while the same story without one is", async () => {
  // Arrange: two identical stalled stories; only the first has an advisor running
  const stall = "It ended its turn without writing the step's marker.";
  const advised = fixture("a1");
  writeFrontmatter(advised.story, { stalled: stall, advisor_agent: "adv1", advised_at: new Date().toISOString() });
  const advisedHost = fakePaseo([{ id: "a1", labels: advised.labels }, { id: "adv1", labels: { ...advised.labels, "loop-step": "advisor" } }]);
  // Act
  const first = loop();
  first.rememberHost(advisedHost.api);
  await first.tick();
  // The registry holds one repo at a time, so the plain story is set up after the first tick
  const plain = fixture("a1");
  writeFrontmatter(plain.story, { stalled: stall });
  const plainHost = fakePaseo([{ id: "a1", labels: plain.labels }]);
  const second = loop();
  second.rememberHost(plainHost.api);
  await second.tick();

  // Assert: the stalled story is nudged without an advisor and left alone with one
  assert.equal(plainHost.sent.length, 1);
  assert.deepEqual(advisedHost.sent, []);
  assert.equal(storyMeta(advised.story).stalled, stall);
  assert.equal(storyMeta(advised.story).advisor_agent, "adv1");
});
