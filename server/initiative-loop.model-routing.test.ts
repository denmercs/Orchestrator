import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { frontmatter } from "./harness-layout";

// Model routing in the loop: a merge promotes a step's trialled profile once enough trial stories beat the usual ones.
const home = mkdtempSync(join(tmpdir(), "loop-model-routing-home-"));
process.env.HOME = home;
const { TUNING_FILE, revertTuning, setTuning } = await import("./tuning");
const { createContext } = await import("./initiative-loop/context");
const { recordMerged } = await import("./initiative-loop/pr");
const { readStoryFiles } = await import("./harness-layout");

const TRIAL = JSON.stringify({ step: "implement", dir: "cheaper", profile: "p_cheap", from: "cursor/composer-2.5" });

// A repo with `trials` merged trial stories (half the usual cost), 20 usual merged stories, and one story in PR.
async function merge(trials: number, prepare: (root: string) => void = () => {}, { profiles = [], trial = TRIAL }: { profiles?: object[]; trial?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "loop-routing-"));
  const dir = join(root, ".harness", "initiatives", "demo");
  const stories = join(dir, "phases", "1-meter", "stories");
  mkdirSync(stories, { recursive: true });
  const old = (n: number, extra: string, ratio: number) =>
    writeFileSync(join(stories, `${String(n).padStart(2, "0")}-old.md`), `---\nid: M${n}\ntitle: Old\nstatus: merged\nmerged_at: 2026-11-${String((n % 28) + 1).padStart(2, "0")}T11:00:00.000Z\nvariance: {"costUsd":${ratio}}\n${extra}---\n\n## Goal\n\nDone.\n`, "utf8");
  for (let i = 0; i < 20; i++) old(i + 10, "", 1);
  for (let i = 0; i < trials; i++) old(i + 40, `route_trial: ${trial}\n`, 0.5);
  writeFileSync(join(stories, "01-story.md"), `---\nid: S1\ntitle: Demo\nstatus: pr-open\nstep: pr\nround: 1\npr: 7\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  prepare(root);
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG, readAgentConfig: async () => FALLBACK_AGENT_CONFIG, readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null, readAdopted: () => new Set(), readFactoryRoot: async () => null, registryFile: join(root, "registry.json"),
  });
  ctx.host = fakeLoopHost([]).host;
  ctx.host.readRunnerProfiles = async () => ({ requestId: "fake", config: { daemon: { agentProfiles: profiles } } }) as never;
  ctx.readCost = { cap: () => 1000, rows: () => [] } as never;
  const story = readStoryFiles(join(dir, "phases", "1-meter")).find((s) => s.id === "S1")!;
  await recordMerged(ctx, ctx.host, { root, slug: "demo", dir }, story, { state: "merged", number: 7, url: "u", headSha: "abc", failing: [], mergedAt: "2026-12-01T11:00:00.000Z" } as never);
  return { root, status: frontmatter(readFileSync(story.path, "utf8")).status, tuning: () => JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")) };
}

test("a merge with 10 cheaper trial stories at half the usual cost writes profile.implement with why", async () => {
  const run = await merge(10);

  const entry = run.tuning().settings["profile.implement"];
  assert.equal(entry.value, "p_cheap");
  assert.match(entry.history[0].why, /10 trials: success 100% vs 100%, median cost ratio 0\.50 vs 1\.00/);
});

test("a merge with only 9 trial stories leaves the tuning file alone", async () => {
  const run = await merge(9);

  assert.equal(run.status, "merged");
  assert.throws(() => run.tuning(), /ENOENT/);
});

test("a tuning write that fails only warns: the story is still merged", async (t) => {
  // Arrange: the tuning file's path is a folder, so the write throws.
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  const run = await merge(10, (root) => mkdirSync(join(root, TUNING_FILE), { recursive: true }));

  assert.equal(run.status, "merged");
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("model routing (promote)")));
});

test("a later manual change to profile.implement survives a merge with 10 older trials", async () => {
  // Arrange: the trials merged in November; a person (or a rollback) sets the profile in December.
  const run = await merge(10, (root) => setTuning(root, "profile.implement", "p_manual", "manual", "2026-11-30T00:00:00.000Z"), { profiles: [{ id: "p_manual", provider: "cursor", model: "composer-2.5" }] });

  // Assert: the older trials don't count, so the promotion doesn't write over it.
  const entry = run.tuning().settings["profile.implement"];
  assert.equal(entry.value, "p_manual");
  assert.equal(entry.history.length, 1);
});

test("trials made against another default than the step's tuned profile don't promote", async () => {
  // Arrange: profile.implement was set before the trials, to a profile on another model than the trials replaced.
  const run = await merge(10, (root) => setTuning(root, "profile.implement", "p_other", "tuned", "2026-10-01T00:00:00.000Z"), { profiles: [{ id: "p_other", provider: "cursor", model: "grok-4.7" }] });

  // Assert
  assert.equal(run.tuning().settings["profile.implement"].value, "p_other");
});

test("a Review promotion into the second Review's model family is refused", async () => {
  // Arrange: 10 cheaper Review trials on a Claude profile, and a repo whose second Review is Claude too.
  const trial = JSON.stringify({ step: "review", dir: "cheaper", profile: "p_claude_low", from: "cursor/composer-2.5" });
  const profiles = [{ id: "p_claude_low", provider: "claude", model: "claude-haiku-5-5" }, { id: "p_second", provider: "claude", model: "claude-opus-5-5" }];
  const second = (root: string) => {
    mkdirSync(join(root, ".orchestrator"), { recursive: true });
    writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["src/**"], profile: "p_second" } }), "utf8");
  };

  // Act
  const refused = await merge(10, second, { profiles, trial });
  const allowed = await merge(10, () => {}, { profiles, trial });

  // Assert: the same trials promote when there is no second Review in that family.
  assert.throws(() => refused.tuning(), /ENOENT/);
  assert.equal(allowed.tuning().settings["profile.review"].value, "p_claude_low");
});

// `count` merged stories after the promotion at 2026-11-30, hour by hour from 01:00; `failing` ones failed their first review.
function mergedAfterPromotion(root: string, count: number, failing: boolean) {
  const stories = join(root, ".harness", "initiatives", "demo", "phases", "1-meter", "stories");
  for (let i = 0; i < count; i++) {
    const hour = String(i + 1).padStart(2, "0");
    writeFileSync(join(stories, `${70 + i}-after.md`), `---\nid: A${i}\ntitle: After\nstatus: merged\nmerged_at: 2026-11-30T${hour}:00:00.000Z\n${failing ? "review_rounds: 1\n" : ""}---\n\n## Goal\n\nDone.\n`, "utf8");
  }
}

