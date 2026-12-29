import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { nodeStub } from "../test-support/platform.mjs";
import { dispatch } from "./control-actions";
import type { GatePort } from "./gate-actions";
import type { LoopControlPort } from "./loop-control-actions";
import type { VerifyDriver } from "./verify-gate";
import { storyDecisions } from "./decision-log";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// The decision lines the loop writes for plan, Review, second Review and cost, read back through storyDecisions.

const home = mkdtempSync(join(tmpdir(), "loop-decisions-home-"));
process.env.HOME = home;
const ghReply = join(home, "gh-reply.json");
process.env.GH_BIN = nodeStub(home, "gh.mjs", `import fs from "node:fs";
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
if (process.argv.includes("merge")) process.exit(0);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`);
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");

const profiles = [{ id: "p-opus", name: "Business - Opus", provider: "cursor", model: "claude-opus-5-5", thinkingOptionId: "high" }];
const completed = { outcome: { kind: "completed" } };
const checklist = (items: string) => `# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n${items}\n`;
const CLEAR = "- [x] blocking: a.ts:1 — off by one — use <=";
const OPEN = "- [ ] blocking: server/loop.ts:1 — leaks a handle — close it";
const openPr = () =>
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid: "abc", statusCheckRollup: [], mergeable: "MERGEABLE" }), "utf8");

type Opts = {
  step?: "plan" | "review" | "implement";
  status?: string;
  state?: string;
  meta?: Record<string, string | number>;
  approve?: string;
  secondReview?: boolean;
  labels?: Record<string, string>;
  cost?: { spent: number; cap: number };
  verify?: VerifyDriver;
  stuckTurns?: number;
  timeline?: unknown[];
};

