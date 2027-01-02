import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { writeFrontmatter } from "../harness-layout";
import { activityFile, readActivity } from "../activity-log";
import { ghOnMerge, ghPr, fixture, fakePaseo, loop, storyMeta, ended, limitMessage, stuckLoop, readCall, startNewStory, capBlocked, passedCheck, prOpen, loopLines } from "../../test-support/initiative-loop-fixtures";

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
