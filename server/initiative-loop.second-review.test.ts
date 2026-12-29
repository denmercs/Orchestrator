import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { nodeStub } from "../test-support/platform.mjs";
import { activityFile, readActivity } from "./activity-log";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";

// A home folder of this run's own, so nothing touches the real one.
const home = mkdtempSync(join(tmpdir(), "loop-second-home-"));
process.env.HOME = home;
// gh answers `pr view` with whatever ghReply holds, and fails when it is absent.
const ghReply = join(home, "gh-reply.json");
const ghCalls = join(home, "gh-calls.txt");
process.env.GH_BIN = nodeStub(home, "gh.mjs", `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(ghCalls)}, process.argv.slice(2).join(" ") + "\\n");
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
if (process.argv.includes("merge")) process.exit(0);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`);
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");
const { createContext } = await import("./initiative-loop/context");
const { startStep } = await import("./initiative-loop/steps");

const profiles = [
  { id: "p-opus", name: "Business - Opus", provider: "cursor", model: "claude-opus-5-5", thinkingOptionId: "high" },
];

// A git worktree with one story in review; the fake host knows one second-review profile.
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-second-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  const dir = join(root, ".harness", "initiatives", "demo");
  const phaseDir = join(dir, "phases", "1-meter");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(dir, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(
    join(phaseDir, "stories", "01-story.md"),
    `---\nid: S1\ntitle: Add search\nstatus: implementing\nworkspace: ws1\nworktree: ${root.replaceAll("\\", "/")}\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  const fake = fakeLoopHost([]);
  fake.host.readRunnerProfiles = async () => ({ requestId: "fake", config: { daemon: { agentProfiles: profiles } } }) as never;
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => "dm",
    readAdopted: () => new Set<string>(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
  });
  const init = { root, slug: "demo", dir };
  const story = readStoryFiles(phaseDir)[0]!;
  // Re-reads the story file each time, so frontmatter a test writes (second_review) reaches the step.
  const start = (extra: Parameters<typeof startStep>[8]) =>
    startStep(ctx, fake.host, DEFAULT_LOOP_CONFIG, init, phaseDir, readStoryFiles(phaseDir)[0]!, "review", 1, extra);
  return { fake, start, story: story.path, root };
}

test("a second Review starts on the profile's config, labelled loop-second, and records second_review", async () => {
  // Arrange
  const { fake, start, story } = await fixture();

  // Act: the first Review, then the second one on the same round.
  await start({});
  const second = await start({ second: { profile: "p-opus", paths: ["server/loop.ts"] } });

  // Assert: both started (distinct keys), the second on the profile with its own label, title and frontmatter.
  assert.ok(second, "the second Review started alongside the first");
  assert.equal(fake.created.length, 2);
  const [first, extra] = fake.created;
  assert.equal(first!.labels["loop-second"], undefined);
  assert.equal(extra!.labels["loop-second"], "1");
  assert.equal(extra!.config?.provider, "cursor/claude-opus-5-5");
  assert.equal(extra!.config?.thinkingOptionId, "high");
  assert.match(extra!.title, /^🔁 S1 · Second review · Business - Opus/);
  assert.match(extra!.prompt ?? "", /second reviewer/);
  const meta = frontmatter(readFileSync(story, "utf8"));
  assert.equal(meta.second_review, "Business - Opus");
});

test("a second Review restarted without extra.second (dead session, Retry) still runs on the profile", async () => {
  // Arrange: the story is mid second Review, and the repo still has its secondReview block.
  const { fake, start, story, root } = await fixture();
  mkdirSync(join(root, ".orchestrator"), { recursive: true });
  writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["server/**"], profile: "p-opus" } }), "utf8");
  writeFrontmatter(story, { second_review: "Business - Opus", review_model: "cursor/grok-4.7" });

  // Act: the supervisor relaunches the Review the plain way.
  await start({ attempt: 1 });

  // Assert: still the second reviewer, and the first Review's model is not overwritten.
  const [created] = fake.created;
  assert.equal(created!.labels["loop-second"], "1");
  assert.equal(created!.config?.provider, "cursor/claude-opus-5-5");
  assert.match(created!.prompt ?? "", /second reviewer/);
  assert.equal(frontmatter(readFileSync(story, "utf8")).review_model, "cursor/grok-4.7");
});

test("a second Review can't restart once the repo has dropped its secondReview block: the story blocks", async () => {
  const { fake, start, story } = await fixture();
  writeFrontmatter(story, { second_review: "Business - Opus" });

  const started = await start({ attempt: 1 });

  assert.equal(started, null);
  assert.equal(fake.created.length, 0);
  assert.equal(frontmatter(readFileSync(story, "utf8")).status, "blocked");
});

test("a first Review records the model it ran on as review_model and no second_review", async () => {
  const { fake, start, story } = await fixture();

  await start({});

  const meta = frontmatter(readFileSync(story, "utf8"));
  assert.equal(meta.review_model, fake.created[0]!.config?.provider);
  assert.ok(meta.review_model);
  assert.equal(meta.second_review ?? "", "");
});

// ---- The review handler: the second Review after a clear first Review. ----

const REPO_BLOCK = { paths: ["server/**"], profile: "p-opus" };
const completed = { outcome: { kind: "completed" } };
const checklist = (items: string) => `# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n${items}\n`;
const CLEAR = "- [x] blocking: a.ts:1 — off by one — use <=";
const openPr = () =>
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid: "abc", statusCheckRollup: [], mergeable: "MERGEABLE" }), "utf8");