// One story at a turn end, on a git worktree with one commit over origin/main.
function storyAt(opts: Opts = {}) {
  const step = opts.step ?? "review";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-decisions-")));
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
  writeFileSync(join(init, "initiative.md"), `---\nloop: on\n${opts.approve ? `approve: ${opts.approve}\n` : ""}---\n# Initiative: Demo\n`, "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const bare = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git("remote", "add", "origin", bare);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  mkdirSync(join(worktree, "docs"), { recursive: true });
  writeFileSync(join(worktree, "docs", "notes.md"), "notes\n", "utf8");
  git("add", "-A");
  git("commit", "-q", "-m", "work");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(story, `---\nid: S1\ntitle: Demo story\nstatus: ${opts.status ?? "reviewing"}\nstep: ${step}\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree.replaceAll("\\", "/")}\nagent: a1\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  writeFrontmatter(story, { review_model: "cursor/grok-4.7", ...opts.meta });
  writeFileSync(join(worktree, ".harness", "state.md"), opts.state ?? (step === "plan" ? "# S1 — Demo story\n\n## Status\nplan-running\n\n## Plan\n\nAdd the meter.\n" : step === "implement" ? "# S1 — Demo story\n\n## Status\nimplement-done\n" : checklist(CLEAR)), "utf8");
  const registry = initiativeLoopsFile(home);
  mkdirSync(join(registry, ".."), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": step, "loop-round": "1", ...opts.labels };
  const fake = fakeLoopHost([{ id: "a1", labels }]);
  fake.host.readRunnerProfiles = async () => ({ requestId: "fake", config: { daemon: { agentProfiles: profiles } } }) as never;
  const rows = [{ at: "2026-10-01T10:00:00.000Z", agentId: "p0", step: "plan", event: "turn", initiative: "demo", story: "S1", costUsd: 1 }] as never;
  const cost = opts.cost;
  const loop = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, ...(opts.stuckTurns ? { stuckTurns: opts.stuckTurns } : {}) }), async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), async () => "dm",
    cost ? { cap: async () => cost.cap, rows: async () => rows } : undefined, undefined, undefined, undefined, undefined, registry,
    undefined, undefined, opts.verify,
  );
  const end = () => loop.onTurnEnded(fake.host, { agentId: "a1", ...completed, ...(opts.timeline ? { timeline: opts.timeline } : {}) } as never);
  const lines = () => storyDecisions(init, "S1");
  return { fake, loop, end, lines, meta: () => frontmatter(readFileSync(story, "utf8")), story, worktree, root, init };
}

const ofKind = (lines: ReturnType<ReturnType<typeof storyAt>["lines"]>, kind: string) => lines.filter((line) => line.kind === kind);

test("plan auto-approve writes a plan line by policy with a reason", async () => {
  // Arrange: a Plan turn that ended asking for approval, in an `approve: auto` initiative.
  const fx = storyAt({ step: "plan", status: "planning", approve: "auto" });

  // Act
  await fx.end();

  // Assert: the approval is on record as the policy's, with why.
  const [line, ...rest] = ofKind(fx.lines(), "plan");
  assert.equal(rest.length, 0);
  assert.equal(line!.by, "policy");
  assert.equal(line!.who, "loop");
  assert.match(line!.text, /approved the plan for S1/i);
  assert.ok(line!.why && line!.why.length > 0);
});

test("without approve: auto the plan gate writes no plan line", async () => {
  // Arrange: a Plan turn asking for approval where the initiative does not auto-approve.
  const fx = storyAt({ step: "plan", status: "planning", approve: "manual" });


  // Act
  await fx.end();


  // Assert: it waits for a person and no plan decision is recorded.
  assert.equal(fx.meta().status, "awaiting-approval");
  assert.deepEqual(ofKind(fx.lines(), "plan"), []);
});

test("you approving a plan from the Control Room writes a plan line by you", async () => {
  // Arrange: a listed repo with a story at the plan gate.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-decisions-you-")));
  const init = join(root, ".harness", "initiatives", "demo");
  mkdirSync(init, { recursive: true });
  const port = {
    story: async () => ({ status: "awaiting-approval", agent: "a1", waitingOn: null }),
    session: async () => "open",
    send: async () => {},
  } as unknown as GatePort;
  const ctx = { port, loop: {} as LoopControlPort, connected: async () => true, activityFile: join(root, "global.jsonl"), listedRepos: async () => [root] };

  // Act
  const result = await dispatch({ action: "approve", repo: root, initiative: "demo", storyId: "S1" }, ctx);

  // Assert
  assert.equal(result.ok, true);
  const [line, ...rest] = ofKind(storyDecisions(init, "S1"), "plan");
  assert.equal(rest.length, 0);
  assert.equal(line!.by, "you");
  assert.equal(line!.who, "you");
  assert.equal(line!.text, "You approved S1");
  assert.ok(line!.why && line!.why.length > 0);
});

test("a refused approve writes no plan line", async () => {
  // Arrange: a story that is implementing, not at the plan gate, so approve is refused.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-decisions-refused-")));
  const init = join(root, ".harness", "initiatives", "demo");
  mkdirSync(init, { recursive: true });
  const port = { story: async () => ({ status: "implementing", agent: "a1", waitingOn: null }), session: async () => "open", send: async () => {} } as unknown as GatePort;
  const ctx = { port, loop: {} as LoopControlPort, connected: async () => true, activityFile: join(root, "global.jsonl"), listedRepos: async () => [root] };


  // Act
  const result = await dispatch({ action: "approve", repo: root, initiative: "demo", storyId: "S1" }, ctx);


  // Assert: the refusal is not a decision.
  assert.equal(result.ok, false);
  assert.deepEqual(ofKind(storyDecisions(init, "S1"), "plan"), []);
});

test("a clear Review writes a review line that says it passed", async () => {
  // Arrange: a Review that ended clear on a story with an open PR.
  openPr();
  const fx = storyAt();


  // Act
  await fx.end();


  // Assert: one line, by the Review model, saying it passed.
  const [line, ...rest] = ofKind(fx.lines(), "review");
  assert.equal(rest.length, 0);
  assert.equal(line!.by, "cursor/grok-4.7");
  assert.match(line!.text, /^Review passed S1/);
  assert.ok(line!.why);
});

test("a Review with an open finding writes a review line whose why is the top finding", async () => {
  // Arrange: a failed Review with a blocking finding and a non-blocking one below it.
  const fx = storyAt({ state: checklist(`${OPEN}\n- [ ] non-blocking: b.ts:2 — naming — rename`) });


  // Act
  await fx.end();


  // Assert: the first open finding is the reason, not the later one.
  const [line, ...rest] = ofKind(fx.lines(), "review");
  assert.equal(rest.length, 0);
  assert.match(line!.text, /^Review sent S1 back to Implement/);
  assert.match(line!.why!, /leaks a handle/);
  assert.doesNotMatch(line!.why!, /naming/);
});

test("a second Review with findings writes a second-review line naming the finding", async () => {
  // Arrange: a second Review that failed with an open finding.
  const fx = storyAt({ meta: { second_review: "Business - Opus" }, labels: { "loop-second": "1" }, state: checklist(OPEN) });


  // Act
  await fx.end();


  // Assert
  const found = ofKind(fx.lines(), "second-review").filter((line) => /^Second Review sent/.test(line.text));
  assert.equal(found.length, 1);
  assert.equal(found[0]!.by, "Business - Opus");
  assert.match(found[0]!.why!, /leaks a handle/);
  // The first-Review kind is not used for the second one.
  assert.deepEqual(ofKind(fx.lines(), "review"), []);
});

test("a clear second Review writes a second-review pass line", async () => {
  // Arrange: a second Review that ended clear.
  openPr();
  const fx = storyAt({ meta: { second_review: "Business - Opus" }, labels: { "loop-second": "1" } });


  // Act
  await fx.end();


  // Assert
  const passed = ofKind(fx.lines(), "second-review").filter((line) => /^Second Review passed S1/.test(line.text));
  assert.equal(passed.length, 1);
  assert.equal(passed[0]!.by, "Business - Opus");
  assert.ok(passed[0]!.why);
});

test("a second Review skipped on the same model writes a second-review line by policy", async () => {
  // Arrange: a first Review on the same model the second would use, with a second-review path rule.
  openPr();
  const fx = storyAt({ meta: { review_model: "cursor/claude-opus-5-5" } });
  mkdirSync(join(fx.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(fx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["docs/**"], profile: "p-opus" } }), "utf8");
  execFileSync("git", ["add", "-A"], { cwd: fx.worktree });
  execFileSync("git", ["commit", "-q", "-m", "pipeline"], { cwd: fx.worktree });


  // Act
  await fx.end();


  // Assert: the skip is the policy's decision.
  const [line] = ofKind(fx.lines(), "second-review");
  assert.equal(line!.by, "policy");
  assert.match(line!.text, /^Second Review skipped for S1/);
  assert.ok(line!.why);
});

test("passing the cost cap writes one cost line by policy", async () => {
  // Arrange: an implementing story whose spend crossed its cap.
  const fx = storyAt({ step: "implement", status: "implementing", cost: { spent: 5.12, cap: 5 } });
  (fx.fake.live[0] as { lastUsage?: unknown }).lastUsage = { totalCostUsd: 4.12 };


  // Act
  await fx.end();


  // Assert: exactly one cost line, by policy.
  const [line, ...rest] = ofKind(fx.lines(), "cost");
  assert.equal(rest.length, 0);
  assert.equal(line!.by, "policy");
  assert.match(line!.text, /passed its cost cap/);
  assert.ok(line!.why);
});

test("3x the cost cap writes a block line whose why names the cost ceiling", async () => {
  // Arrange: a story whose spend reaches 3x its cap.
  const fx = storyAt({ step: "implement", status: "implementing", cost: { spent: 0, cap: 5 } });
  (fx.fake.live[0] as { lastUsage?: unknown }).lastUsage = { totalCostUsd: 14 };


  // Act
  await fx.end();


  // Assert: the story is blocked and the block line says why.
  assert.equal(fx.meta().status, "blocked");
  const [line] = ofKind(fx.lines(), "block");
  assert.match(line!.why!, /^cost-ceiling: /);
  assert.match(line!.why!, /cost cap/);
});

test("3x the cost cap writes one cost line by policy with a why", async () => {
  // Arrange: a story whose spend reaches 3x its cap.
  const fx = storyAt({ step: "implement", status: "implementing", cost: { spent: 0, cap: 5 } });
  (fx.fake.live[0] as { lastUsage?: unknown }).lastUsage = { totalCostUsd: 14 };

  // Act
  await fx.end();

  // Assert: the stop is on record as the policy's, with why, beside the block line.
  const [line, ...rest] = ofKind(fx.lines(), "cost");
  assert.equal(rest.length, 0);
  assert.equal(line!.by, "policy");
  assert.match(line!.text, /hit 3x its cost cap/);
  assert.ok(line!.why && line!.why.length > 0);
  assert.equal(ofKind(fx.lines(), "block").length, 1);
});

test("a stuck story at its retry cap writes a giving-up recover line before the block line", async () => {
  // Arrange: an implementing story already nudged to the cap, whose next turn end only reads a file.
  const readCall = { type: "tool_call", status: "completed", detail: { type: "read", filePath: "a.ts", content: "abc" } };
  const fx = storyAt({
    step: "implement",
    status: "implementing",
    state: "# S1 — Demo story\n\n## Status\nimplement-running\n",
    meta: { idle_turns: 3, cause_tally: "idle:2" },
    stuckTurns: 3,
    timeline: [{ type: "user_message" }, readCall],
  });

  // Act
  await fx.end();

  // Assert: the give-up is on record as the policy's, with why, and comes right before the block line.
  assert.equal(fx.meta().status, "blocked");
  const lines = fx.lines();
  const [recover, ...rest] = ofKind(lines, "recover");
  assert.equal(rest.length, 0);
  assert.equal(recover!.text, "Loop is giving up on S1 (idle)");
  assert.equal(recover!.by, "policy");
  assert.match(recover!.why!, /^idle reached its retry cap \(2\)$/);
  const block = ofKind(lines, "block")[0]!;
  assert.ok(lines.indexOf(recover!) < lines.indexOf(block));
});

test("one story from plan to merge leaves a plan, review, verify, scope and merge line, each with a why", async () => {
  // Arrange: an auto-approving initiative whose repo verifies, and a Verify run that finds one explained file outside the plan.
  let sha = "";
  const verify: VerifyDriver = {
    start: async (job) => {
      sha = job.sha;
      return { jobId: "j1" };
    },
    read: () => ({ state: "done", result: { sha, tree: "t", ok: true, commands: [], reason: null, scope: { outOfScope: [], explained: ["docs/notes.md"] } } }),
    finish: async () => {},
    snapshot: async () => null,
  };
  const fx = storyAt({ step: "plan", status: "planning", approve: "auto", verify });
  mkdirSync(join(fx.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(fx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"], scope: "warn" } }), "utf8");
  const state = join(fx.worktree, ".harness", "state.md");
  const plan = "## Plan\n\n**Files:**\n- `docs/notes.md`\n- `.orchestrator/pipeline.json`\n\n## Cycles\n- [x] Cycle 1 — notes\n";
  const turn = async (text: string) => {
    writeFileSync(state, text, "utf8");
    await fx.loop.onTurnEnded(fx.fake.host, { agentId: fx.fake.live[fx.fake.live.length - 1]!.id, ...completed } as never);
  };

  // Act: plan (auto-approved) -> implement -> Review with a fix round -> implement -> Review passes -> PR -> Verify -> merge.
  await fx.end();
  await turn(`# S1 — Demo story\n\n## Status\nplan-done\n\n${plan}`);
  await turn(`# S1 — Demo story\n\n## Status\nimplement-done\n\n${plan}`);
  await turn(checklist(OPEN).replace("review-done", "review-failed"));
  await turn(`# S1 — Demo story\n\n## Status\nimplement-done\n\n${plan}`);
  openPr();
  await turn(checklist(CLEAR));
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fx.worktree, encoding: "utf8" }).trim();
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid: head, statusCheckRollup: [], mergeable: "MERGEABLE" }), "utf8");
  await fx.loop.tick();
  await fx.loop.tick();
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "MERGED", headRefOid: head, statusCheckRollup: [], mergedAt: "2026-12-07T06:10:00Z", mergeable: "UNKNOWN", mergeCommit: { oid: "cafe01" } }), "utf8");
  await fx.loop.tick();

  // Assert: the story merged, and its trail holds one line of each kind it reached, each saying why.
  assert.equal(fx.meta().status, "merged");
  const lines = fx.lines();
  for (const kind of ["note", "plan", "review", "verify", "scope", "merge"]) {
    const found = ofKind(lines, kind);
    assert.ok(found.length > 0, `no ${kind} line in: ${lines.map((line) => `${line.kind}: ${line.text}`).join(" | ")}`);
    for (const line of found) assert.ok(line.why && line.why.trim().length > 0, `${kind} line "${line.text}" has no why`);
  }
  assert.equal(ofKind(lines, "review").length, 2);
});
