import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { LoopHost } from "../../shared/loop-host";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { DEFAULT_PHASES, STEP_PHASES } from "../../shared/pipeline";
import { writeFrontmatter } from "../harness-layout";
import { ghCalls, ghAfterMerge, ghOnMerge, ghPr, failedCheck, createInitiativeLoop, fixture, fakePaseo, loop, storyMeta, grokProfile, adoptingLoop, passedCheck, prOpen } from "../../test-support/initiative-loop-fixtures";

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