// A story at the end of a Review with one commit on its branch over origin/main. `changed` are the committed files,
// `meta` extra story frontmatter (`review_model`, `second_review`, ...), `state` the Review's state.md.
function reviewEnded(opts: { changed: string[]; block?: { paths: string[]; profile: string }; meta?: Record<string, string | number>; state?: string; agent?: string; labels?: Record<string, string> }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-second-h-")));
  const worktree = join(root, "wt");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo" }));
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const bare = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git("remote", "add", "origin", bare);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  for (const file of opts.changed) {
    mkdirSync(dirname(join(worktree, file)), { recursive: true });
    writeFileSync(join(worktree, file), "export const x = 1;\n", "utf8");
  }
  git("add", "-A");
  git("commit", "-q", "-m", "work");
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: opts.block ?? REPO_BLOCK }), "utf8");
  const agent = opts.agent ?? "a1";
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(story, `---\nid: S1\ntitle: Demo story\nstatus: reviewing\nstep: review\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree.replaceAll("\\", "/")}\nagent: ${agent}\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  writeFrontmatter(story, { review_model: "cursor/grok-4.7", ...opts.meta });
  writeFileSync(join(worktree, ".harness", "state.md"), opts.state ?? checklist(CLEAR), "utf8");
  const registry = initiativeLoopsFile(home);
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = {
    kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter",
    "loop-story": "S1", "loop-step": "review", "loop-round": "1", ...opts.labels,
  };
  const fake = fakeLoopHost([{ id: agent, labels }]);
  fake.host.listProjects = async () => [];
  fake.host.readRunnerProfiles = async () => ({ requestId: "fake", config: { daemon: { agentProfiles: profiles } } }) as never;
  const loop = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), async () => "dm", undefined, undefined, undefined, undefined, undefined, registry);
  const meta = () => frontmatter(readFileSync(story, "utf8"));
  const activity = () => readActivity([activityFile(init)]).map((entry) => entry.text);
  const turnEnd = (id: string) => loop.onTurnEnded(fake.host, { agentId: id, ...completed } as never);
  return { fake, loop, meta, activity, git, worktree, story, turnEnd, end: () => turnEnd(agent) };
}

test("a clear Review whose diff misses the secondReview paths opens the PR as before, no second Review", async () => {
  openPr();
  const fx = reviewEnded({ changed: ["docs/notes.md"] });

  await fx.end();

  assert.equal(fx.meta().status, "pr-open");
  assert.equal(fx.fake.created.length, 0);
});

test("a clear Review whose diff matches starts the second Review on the profile and waits", async () => {
  const fx = reviewEnded({ changed: ["server/loop.ts"] });

  await fx.end();

  assert.equal(fx.fake.created.length, 1);
  const [second] = fx.fake.created;
  assert.equal(second!.labels["loop-step"], "review");
  assert.equal(second!.labels["loop-second"], "1");
  assert.equal(second!.config?.provider, "cursor/claude-opus-5-5");
  assert.match(second!.prompt ?? "", /server\/loop\.ts/);
  // The handler stays: the story is still in Review, waiting on the second one.
  assert.equal(fx.meta().status, "reviewing");
  assert.equal(fx.meta().second_review, "Business - Opus");
  assert.ok(fx.activity().some((text) => text === "Second review · Business - Opus started S1"), fx.activity().join("\n"));
});

test("a clear Review that can't list the changed files blocks instead of passing with one Review", async () => {
  const fx = reviewEnded({ changed: ["server/loop.ts"] });
  writeFrontmatter(fx.story, { base: "origin/no-such-branch" });

  await fx.end();

  assert.equal(fx.meta().status, "blocked");
  assert.match(fx.meta().blocked_reason ?? "", /^secondReview: couldn't list the changed files/);
  assert.equal(fx.fake.created.length, 0);
});

test("a clear Review whose diff misses the paths never reads the host's profiles", async () => {
  openPr();
  const fx = reviewEnded({ changed: ["docs/notes.md"] });
  let reads = 0;
  fx.fake.host.readRunnerProfiles = async () => {
    reads++;
    return { requestId: "fake", config: { daemon: { agentProfiles: profiles } } } as never;
  };

  await fx.end();

  assert.equal(fx.meta().status, "pr-open");
  assert.equal(reads, 0);
});

test("the same model as the first Review skips the second, records why, and opens the PR", async () => {
  openPr();
  const fx = reviewEnded({ changed: ["server/loop.ts"], meta: { review_model: "cursor/claude-opus-5-5" } });

  await fx.end();

  assert.equal(fx.fake.created.length, 0);
  assert.equal(fx.meta().second_review_skipped, "same model as Review (claude-opus-5-5)");
  assert.equal(fx.meta().status, "pr-open");
});

test("the same family on a different model still runs, with a warning in the activity log", async () => {
  const fx = reviewEnded({ changed: ["server/loop.ts"], meta: { review_model: "cursor/claude-sonnet-4-5" } });

  await fx.end();

  assert.equal(fx.fake.created.length, 1);
  assert.equal(fx.fake.created[0]!.labels["loop-second"], "1");
  assert.ok(fx.activity().some((text) => /same model family/.test(text)), fx.activity().join("\n"));
});

test("a secondReview profile this host doesn't have blocks the story with the exact reason", async () => {
  const fx = reviewEnded({ changed: ["server/loop.ts"], block: { paths: ["server/**"], profile: "ghost" } });

  await fx.end();

  assert.equal(fx.meta().status, "blocked");
  assert.equal(fx.meta().blocked_reason, "secondReview.profile ghost isn't set up on this host");
  assert.equal(fx.fake.created.length, 0);
});

test("a clear second Review records the HEAD it passed and its profile, clears second_review, and opens the PR", async () => {
  openPr();
  const fx = reviewEnded({
    changed: ["server/loop.ts"],
    agent: "a2",
    meta: { second_review: "Business - Opus" },
    labels: { "loop-second": "1" },
  });
  // The PR step later commits stray files, so the HEAD the second Review judged is the one before the turn ends.
  const reviewed = fx.git("rev-parse", "HEAD");

  await fx.end();

  const meta = fx.meta();
  assert.equal(meta.second_review_sha, reviewed);
  assert.equal(meta.second_review_profile, "Business - Opus");
  assert.ok(!meta.second_review);
  assert.equal(meta.status, "pr-open");
  assert.equal(fx.fake.created.length, 0);
});

test("second Review findings send the story to Implement round+1, then the first Review, then the second again", async () => {
  // Arrange: the second Review ended with an open blocking finding.
  const fx = reviewEnded({
    changed: ["server/loop.ts"],
    agent: "a2",
    meta: { second_review: "Business - Opus" },
    labels: { "loop-second": "1" },
    state: checklist("- [ ] blocking: server/loop.ts:1 — leaks — fix it"),
  });

  // Act 1: the turn ends.
  await fx.end();

  // Assert: Implement round 2, and second_review is cleared.
  const steps = () => fx.fake.created.map((a) => [a.labels["loop-step"], a.labels["loop-round"], a.labels["loop-second"]]);
  assert.deepEqual(steps(), [["implement", "2", undefined]]);
  assert.ok(!fx.meta().second_review);

  // Act 2: Implement finishes its fix; the loop commits it and starts the first Review.
  writeFileSync(join(fx.worktree, "server", "loop.ts"), "export const x = 2;\n", "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Review findings\n- [x] blocking: server/loop.ts:1 — leaks — fix it\n", "utf8");
  await fx.turnEnd(fx.fake.live.at(-1)!.id);
  assert.deepEqual(steps().slice(1), [["review", "2", undefined]]);

  // Act 3: that first Review is clear; the second starts again, on round 2.
  writeFileSync(join(fx.worktree, ".harness", "state.md"), checklist(CLEAR), "utf8");
  await fx.turnEnd(fx.fake.live.at(-1)!.id);
  assert.deepEqual(steps().slice(2), [["review", "2", "1"]]);
});

test("a second Review with findings starts a fix round the first time and blocks with `alert: second-review` (cause `second-review`) the second", async () => {
  // Arrange: the second Review ended with an open blocking finding.
  const fx = reviewEnded({
    changed: ["server/loop.ts"],
    agent: "a2",
    meta: { second_review: "Business - Opus" },
    labels: { "loop-second": "1" },
    state: checklist("- [ ] blocking: server/loop.ts:1 — leaks — fix it"),
  });

  // Act 1: the first second-Review failure.
  await fx.end();

  // Assert: a fix round starts and nothing alerts.
  assert.deepEqual(fx.fake.created.map((a) => [a.labels["loop-step"], a.labels["loop-round"]]), [["implement", "2"]]);
  assert.equal(fx.meta().second_review_blocks, "1");
  assert.equal(fx.meta().alert ?? "", "");

  // Act 2: the story is back in a second Review that ends with findings again.
  writeFrontmatter(fx.story, { status: "reviewing", step: "review", round: 1, agent: "a2", second_review: "Business - Opus" });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), checklist("- [ ] blocking: server/loop.ts:1 — still leaks — fix it"), "utf8");
  await fx.end();

  // Assert: blocked for the person, no further fix round.
  assert.equal(fx.meta().status, "blocked");
  assert.equal(fx.meta().block_cause, "second-review");
  assert.equal(fx.meta().alert, "second-review");
  assert.equal(fx.fake.created.length, 1);
});

// ---- Run second Review: the button on a PR whose high-risk files changed after the second Review. ----

const { watchPr } = await import("./initiative-loop/pr");
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const greenPr = (headRefOid: string) => {
  const check = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://gh/actions/runs/9/job/1", completedAt: "2026-10-08T12:00:00Z" };
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid, statusCheckRollup: [check], mergeable: "MERGEABLE" }), "utf8");
};
const merges = () => readFileSync(ghCalls, "utf8").split("\n").filter((line) => line.startsWith("pr merge"));

// A pr-open story whose second Review signed off `reviewed`; the PR head on origin has moved on to `head`.
function stale(opts: { diverge?: boolean } = {}) {
  const fx = reviewEnded({ changed: ["server/loop.ts"], block: { paths: ["server/**"], profile: "p-opus" } });
  const reviewed = fx.git("rev-parse", "HEAD");
  fx.git("push", "-q", "origin", "feature/s1");
  const other = join(dirname(fx.worktree), "other");
  execFileSync("git", ["clone", "-q", join(dirname(fx.worktree), "origin.git"), other]);
  gitIn(other, "checkout", "-q", "feature/s1");
  writeFileSync(join(other, "server", "loop.ts"), "export const x = 2;\n", "utf8");
  gitIn(other, "commit", "-q", "-am", "fix after second review");
  gitIn(other, "push", "-q", "origin", "feature/s1");
  const head = gitIn(other, "rev-parse", "HEAD");
  if (opts.diverge) {
    writeFileSync(join(fx.worktree, "server", "loop.ts"), "export const x = 3;\n", "utf8");
    fx.git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-am", "local only");
  }
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr", agent: null, pr: 45, second_review_sha: reviewed, second_review_stale: "server/loop.ts", second_review_stale_sha: head });
  writeFileSync(join(fx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge: true, secondReview: { paths: ["server/**"], profile: "p-opus" } }), "utf8");
  greenPr(head);
  fx.loop.rememberHost(fx.fake.host);
  const ref = { repo: dirname(fx.worktree), initiative: "demo", storyId: "S1" };
  return { ...fx, reviewed, head, ref };
}

test("Run second Review pulls the PR head and starts a Review on the profile, the story staying pr-open on its step", async () => {
  const fx = stale();

  const result = await fx.loop.recheckSecondReview(fx.ref);

  assert.equal(result.error, null);
  assert.equal(fx.git("rev-parse", "HEAD"), fx.head);
  const [started] = fx.fake.created;
  assert.equal(started!.labels["loop-recheck"], fx.head);
  assert.equal(started!.labels["loop-step"], "review");
  assert.equal(started!.labels["loop-second"], "1");
  assert.equal(started!.config?.provider, "cursor/claude-opus-5-5");
  assert.match(started!.prompt ?? "", /second reviewer/);
  assert.equal(fx.meta().status, "pr-open");
  assert.equal(fx.meta().step, "pr");
  assert.equal(fx.meta().second_review_recheck, result.agentId);
  assert.ok(!fx.meta().second_review, "a recheck isn't the first second Review's in-flight marker");
});

test("Run second Review returns the git error and starts nothing when the head can't be pulled", async () => {
  const fx = stale({ diverge: true });

  const result = await fx.loop.recheckSecondReview(fx.ref);

  assert.equal(result.agentId, null);
  assert.ok(result.error, "the pull failure is reported");
  assert.equal(fx.fake.created.length, 0);
  assert.ok(!fx.meta().second_review_recheck);
});

test("Run second Review refuses while a recheck's session is still running", async () => {
  const fx = stale();
  const first = await fx.loop.recheckSecondReview(fx.ref);
  fx.fake.live.find((agent) => agent.id === first.agentId)!.status = "running";

  const again = await fx.loop.recheckSecondReview(fx.ref);

  assert.equal(again.agentId, null);
  assert.match(again.error ?? "", /already running/);
  assert.equal(fx.fake.created.length, 1);
});

test("a clear recheck records the head it read and clears the hold, and the next tick merges that head", async () => {
  // Arrange: the recheck started, and its Review wrote a clear checklist.
  const fx = stale();
  const { agentId } = await fx.loop.recheckSecondReview(fx.ref);
  writeFileSync(join(fx.worktree, ".harness", "state.md"), checklist("- [x] blocking: a.ts:1 — earlier item — done"), "utf8");

  // Act
  await fx.turnEnd(agentId!);

  // Assert: signed off at the head, the stale record gone, the recheck cleared.
  const meta = fx.meta();
  assert.equal(meta.second_review_sha, fx.head);
  assert.equal(meta.second_review_profile, "Business - Opus");
  assert.ok(!meta.second_review_recheck && !meta.second_review_stale && !meta.second_review_stale_sha);
  assert.equal(meta.status, "pr-open");
  // The next tick merges, pinned to that head.
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => "dm",
    readAdopted: () => new Set<string>(),
    readFactoryRoot: async () => null,
    registryFile: join(home, "r.json"),
  });
  const init = { root: fx.ref.repo, slug: "demo", dir: join(fx.ref.repo, ".harness", "initiatives", "demo") };
  const phaseDir = join(init.dir, "phases", "1-meter");
  await watchPr(ctx, fx.fake.host, DEFAULT_LOOP_CONFIG, init, phaseDir, readStoryFiles(phaseDir)[0]!);
  assert.deepEqual(merges(), [`pr merge 45 --merge --match-head-commit ${fx.head}`]);
});

test("a recheck with open findings keeps the hold and records how many", async () => {
  const fx = stale();
  const { agentId } = await fx.loop.recheckSecondReview(fx.ref);
  writeFileSync(join(fx.worktree, ".harness", "state.md"), checklist("- [ ] blocking: server/loop.ts:1 — leaks — fix it\n- [ ] non-blocking: server/loop.ts:2 — naming"), "utf8");

  await fx.turnEnd(agentId!);

  const meta = fx.meta();
  assert.equal(meta.second_review_findings, "2");
  assert.equal(meta.second_review_sha, fx.reviewed);
  assert.equal(meta.second_review_stale, "server/loop.ts");
  assert.ok(!meta.second_review_recheck);
  assert.equal(meta.status, "pr-open");
});

test("a stopped recheck clears second_review_recheck so the card offers Run second Review again", async () => {
  const fx = stale();
  const { agentId } = await fx.loop.recheckSecondReview(fx.ref);

  await fx.loop.onTurnEnded(fx.fake.host, { agentId: agentId!, outcome: { kind: "canceled" } } as never);

  assert.ok(!fx.meta().second_review_recheck);
  assert.equal(fx.meta().status, "pr-open");
});

test("Run second Review can start again at the same head after the first ended without a verdict", async () => {
  const fx = stale();
  const first = await fx.loop.recheckSecondReview(fx.ref);
  await fx.loop.onTurnEnded(fx.fake.host, { agentId: first.agentId!, outcome: { kind: "canceled" } } as never);

  const again = await fx.loop.recheckSecondReview(fx.ref);

  assert.equal(again.error, null);
  assert.ok(again.agentId);
  assert.equal(fx.fake.created.length, 2);
});

test("a recheck records the head it read, and a findings card keeps naming it", async () => {
  const fx = stale();
  const { agentId } = await fx.loop.recheckSecondReview(fx.ref);
  assert.equal(fx.meta().second_review_recheck_sha, fx.head);
  writeFileSync(join(fx.worktree, ".harness", "state.md"), checklist("- [ ] blocking: server/loop.ts:1 — leaks — fix it"), "utf8");

  await fx.turnEnd(agentId!);

  assert.equal(fx.meta().second_review_recheck_sha, fx.head);
});
