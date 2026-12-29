import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { nodeStub } from "../test-support/platform.mjs";

// A home folder of this run's own: the MCP state and the fake gh live here.
const home = realpathSync(mkdtempSync(join(tmpdir(), "loop-mcp-home-")));
process.env.HOME = home;
// The fake gh opens a PR on `pr create` and answers `pr view` once one is open.
const ghPrOpen = join(home, "gh-pr-open");
// Once present, the fake gh reports the open PR as merged.
const ghPrMerged = join(home, "gh-pr-merged");
process.env.GH_BIN = nodeStub(
  home,
  "gh.mjs",
  `import fs from "node:fs";
if (process.argv.includes("create")) { fs.writeFileSync(${JSON.stringify(ghPrOpen)}, "1"); process.exit(0); }
if (process.argv.includes("view") && fs.existsSync(${JSON.stringify(ghPrOpen)})) {
  process.stdout.write(JSON.stringify({ number: 7, url: "https://pr/7", state: fs.existsSync(${JSON.stringify(ghPrMerged)}) ? "MERGED" : "OPEN", mergedAt: "2026-01-01T00:00:00Z", headRefOid: "abc", statusCheckRollup: [], mergeable: "MERGEABLE" }));
  process.exit(0);
}
process.exit(1);
`,
);
const { frontmatter, writeFrontmatter } = await import("./harness-layout");
const { createLoopMcp, createLoopMcpServer } = await import("./loop-mcp");
import type { LoopMcpOptions } from "./loop-mcp";

