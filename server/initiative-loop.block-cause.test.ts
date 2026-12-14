import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost, type FakeAgent } from "../test-support/fake-loop-host";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { RESUME_LINE, block, blockOnGuardrail, gaveUp } from "./initiative-loop/common";
import { nudgePrompt } from "./story-steps";

// A home folder of this run's own, so the loop's registry never touches the real one.
const home = mkdtempSync(join(tmpdir(), "loop-cause-home-"));
process.env.HOME = home;
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");
const registry = initiativeLoopsFile(home);

// A repo with one story mid-Implement in a worktree, and the labels of its agent.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "loop-cause-"));
  const worktree = join(root, "wt");
  const phase = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  writeFileSync(join(root, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(story, `---\nid: S1\ntitle: Demo story\nstatus: implementing\nstep: implement\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: a1\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-running\n", "utf8");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "implement", "loop-round": "1" };
  return { root, story, labels };
}

const loop = () => createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), undefined, undefined, undefined, undefined, undefined, undefined, registry);
const storyMeta = (file: string) => frontmatter(readFileSync(file, "utf8"));

async function blockAtRetryLimit(agent: Partial<FakeAgent>, tally: string, fields: Record<string, string> = {}) {
  const { story, labels } = fixture();
  writeFrontmatter(story, { cause_tally: tally, ...fields });
  const initiative = loop();
  initiative.rememberHost(fakeLoopHost([{ id: "a1", labels, ...agent } as FakeAgent]).host);
  await initiative.tick();
  return storyMeta(story);
}

test("a dead session whose last error is a provider overload blocks at the retry limit with the provider-error cause", async () => {
  // Arrange, Act
  const meta = await blockAtRetryLimit({ status: "error", lastError: "API Error: 529 overloaded" }, "provider-error:2");

  // Assert
  assert.equal(meta.block_kind, "step");
  assert.equal(meta.block_cause, "provider-error");
});

test("a dead session with an unrecognised error blocks at the retry limit with the session-died cause", async () => {
  // Arrange, Act
  const meta = await blockAtRetryLimit({ status: "error", lastError: "provider crashed" }, "session-died:2");

  // Assert
  assert.equal(meta.block_cause, "session-died");
});

test("a live session that stalled blocks at the retry limit with the idle cause", async () => {
  // Arrange, Act
  const meta = await blockAtRetryLimit({}, "idle:2", { stalled: "Its last turn failed: rate limited" });

  // Assert
  assert.equal(meta.block_kind, "step");
  assert.equal(meta.block_cause, "idle");
});

test("pausing a stuck story replaces its stuck cause with paused", async () => {
  // Arrange
  const { root, story } = fixture();
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "stuck", block_cause: "same-test-failing", blocked_reason: "Going in circles." });

  // Act
  const result = await loop().pauseStory({ repo: root, initiative: "demo", storyId: "S1" });

  // Assert
  assert.equal(result.error, null);
  assert.equal(storyMeta(story).block_kind, "manager-pause");
  assert.equal(storyMeta(story).block_cause, "paused");
});

test("a stalled turn that failed on a provider overload waits out its backoff, then nudges once without a second count", async () => {
  // Arrange: the turn end stored the overload as the stall's cause
  const { story, labels } = fixture();
  writeFrontmatter(story, { stalled: "Its last turn failed: API Error: 529 overloaded", stalled_cause: "provider-error" });
  const { host, sent } = fakeLoopHost([{ id: "a1", labels } as FakeAgent]);
  const initiative = loop();
  initiative.rememberHost(host);

  // Act: the first tick counts the overload and starts the backoff
  await initiative.tick();
  await initiative.tick();

  // Assert: counted once, nothing sent while the backoff runs
  assert.equal(storyMeta(story).cause_tally, "provider-error:1");
  assert.ok(Date.parse(storyMeta(story).backoff_until ?? "") > Date.now());
  assert.deepEqual(sent, []);

  // Act: the backoff runs out
  writeFrontmatter(story, { backoff_until: new Date(Date.now() - 1000).toISOString() });
  await initiative.tick();

  // Assert: one nudge into the live session, the tally unchanged, the stall cleared
  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("Its last turn failed: API Error: 529 overloaded") }]);
  assert.equal(storyMeta(story).cause_tally, "provider-error:1");
  assert.equal(storyMeta(story).backoff_until, undefined);
  assert.equal(storyMeta(story).stalled, undefined);
});

test("gaveUp is true for a session or idle step block and for an older build's retry-limit block, false for the rest", () => {
  // Arrange, Act
  const verdicts = ([
    { block_kind: "step", block_cause: "session-died" },
    { block_kind: "step", block_cause: "idle" },
    { block_kind: "retry-limit" },
    { block_kind: "step", block_cause: "guardrail" },
    { block_kind: "stuck", block_cause: "idle" },
    { block_kind: "pr", block_cause: "session-died" },
  ] as Record<string, string>[]).map(gaveUp);

  // Assert: the legacy kind on disk still counts; a stuck or PR block does not
  assert.deepEqual(verdicts, [true, true, true, false, false, false]);
});

test("a live session whose turn failed with a full context gets a new session that resumes from state.md", async () => {
  // Arrange: the turn end stored the context error as the stall's cause; the old session is still open
  const { story, labels } = fixture();
  writeFrontmatter(story, { stalled: "Its last turn failed: prompt is too long", stalled_cause: "context-full" });
  const { host, sent, created } = fakeLoopHost([{ id: "a1", labels } as FakeAgent]);
  const initiative = loop();
  initiative.rememberHost(host);

  // Act
  await initiative.tick();

  // Assert: nothing is nudged into the full context; a new agent starts and its prompt ends with the resume line
  assert.deepEqual(sent, []);
  assert.equal(created.length, 1);
  assert.ok(created[0].prompt?.endsWith(`\n\n${RESUME_LINE}`));
  assert.equal(storyMeta(story).cause_tally, "context-full:1");
  assert.equal(storyMeta(story).agent, "n1");
});

test("a step that starts during a provider-error backoff starts with no backoff or stall cause", async () => {
  // Arrange: the old step is backing off, then writes its marker
  const { root, story, labels } = fixture();
  writeFrontmatter(story, { stalled: "Its last turn failed: API Error: 529 overloaded", stalled_cause: "provider-error", backoff_until: new Date(Date.now() + 300_000).toISOString(), cause_tally: "provider-error:1" });
  const worktree = storyMeta(story).worktree as string;
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\nShip it\n", "utf8");
  const { host } = fakeLoopHost([{ id: "a1", labels } as FakeAgent]);
  const initiative = loop();
  initiative.rememberHost(host);

  // Act
  await initiative.tick();

  // Assert: the next step is under way and carries nothing from the old one
  const meta = storyMeta(story);
  assert.notEqual(meta.step, "implement");
  assert.deepEqual([meta.backoff_until, meta.stalled_cause, meta.cause_tally], [undefined, undefined, undefined]);
  void root;
});

test("blockOnGuardrail blocks with cause guardrail and alert guardrail; the existing repo-setup guardrail blocks carry no alert", () => {
  // Arrange: two copies of a story, one for the new hook and one for a repo-setup block
  const { story: hooked } = fixture();
  const { story: setup } = fixture();
  const read = (path: string) => readStoryFiles(dirname(dirname(path)))[0];

  // Act
  blockOnGuardrail(read(hooked), "data-classification", "Restricted data would reach an external model");
  block(read(setup), "The second Review can't restart: this repo no longer has a secondReview block.", "guardrail", "step");

  // Assert: only the org-rule hook marks the story to alert; both are guardrail blocks
  const [rule, repo] = [hooked, setup].map((path) => frontmatter(readFileSync(path, "utf8")));
  assert.deepEqual([rule.status, rule.block_cause, rule.alert], ["blocked", "guardrail", "guardrail"]);
  assert.match(rule.blocked_reason ?? "", /data-classification/);
  assert.match(rule.blocked_reason ?? "", /Restricted data would reach an external model/);
  assert.deepEqual([repo.status, repo.block_cause, repo.alert], ["blocked", "guardrail", undefined]);
});

test("a block without alert on a story that once had one clears the old alert, so the later block sends nothing", () => {
  // Arrange: a story that escalated with an alert, was retried, and now blocks on CI
  const { story } = fixture();
  const read = () => readStoryFiles(dirname(dirname(story)))[0];
  block(read(), "Gave up after 2 retries.", "session-died", "step", true, undefined, "session-died");
  assert.equal(storyMeta(story).alert, "session-died");

  // Act
  block(read(), "CI failed on the PR.", "ci", "ci");

  // Assert: still blocked, with the new cause and no alert left to phone the person about
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.block_cause, meta.alert], ["blocked", "ci", undefined]);
});

test("a tick hands the alerts pass every story, with the story's Control Room link built from repo, initiative and id", async () => {
  // Arrange: a story blocked with an alert, and a loop with a fake alerts dep
  const { story, root } = fixture();
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "step", block_cause: "session-died", alert: "session-died", blocked_at: "t1", blocked_reason: "Gave up" });
  const passes: { slug: string; stories: { id: string; meta: Record<string, string> }[]; link: string }[] = [];
  const alerts = {
    schedule: (targets: { slug: string; stories: { id: string; meta: Record<string, string> }[]; link: (s: { id: string }) => string }[]) => {
      for (const target of targets) passes.push({ slug: target.slug, stories: target.stories, link: target.link(target.stories[0]) });
      return Promise.resolve();
    },
  };
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    undefined, undefined, undefined, undefined, undefined, undefined, registry, undefined, undefined, undefined,
    { alerts: alerts as never, link: (repo, slug, id) => `link:${repo}|${slug}|${id}` },
  );
  initiative.rememberHost(fakeLoopHost([]).host);

  // Act
  await initiative.tick();

  // Assert
  const demo = passes.find((pass) => pass.slug === "demo" && pass.stories.some((s) => s.id === "S1"));
  assert.ok(demo, "the alerts pass got the demo initiative");
  assert.equal(demo.stories.find((s) => s.id === "S1")?.meta.alert, "session-died");
  assert.equal(demo.link, `link:${root}|demo|S1`);
});

test("a tick hands the alerts pass a phase whose acceptance is blocked, and none for a phase that is not", async () => {
  // Arrange: one phase blocked by an unreadable acceptance reply, a second phase not blocked
  const { story } = fixture();
  const phases = dirname(dirname(dirname(story)));
  writeFrontmatter(join(phases, "1-meter", "phase.md"), { acceptance: "blocked", block_cause: "bad-output", blocked_at: "t1" });
  mkdirSync(join(phases, "2-other", "stories"), { recursive: true });
  writeFileSync(join(phases, "2-other", "phase.md"), "---\nphase: 2\nacceptance: pass\n---\n", "utf8");
  const seen: { id: string; path: string; alert?: string }[] = [];
  const alerts = {
    schedule: (targets: { slug: string; stories: { id: string; path: string; meta: Record<string, string> }[] }[]) => {
      for (const target of targets) if (target.slug === "demo") for (const s of target.stories) if (s.path.endsWith("phase.md")) seen.push({ id: s.id, path: s.path, alert: s.meta.alert });
      return Promise.resolve();
    },
  };
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    undefined, undefined, undefined, undefined, undefined, undefined, registry, undefined, undefined, undefined,
    { alerts: alerts as never, link: () => "" },
  );
  initiative.rememberHost(fakeLoopHost([]).host);

  // Act
  await initiative.tick();

  // Assert: the blocked phase is a target (without it the person is never told); the passed phase is not
  assert.deepEqual(seen, [{ id: "Phase 1", path: join(phases, "1-meter", "phase.md"), alert: "bad-output" }]);
});

test("a tick hands the alerts pass the swept repos' breach producer, which asks alerts.targets for each repo", async () => {
  // Arrange: a loop whose alerts dep records the producer and whose targets read yields one event per repo
  const { root } = fixture();
  let producer: (() => Promise<{ key: string }[]>) | undefined;
  const alerts = { schedule: (_targets: unknown, breaches?: () => Promise<{ key: string }[]>) => { producer = breaches; return Promise.resolve(); } };
  const asked: string[] = [];
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    undefined, undefined, undefined, undefined, undefined, undefined, registry, undefined, undefined, undefined,
    { alerts: alerts as never, link: () => "", targets: async (repo: string) => { asked.push(repo); return [{ key: `breach:${repo}` }] as never; } },
  );
  initiative.rememberHost(fakeLoopHost([]).host);

  // Act
  await initiative.tick();
  const events = await producer?.();

  // Assert
  assert.ok(producer, "schedule got a breach producer");
  assert.deepEqual(asked, [root], "targets was asked once for the swept repo");
  assert.ok(events?.some((event) => event.key === `breach:${root}`));
});
