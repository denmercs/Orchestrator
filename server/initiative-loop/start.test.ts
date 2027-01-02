import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { DEFAULT_PHASES } from "../../shared/pipeline";
import { frontmatter, writeFrontmatter } from "../harness-layout";
import { home, ghPr, createLoop, initiativeLoopsFile, RESUME_LINE, phaseHeld, createInitiativeLoop, fixture, fakePaseo, noExtras, loop, storyMeta, tddSource, planDone, claudeAt, startNewStory, grokProfile, adoptingLoop } from "../../test-support/initiative-loop-fixtures";

const cursorAt = (usedPct: number, resetsAt = new Date(Date.now() + 3_600_000)) => [
  { providerId: "cursor", status: "available", planLabel: "Pro", windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: resetsAt.toISOString() }] },
];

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
