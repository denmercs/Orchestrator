import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import type { LoopHost } from "../../shared/loop-host";
import { DEFAULT_PHASES } from "../../shared/pipeline";
import { passingVerifyDriver } from "../../test-support/passing-verify-driver";
import { nodeStub } from "../../test-support/platform.mjs";
import { fakeLoopHost, type FakeAgent } from "../../test-support/fake-loop-host";
import { frontmatter, readStoryFiles, writeFrontmatter } from "../harness-layout";
import { createContext } from "./context";
import { startConflictFixer } from "./conflict-fixer";

// A home folder of this run's own: the fake gh lives here. gh answers `pr view` with whatever ghPr() last set.
const home = mkdtempSync(join(tmpdir(), "pr-conflict-home-"));
process.env.HOME = home;
const ghReply = join(home, "gh-reply.json");
process.env.GH_BIN = nodeStub(
  home,
  "gh.mjs",
  `import fs from "node:fs";
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`,
);
const passedCheck = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://gh/actions/runs/9/job/1", completedAt: "2026-10-08T12:00:00Z" };
const ghPr = (state: string | null, mergeable = "CONFLICTING", headRefOid = "abc") => {
  if (state) writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state, headRefOid, statusCheckRollup: [passedCheck], mergeable, mergeCommit: null }), "utf8");
  else rmSync(ghReply, { force: true });
};

const { createInitiativeLoop, initiativeLoopsFile } = await import("../initiative-loop");

const CONFLICT_REASON = "PR #45 conflicts with its base: GitHub can't merge it until the branch is updated.";