const PROMOTED_AT = "2026-11-30T00:00:00.000Z";

test("a merge 12 worse stories after a promotion puts the key back and writes a rollback entry", async () => {
  // Arrange: profile.implement was promoted from the default after 20 clean stories, and the 12 since all failed review.
  const run = await merge(0, (root) => {
    setTuning(root, "profile.implement", "p_cheap", "trials won", PROMOTED_AT);
    mergedAfterPromotion(root, 12, true);
  }, { profiles: [{ id: "p_cheap", provider: "cursor", model: "composer-2.5" }] });

  // Assert: the override is gone and the history says why.
  const entry = run.tuning().settings["profile.implement"];
  assert.equal(entry.value, undefined);
  const last = entry.history[entry.history.length - 1];
  assert.deepEqual([last.from, last.to, last.rollback], ["p_cheap", null, true]);
  assert.match(last.why, /success 0% against 100%/);
});

test("12 stories that are not worse leave a promotion in place", async () => {
  const run = await merge(0, (root) => {
    setTuning(root, "profile.implement", "p_cheap", "trials won", PROMOTED_AT);
    mergedAfterPromotion(root, 12, false);
  });

  assert.equal(run.tuning().settings["profile.implement"].value, "p_cheap");
});

// Root ignores file modes, so the read-only file would not make the revert throw there.
test("a rollback that fails to write only warns: the story is still merged", { skip: process.getuid?.() === 0 }, async (t) => {
  // Arrange: a read-only tuning file, so the revert throws.
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  const run = await merge(0, (root) => {
    setTuning(root, "profile.implement", "p_cheap", "trials won", PROMOTED_AT);
    mergedAfterPromotion(root, 12, true);
    chmodSync(join(root, TUNING_FILE), 0o444);
  });

  assert.equal(run.status, "merged");
  assert.equal(run.tuning().settings["profile.implement"].value, "p_cheap");
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("model routing (rollback)")));
});

