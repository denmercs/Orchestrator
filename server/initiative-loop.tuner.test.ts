import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { frontmatter, readStoryFiles } from "./harness-layout";
import { TUNER_FILE, writeTuner } from "./tuner";
import { TUNING_FILE, setTuning } from "./tuning";

// The auto-tuner in the loop: `recordMerged` runs it after memory upkeep, and a failure in it never fails the merge.
const { createContext } = await import("./initiative-loop/context");
const { recordMerged } = await import("./initiative-loop/pr");

const OVER = JSON.stringify({ costUsd: 1.5, reviewRounds: 1, fixAttempts: 0, minutes: 1 });
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

// A repo with `merged` earlier stories that all ran 1.5x over their expected cost, plus the story about to merge.
async function merge(merged: number, setup: (root: string) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "loop-tuner-"));
  const dir = join(root, ".harness", "initiatives", "demo");
  const phase = join(dir, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(phase, "stories", "00-story.md"), "---\nid: S1\ntitle: Demo\nstatus: pr-open\nstep: pr\nround: 1\npr: 7\n---\n\n## Goal\n\nShip it.\n", "utf8");
  for (let i = 0; i < merged; i++) {
    const day = String(i + 1).padStart(2, "0");
    writeFileSync(join(phase, "stories", `${day}-old.md`), `---\nid: M${i}\ntitle: Old\nstatus: merged\nmerged_at: 2026-12-${day}T11:00:00.000Z\nvariance: ${OVER}\n---\n\n## Goal\n\nDone.\n`, "utf8");
  }
  setup(root);
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG, readAgentConfig: async () => FALLBACK_AGENT_CONFIG, readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null, readAdopted: () => new Set(), readFactoryRoot: async () => null, registryFile: join(root, "registry.json"),
  });
  ctx.host = fakeLoopHost([]).host;
  const story = readStoryFiles(phase).find((s) => s.id === "S1")!;
  await recordMerged(ctx, ctx.host, { root, slug: "demo", dir }, story, { state: "merged", number: 7, url: "u", headSha: "abc", failing: [], mergedAt: "2026-12-20T11:00:00.000Z" } as never);
  return { root, status: frontmatter(readFileSync(story.path, "utf8")).status };
}

test("the merge that makes the 12th window story starts a trial and writes tuning.json", async () => {
  // Act: 11 earlier stories, all over on cost, then this one merges.
  const { root, status } = await merge(11);

  // Assert: the cost gap moved contextAct.implement one step, and the trial is on file.
  assert.equal(status, "merged");
  const entry = readJson(join(root, TUNING_FILE)).settings["contextAct.implement"];
  assert.equal(entry.value, 80);
  assert.match(entry.history[0].why, /costUsd/);
  assert.deepEqual(readJson(join(root, TUNER_FILE)).trial.key, "contextAct.implement");
});

test("a trial starts at the merge time the PR reports, not the wall clock", async () => {
  // Act
  const { root } = await merge(11);

  // Assert: the trial's start and the last change are the PR's merged time, which the next window compares against
  const tuner = readJson(join(root, TUNER_FILE));
  assert.equal(tuner.trial.at, "2026-12-20T11:00:00.000Z");
  assert.equal(tuner.lastAt, "2026-12-20T11:00:00.000Z");
});

test("the 11th window story is one short: the merge writes no tuning file", async (t) => {
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  const { root, status } = await merge(10);

  assert.equal(status, "merged");
  assert.throws(() => readFileSync(join(root, TUNING_FILE)), { code: "ENOENT" });
});

test("a tuner that throws only warns: the story is still merged", async (t) => {
  // Arrange: a folder where the tuner file should be, so the tuner's write fails after it has planned a start.
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  const { status } = await merge(11, (root) => mkdirSync(join(root, TUNER_FILE), { recursive: true }));

  // Assert: the merge stands and the failure is a warning naming the tuner.
  assert.equal(status, "merged");
  assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes("tuner")));
});

test("a trial that is kept in this merge lets a new trial start in the same merge", async () => {
  // Arrange: an open trial on implementCycles from before all 12 stories, judged on its first 12 stories.
  const { root } = await merge(11, (repo) => {
    setTuning(repo, "implementCycles", 5, "trial", "2026-11-30T00:00:00Z");
    writeTuner(repo, { trial: { key: "implementCycles", from: 6, to: 5, at: "2026-11-30T00:00:00Z", baseline: { successShare: 0, medianCost: null, meanRounds: 9 } }, blocked: [], lastAt: "2026-11-30T00:00:00Z" });
  });

  // Assert: the old trial was kept (cleared), then a fresh one began on the cost gap.
  const tuner = readJson(join(root, TUNER_FILE));
  assert.equal(tuner.trial.key, "contextAct.implement");
  assert.equal(readJson(join(root, TUNING_FILE)).settings["contextAct.implement"].value, 80);
  assert.equal(readJson(join(root, TUNING_FILE)).settings.implementCycles.value, 5);
});