// A repo with one initiative (loop on) and one story whose PR is open. `extra` changes the story's frontmatter.
function fixture(extra: Record<string, string | number | null> = {}, live: FakeAgent[] = [], loopState = "on", verify = false) {
  const root = mkdtempSync(join(tmpdir(), "pr-conflict-repo-"));
  const worktree = join(root, "wt");
  const initDir = join(root, ".harness", "initiatives", "demo");
  const phase = join(initDir, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo-app" }));
  writeFileSync(join(initDir, "initiative.md"), `---\nloop: ${loopState}\n---\n# Initiative: Demo\n`, "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const file = join(phase, "stories", "01-story.md");
  writeFileSync(
    file,
    `---\nid: S1\ntitle: Demo story\nstatus: pr-open\nstep: pr\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\npr: 45\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\npr-done\n", "utf8");
  writeFrontmatter(file, extra);
  // A repo with a verify block gets Verify on every new head.
  if (verify) {
    mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
    writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"] } }), "utf8");
  }
  const registry = initiativeLoopsFile(home);
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const bag = fakeLoopHost(live);
  // Sessions the fake knows answer with a status; one with none is idle.
  const host: LoopHost = {
    ...bag.host,
    refreshSession: async (id) => {
      const found = await bag.host.refreshSession(id);
      return found ? { ...found, status: found.status ?? "idle" } : found;
    },
  };
  const initiative = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), undefined, undefined, undefined, undefined, undefined, undefined, registry, undefined, undefined, passingVerifyDriver());
  initiative.rememberHost(host);
  const meta = () => frontmatter(readFileSync(file, "utf8"));
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
  });
  ctx.host = host;
  const init = { root, slug: "demo", dir: initDir };
  const story = () => readStoryFiles(phase)[0];
  return { ...bag, host, initiative, meta, ctx, init, story, file, live: bag.live };
}

test("startConflictFixer starts one conflict-fixer agent in the story workspace and records it", async () => {
  // Arrange
  const { ctx, host, init, story, created, meta } = fixture({ status: "blocked", block_kind: "pr", blocked_reason: CONFLICT_REASON });

  // Act
  const result = await startConflictFixer(ctx, host, init, story());

  // Assert: one agent, in the workspace, with the conflict-fixer labels and the prompt for this branch and base.
  assert.deepEqual(result, { agentId: "n1", error: null });
  assert.equal(created.length, 1);
  assert.equal(created[0].workspace, "ws1");
  assert.equal(created[0].labels.kind, "conflict-fixer");
  assert.equal(created[0].labels["loop-story"], "S1");
  assert.match(created[0].prompt ?? "", /merge origin\/main/);
  assert.equal(meta().conflict_fixer, "n1");
});

test("startConflictFixer refuses while the story's fixer is running", async () => {
  // Arrange
  const { ctx, host, init, story, created } = fixture({ conflict_fixer: "f1" }, [{ id: "f1", labels: {}, status: "running" }]);

  // Act
  const result = await startConflictFixer(ctx, host, init, story());

  // Assert
  assert.deepEqual(result, { agentId: null, error: "A conflict fixer is already running" });
  assert.equal(created.length, 0);
});

const BLOCKED = { status: "blocked", step: "pr", block_kind: "pr", blocked_from: "pr-open", block_cause: "pr-conflict", blocked_reason: CONFLICT_REASON };

test("a pr-open story whose PR conflicts starts the conflict fixer on a tick, with no button press", async (t) => {
  t.after(() => ghPr(null));
  // Arrange
  const { initiative, meta, created } = fixture();
  ghPr("OPEN");

  // Act
  await initiative.tick();

  // Assert: blocked on the PR conflict, attempt 1 counted, one fixer running and recorded.
  assert.deepEqual([meta().status, meta().block_kind, meta().blocked_reason], ["blocked", "pr", CONFLICT_REASON]);
  assert.equal(meta().cause_tally, "pr-conflict:1");
  assert.deepEqual(created.map((agent) => agent.labels.kind), ["conflict-fixer"]);
  assert.equal(meta().conflict_fixer, "n1");
});

test("with the initiative loop off, a conflicting PR still blocks the story but starts no fixer", async (t) => {
  t.after(() => ghPr(null));
  // Arrange
  const { initiative, meta, created } = fixture({}, [], "off");
  ghPr("OPEN");

  // Act
  await initiative.tick();

  // Assert
  assert.deepEqual([meta().status, meta().block_kind, meta().blocked_reason], ["blocked", "pr", CONFLICT_REASON]);
  assert.equal(meta().cause_tally, undefined);
  assert.equal(created.length, 0);
});

test("a fixer that ends with the PR still conflicting is followed by a second, then the story alerts and no third starts", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: a conflicting PR; each fixer's turn end clears `conflict_fixer`, as the loop's turn end does.
  const { initiative, meta, created, file } = fixture();
  ghPr("OPEN");
  const endFixerTurn = () => writeFrontmatter(file, { conflict_fixer: null });

  // Act + Assert
  await initiative.tick();
  assert.equal(created.length, 1);
  endFixerTurn();
  await initiative.tick();
  assert.equal(created.length, 2);
  assert.equal(meta().cause_tally, "pr-conflict:2");
  assert.equal(meta().blocked_from, "pr-open");
  endFixerTurn();
  await initiative.tick();
  assert.deepEqual([meta().status, meta().block_cause, meta().alert, meta().blocked_reason], ["blocked", "pr-conflict", "pr-conflict", CONFLICT_REASON]);
  assert.equal(meta().blocked_from, "pr-open");
  await initiative.tick();
  assert.equal(created.length, 2);
});

test("a conflict fixer that is still running is never doubled, and an ended session counts as ended", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: a blocked story with a running fixer, then the same fixer idle.
  const running = fixture({ ...BLOCKED, cause_tally: "pr-conflict:1", conflict_fixer: "f1" }, [{ id: "f1", labels: {}, status: "running" }]);
  ghPr("OPEN");

  // Act
  await running.initiative.tick();

  // Assert
  assert.equal(running.created.length, 0);
  assert.equal(running.meta().cause_tally, "pr-conflict:1");

  // Act: the fixer's session is idle now (its turn ended without the loop clearing the record)
  running.live[0].status = "idle";
  await running.initiative.tick();

  // Assert: the next attempt starts
  assert.equal(running.created.length, 1);
  assert.equal(running.meta().cause_tally, "pr-conflict:2");
});

test("a conflict cleared by a new head reopens the story fresh and queues Verify on the new head", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: the fixer pushed; the PR is mergeable at a new head and the repo has a verify block.
  const { initiative, meta } = fixture({ ...BLOCKED, cause_tally: "pr-conflict:1,idle:1", alert: "pr-conflict" }, [], "on", true);
  ghPr("OPEN", "MERGEABLE", "def");

  // Act
  await initiative.tick();

  // Assert: back on the PR, the conflict's count and alert gone (other causes kept), Verify started for the new head.
  assert.equal(meta().status, "pr-open");
  assert.equal(meta().cause_tally, "idle:1");
  assert.equal(meta().alert, undefined);
  assert.equal(meta().verify_sha, "def");
  assert.ok(["queued", "running"].includes(meta().verify ?? ""));
});

test("Fix conflicts on an alerted story starts a fixer without counting it, and a tick leaves it alone", async (t) => {
  t.after(() => ghPr(null));
  // Arrange: two fixers failed and the story alerted.
  const { initiative, meta, created, host, init } = fixture({ ...BLOCKED, cause_tally: "pr-conflict:2", alert: "pr-conflict" });
  ghPr("OPEN");

  // Act
  const result = await initiative.fixConflicts(host, { repo: init.root, initiative: "demo", storyId: "S1" });
  await initiative.tick();

  // Assert: one fixer from the button, the tally untouched, and no second one from the tick.
  assert.deepEqual(result, { agentId: "n1", error: null });
  assert.equal(created.length, 1);
  assert.equal(meta().cause_tally, "pr-conflict:2");

  // Act: the PR clears
  ghPr("OPEN", "MERGEABLE", "def");
  await initiative.tick();

  // Assert: reopened, with the tally and the alert cleared
  assert.deepEqual([meta().status, meta().cause_tally, meta().alert], ["pr-open", undefined, undefined]);
});