// A repo with an origin and one initiative: one phase, two todo stories.
function setup(seedMemory: (root: string) => Promise<void> = async () => {}, memory: Pick<LoopMcpOptions, "refreshMemory" | "distillMemory"> = {}) {
  rmSync(ghPrOpen, { force: true });
  rmSync(ghPrMerged, { force: true });
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-mcp-")));
  const repo = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(root, "origin.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("remote", "add", "origin", join(root, "origin.git"));
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("push", "-q", "-u", "origin", "main");
  const init = join(repo, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(join(phase, "stories", "01-story.md"), "---\nid: S1\ntitle: Add search\nstatus: todo\n---\n\n## Goal\n\nShip it.\n", "utf8");
  writeFileSync(join(phase, "stories", "02-story.md"), "---\nid: S2\ntitle: Add filters\nstatus: todo\n---\n\n## Goal\n\nFilter it.\n", "utf8");
  return { root, repo, mcp: createLoopMcp({ repo, home, worktrees: join(root, "worktrees"), seedMemory, ...memory }) };
}

test("loopStatus lists the initiative, its phase and each story's status", async () => {
  // Arrange
  const { mcp } = setup();

  // Act
  const status = await mcp.loopStatus();

  // Assert: the loop starts the first story; the second waits its turn
  assert.deepEqual(status, {
    initiatives: [
      {
        slug: "demo",
        loop: "on",
        phases: [
          {
            phase: "1",
            title: "Meter",
            stories: [
              { id: "S1", title: "Add search", status: "planning", step: "plan" },
              { id: "S2", title: "Add filters", status: "todo" },
            ],
          },
        ],
      },
    ],
  });
});

// The prompt the host queued for a session, read from its queue file.
const queuedPrompt = (file: string) => {
  const { sessions } = JSON.parse(readFileSync(file, "utf8")) as { sessions: { pending: string[]; handedOut?: string }[] };
  return sessions.map((session) => session.handedOut ?? session.pending.join("\n\n"));
};

test("nextStep starts the loop and hands out the Plan prompt in the story worktree, the same step again until it is recorded", async () => {
  // Arrange
  const { mcp } = setup();

  // Act
  const first = await mcp.nextStep();
  const again = await mcp.nextStep();

  // Assert: the first story's Plan step, in its own worktree, with the prompt the engine queued
  assert.ok("prompt" in first);
  assert.equal(first.story, "S1");
  assert.equal(first.step, "plan");
  assert.match(first.worktree, /worktrees\/repo\//);
  assert.ok(existsSync(join(first.worktree, ".harness", "state.md")));
  assert.deepEqual(queuedPrompt(mcp.sessionsFile), [first.prompt]);
  assert.match(first.prompt, /plan-done/);
  // The second ask is the same step, not a new one
  assert.deepEqual(again, first);
});

test("nextStep seeds the repo's memory through the seed the MCP loop was given, and still hands out the Plan prompt", async () => {
  // Arrange: a spy seed; the repo has no .harness/memory/
  const seeded: string[] = [];
  const { repo, mcp } = setup(async (root) => void seeded.push(root));

  // Act
  const first = await mcp.nextStep();

  // Assert: the MCP loop called the injected seed once with the repo, and the Plan step still started
  assert.deepEqual(seeded, [repo]);
  assert.ok("prompt" in first);
  assert.equal(first.step, "plan");
});

test("nextStep says so when no story is ready", async () => {
  // Arrange: both stories are already merged
  const { repo, mcp } = setup();
  for (const id of ["01", "02"]) {
    const file = join(repo, ".harness", "initiatives", "demo", "phases", "1-meter", "stories", `${id}-story.md`);
    writeFileSync(file, readFileSync(file, "utf8").replace("status: todo", "status: merged"), "utf8");
  }

  // Act
  const next = await mcp.nextStep();

  // Assert
  assert.ok("message" in next);
  assert.match(next.message, /nothing to do/i);
});

const withPlan = (worktree: string) => {
  const file = join(worktree, ".harness", "state.md");
  const plan = "## Plan\nDo the thing.\n\n**Files:**\n- `src/search.ts`\n";
  writeFileSync(file, readFileSync(file, "utf8").replace(/## Plan\n/, plan).replace(/## Cycles\n/, "## Cycles\n- [ ] Cycle 1 — Search\n"), "utf8");
};

test("a plan turn that ends with no marker waits for approval, and next_step hands out no prompt", async () => {
  // Arrange
  const { mcp } = setup();
  const first = await mcp.nextStep();
  assert.ok("worktree" in first);

  // Act: ending the turn before any plan is written is refused
  await assert.rejects(mcp.recordMarker({}), /plan/i);
  withPlan(first.worktree);
  const recorded = await mcp.recordMarker({});
  const next = await mcp.nextStep();

  // Assert
  assert.equal(recorded.status, "awaiting-approval");
  assert.ok("message" in next);
  assert.match(next.message, /waiting for plan approval/);
  assert.ok(!("prompt" in next));
});

test("a marker that is not an answer to the step is refused and nothing is written", async () => {
  // Arrange
  const { mcp } = setup();
  const first = await mcp.nextStep();
  assert.ok("worktree" in first);
  const file = join(first.worktree, ".harness", "state.md");
  const before = readFileSync(file, "utf8");

  // Act + Assert
  await assert.rejects(mcp.recordMarker({ marker: "review-done" }), /not an answer to the plan step/);
  assert.equal(readFileSync(file, "utf8"), before);
  // The step is still handed out, so recording is still possible
  assert.equal((await mcp.nextStep() as { story: string }).story, "S1");
});

test("plan-done leads to the Implement prompt", async () => {
  // Arrange
  const { mcp } = setup();
  const first = await mcp.nextStep();
  assert.ok("worktree" in first);
  withPlan(first.worktree);

  // Act
  const recorded = await mcp.recordMarker({ marker: "plan-done" });
  const next = await mcp.nextStep();

  // Assert
  assert.equal(recorded.status, "implementing");
  assert.ok("prompt" in next);
  assert.equal(next.story, "S1");
  assert.equal(next.step, "implement");
  assert.equal(next.worktree, first.worktree);
});

test("a plan waiting for approval is approved by plan-done, and any other marker there is refused", async () => {
  // Arrange: the plan turn ended with no marker, so the story waits and no step is handed out
  const { mcp } = setup();
  const first = await mcp.nextStep();
  assert.ok("worktree" in first);
  withPlan(first.worktree);
  await mcp.recordMarker({});
  assert.match(((await mcp.nextStep()) as { message: string }).message, /waiting for plan approval/);

  // Act + Assert: a wrong marker and a blank one are refused, the approval goes through
  await assert.rejects(mcp.recordMarker({ marker: "implement-done" }));
  await assert.rejects(mcp.recordMarker({}));
  const approved = await mcp.recordMarker({ marker: "plan-done" });
  const next = await mcp.nextStep();
  assert.equal(approved.status, "implementing");
  assert.ok("prompt" in next);
  assert.equal(next.step, "implement");
});

test("a merged story's archived worktree drops its sessions from the queue file", async () => {
  // Arrange
  const { mcp } = setup();
  const first = await mcp.nextStep();
  assert.ok("worktree" in first);
  assert.equal(JSON.parse(readFileSync(mcp.sessionsFile, "utf8")).sessions.length, 1);

  // Act
  await mcp.mcp.host.archiveStoryWorkspace(first.worktree);

  // Assert
  assert.equal(JSON.parse(readFileSync(mcp.sessionsFile, "utf8")).sessions.length, 0);
});

const storyFile = (repo: string) => join(repo, ".harness", "initiatives", "demo", "phases", "1-meter", "stories", "01-story.md");

// Plan, Implement and Review of S1, each recorded the way an IDE agent would; stops before the Review marker.
async function toReview(mcp: ReturnType<typeof setup>["mcp"]) {
  const plan = await mcp.nextStep();
  assert.ok("worktree" in plan);
  withPlan(plan.worktree);
  await mcp.recordMarker({ marker: "plan-done" });
  const implement = await mcp.nextStep();
  assert.ok("prompt" in implement && implement.step === "implement");
  mkdirSync(join(plan.worktree, "src"), { recursive: true });
  writeFileSync(join(plan.worktree, "src", "search.ts"), "export const search = 1;\n", "utf8");
  const file = join(plan.worktree, ".harness", "state.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("- [ ] Cycle 1", "- [x] Cycle 1"), "utf8");
  await mcp.recordMarker({ marker: "implement-done" });
  const review = await mcp.nextStep();
  assert.ok("prompt" in review && review.step === "review");
  writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n\n## Review findings\n- [x] non-blocking: nit, fixed\n`, "utf8");
  return plan.worktree;
}

test("a clean Review opens the PR through the engine; next_step waits for merge and open_pr returns the PR", async () => {
  // Arrange
  const { mcp } = setup();
  await toReview(mcp);

  // Act
  const recorded = await mcp.recordMarker({ marker: "review-done" });
  const next = await mcp.nextStep();
  const opened = await mcp.openPr();

  // Assert
  assert.equal(recorded.status, "pr-open");
  assert.ok("message" in next);
  assert.match(next.message, /waiting for merge/);
  assert.deepEqual(opened, { story: "S1", pr: 7, url: "https://pr/7" });
});

test("a merged story under the CLI loop refreshes and distills memory", async () => {
  // Arrange: S1's PR is open, then the fake gh reports it merged
  const refreshed: string[] = [];
  const distilled: string[] = [];
  const { mcp } = setup(undefined, {
    refreshMemory: async (_root, worktree) => void refreshed.push(worktree),
    distillMemory: async (input) => {
      distilled.push(input.story);
      return [];
    },
  });
  const worktree = await toReview(mcp);
  await mcp.recordMarker({ marker: "review-done" });
  writeFileSync(ghPrMerged, "1");

  // Act
  await mcp.loop.tick();

  // Assert
  assert.deepEqual(refreshed, [worktree]);
  assert.deepEqual(distilled, ["S1"]);
});

test("open_pr is refused for a story still in Implement", async () => {
  // Arrange
  const { mcp } = setup();
  const plan = await mcp.nextStep();
  assert.ok("worktree" in plan);
  withPlan(plan.worktree);
  await mcp.recordMarker({ marker: "plan-done" });

  // Act + Assert
  await assert.rejects(mcp.openPr({ story: "S1" }), /Review has not passed/);
});

test("open_pr reopens a story blocked at the PR step and the engine opens its PR", async () => {
  // Arrange: Review passed but opening the PR failed, so the story is blocked there
  const { repo, mcp } = setup();
  await toReview(mcp);
  await mcp.recordMarker({ marker: "review-done" });
  const file = storyFile(repo);
  const state = join(frontmatter(readFileSync(file, "utf8")).worktree, ".harness", "state.md");
  writeFileSync(state, readFileSync(state, "utf8").replace(/pr-done\nhttps:\/\/pr\/7/, "review-done"), "utf8");
  rmSync(ghPrOpen, { force: true });
  writeFrontmatter(file, { status: "blocked", blocked_from: "reviewing", block_kind: "pr", block_cause: "ci", blocked_reason: "Could not open the PR", pr: null, step: "review" });

  // Act
  const opened = await mcp.openPr({ story: "S1" });

  // Assert
  assert.deepEqual(opened, { story: "S1", pr: 7, url: "https://pr/7" });
  assert.equal(frontmatter(readFileSync(file, "utf8")).status, "pr-open");
});

test("the MCP server lists exactly the four tools, and loop_status answers with text", async () => {
  // Arrange
  const { mcp } = setup();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createLoopMcpServer(mcp).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);

  // Act
  const { tools } = await client.listTools();
  const status = await client.callTool({ name: "loop_status", arguments: {} });
  const refused = await client.callTool({ name: "record_marker", arguments: { marker: "plan-done" } });

  // Assert: a refusal is an error result the agent can read
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["loop_status", "next_step", "open_pr", "record_marker"]);
  assert.match((status.content as { text: string }[])[0].text, /"slug": "demo"/);
  assert.equal(refused.isError, true);
  assert.match((refused.content as { text: string }[])[0].text, /next_step/);
  await client.close();
});

test("orchestrator mcp --help prints usage and exits 0", () => {
  // Act
  const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "orchestrator.mjs");
  const run = spawnSync(process.execPath, [bin, "mcp", "--help"], { encoding: "utf8" });

  // Assert
  assert.equal(run.status, 0);
  assert.match(run.stdout, /Usage: orchestrator mcp/);
  assert.match(run.stdout, /loop_status, next_step/);
});

test("the portable skill names the four tools and no provider or slash command", () => {
  // Arrange
  const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "plan", "orchestrator-loop", "SKILL.md"), "utf8");

  // Assert: host-neutral, so it works in any IDE
  for (const tool of ["loop_status", "next_step", "record_marker", "open_pr"]) assert.ok(skill.includes(tool), `names ${tool}`);
  assert.doesNotMatch(skill, /claude|cursor|codex|paseo/i);
  assert.doesNotMatch(skill, /(^|\s)\/[a-z]/m);
});