// A merged story at `mergedAt` in the demo initiative; `extra` is more frontmatter.
function storyAt(root: string, file: string, id: string, mergedAt: string, extra = "") {
  const stories = join(root, ".harness", "initiatives", "demo", "phases", "1-meter", "stories");
  writeFileSync(join(stories, file), `---\nid: ${id}\ntitle: Fresh\nstatus: merged\nmerged_at: ${mergedAt}\nvariance: {"costUsd":${extra ? 0.5 : 1}}\n${extra}---\n\n## Goal\n\nDone.\n`, "utf8");
}

// A promotion on 11-20 rolled back on 11-30, then 10 fresh winning trials and `fillers` usual stories merged after the rollback.
function rolledBackThenWinning(fillers: number) {
  return (root: string) => {
    setTuning(root, "profile.implement", "p_cheap", "trials won", "2026-11-20T00:00:00.000Z");
    revertTuning(root, "profile.implement", null, "worse", PROMOTED_AT);
    for (let i = 0; i < 10; i++) storyAt(root, `${60 + i}-trial.md`, `T${i}`, `2026-11-30T01:${String(i).padStart(2, "0")}:00.000Z`, `route_trial: ${TRIAL}\n`);
    for (let i = 0; i < fillers; i++) storyAt(root, `${80 + i}-filler.md`, `F${i}`, `2026-11-30T02:${String(i).padStart(2, "0")}:00.000Z`);
  };
}

test("10 fresh winning trials do not re-promote a profile within 24 stories of its rollback, and do after them", async () => {
  // Arrange and act: 10 trials + the merging story make 11 window stories since the rollback; 14 more make 25.
  const blocked = await merge(0, rolledBackThenWinning(0));
  const freed = await merge(0, rolledBackThenWinning(14));

  // Assert: the block holds the key at its rolled-back state, then lets the same profile through.
  assert.equal(blocked.tuning().settings["profile.implement"].value, undefined);
  assert.equal(freed.tuning().settings["profile.implement"].value, "p_cheap");
});

test("a rolled-back profileHighRisk promotion is not won again by the trials that won it", async () => {
  // Arrange: 10 high-risk "stronger" trials (no extra rounds) merged on 11-25 beat usual high-risk stories (2 rounds), promoted
  // on 11-26 and rolled back on 11-30; then 26 usual high-risk stories merged, which is past the 24-story block.
  const trial = JSON.stringify({ step: "implement", dir: "stronger", profile: "p_strong", from: "cursor/composer-2.5" });
  const risky = "second_review: x\nreview_rounds: 2\n";
  const run = await merge(0, (root) => {
    setTuning(root, "profileHighRisk.implement", "p_strong", "trials won", "2026-11-26T00:00:00.000Z");
    revertTuning(root, "profileHighRisk.implement", null, "worse", PROMOTED_AT);
    for (let i = 0; i < 10; i++) storyAt(root, `${60 + i}-trial.md`, `T${i}`, `2026-11-25T01:${String(i).padStart(2, "0")}:00.000Z`, `route_trial: ${trial}\nsecond_review: x\n`);
    for (let i = 0; i < 26; i++) storyAt(root, `${80 + i}-filler.md`, `F${i}`, `2026-11-30T02:${String(i).padStart(2, "0")}:00.000Z`, risky);
  }, { profiles: [{ id: "p_strong", provider: "cursor", model: "grok-4.7" }] });

  // Assert: the trials predate the rollback, so the key stays at its rolled-back state.
  assert.equal(run.tuning().settings["profileHighRisk.implement"].value, undefined);
});
