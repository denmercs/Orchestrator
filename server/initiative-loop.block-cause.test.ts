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
import { frontmatter, writeFrontmatter } from "./harness-layout";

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

async function blockAtRetryLimit(agent: Partial<FakeAgent>, fields: Record<string, string> = {}) {
  const { story, labels } = fixture();
  writeFrontmatter(story, { retries: 2, ...fields });
  const initiative = loop();
  initiative.rememberHost(fakeLoopHost([{ id: "a1", labels, ...agent } as FakeAgent]).host);
  await initiative.tick();
  return storyMeta(story);
}

test("a dead session whose last error is a provider overload blocks at the retry limit with the provider-error cause", async () => {
  // Arrange, Act
  const meta = await blockAtRetryLimit({ status: "error", lastError: "API Error: 529 overloaded" });

  // Assert
  assert.equal(meta.block_kind, "retry-limit");
  assert.equal(meta.block_cause, "provider-error");
});

test("a dead session with an unrecognised error blocks at the retry limit with the session-died cause", async () => {
  // Arrange, Act
  const meta = await blockAtRetryLimit({ status: "error", lastError: "provider crashed" });

  // Assert
  assert.equal(meta.block_cause, "session-died");
});

test("a live session that stalled blocks at the retry limit with the idle cause", async () => {
  // Arrange, Act
  const meta = await blockAtRetryLimit({}, { stalled: "Its last turn failed: rate limited" });

  // Assert
  assert.equal(meta.block_kind, "retry-limit");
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
