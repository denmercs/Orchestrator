import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { nodeStub } from "../test-support/platform.mjs";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import type { Initiative } from "./initiative-loop/common";
import { createContext } from "./initiative-loop/context";
import { debriefDir } from "./debrief";
import { citationHash, MEMORY_DIR, parseNote, readMemory, writeNote, type Note } from "./memory";
import { emptyNote } from "./repo-facts";
import { recordMerged, watchPr } from "./initiative-loop/pr";
import { tick } from "./initiative-loop/supervision";
import { recover } from "./recovery";
import { createStoryRecords, type StoryOutcome, type StoryRecords } from "./story-record";

// Temp folders the test made; removed after each test.
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A story in a repo of its own, and a loop context carrying whatever `storyRecord` the test gives it.
function fixture(storyRecord: StoryRecords, debriefHome?: string) {
  const root = mkdtempSync(join(tmpdir(), "loop-story-record-"));
  made.push(root);
  const dir = join(root, ".harness", "initiatives", "demo");
  const phase = join(dir, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(phase, "stories", "01-story.md"), "---\nid: S1\ntitle: Demo\nstatus: pr-open\nstep: pr\nround: 1\npr: 7\n---\n\n## Goal\n\nShip it.\n", "utf8");
  const fake = fakeLoopHost([]);
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
    storyRecord,
    debriefHome,
  });
  ctx.host = fake.host;
  const init: Initiative = { root, slug: "demo", dir };
  return { ctx, init, host: fake.host, story: () => readStoryFiles(phase)[0] };
}

const spy = (write: StoryRecords["write"] = async () => ({ written: true, dir: "x" })) => {
  const calls: { story: string; outcome: StoryOutcome; init: Initiative }[] = [];
  const records: StoryRecords = { write: (init, story, outcome) => {
    calls.push({ story: story.id, outcome, init });
    return write(init, story, outcome);
  }, prune: async () => [] };
  return { calls, records };
};
const pr = { state: "merged", number: 7, url: "u", headSha: "abc", failing: [] } as never;

test("a merge writes the story record once, with outcome merged", async () => {
  // Arrange
  const { calls, records } = spy();
  const { ctx, init, host, story } = fixture(records);

  // Act
  await recordMerged(ctx, host, init, story(), pr);

  // Assert
  assert.deepEqual(calls, [{ story: "S1", outcome: "merged", init }]);
});

test("a merge deletes the story's Debrief folder, and keeps it when no home is wired", async () => {
  // Arrange: two checkouts of the same story, each with a debrief folder in its own home.
  for (const wired of [true, false]) {
    const home = mkdtempSync(join(tmpdir(), "loop-debrief-home-"));
    made.push(home);
    const { ctx, init, host, story } = fixture(spy().records, wired ? home : undefined);
    const dir = debriefDir(home, basename(init.root), "demo-S1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "debrief.html"), "<html></html>");

    // Act
    await recordMerged(ctx, host, init, story(), pr);

    // Assert: the folder is gone only when the loop was given a home to clean.
    assert.equal(existsSync(dir), !wired);
  }
});

test("a story whose PR closes unmerged keeps its Debrief folder and is blocked", async () => {
  // Arrange: a gh that reports the story's PR as closed, and a wired home holding the story's folder.
  const stub = mkdtempSync(join(tmpdir(), "loop-gh-stub-"));
  made.push(stub);
  const before = process.env.GH_BIN;
  process.env.GH_BIN = nodeStub(
    stub,
    "gh.mjs",
    `const asked = process.argv[process.argv.indexOf("--json") + 1].split(",");
const all = { number: 7, url: "https://example.test/pr/7", state: "CLOSED", headRefOid: "abc", statusCheckRollup: [] };
process.stdout.write(JSON.stringify(Object.fromEntries(asked.filter((key) => key in all).map((key) => [key, all[key]]))));`,
  );
  const home = mkdtempSync(join(tmpdir(), "loop-debrief-home-"));
  made.push(home);
  const { ctx, init, host, story } = fixture(spy().records, home);
  const dir = debriefDir(home, basename(init.root), "demo-S1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "debrief.html"), "<html></html>");
  try {
    // Act
    await watchPr(ctx, host, DEFAULT_LOOP_CONFIG, init, join(init.dir, "phases", "1-meter"), story());

    // Assert: the story is blocked on its closed PR, and its folder is still there.
    assert.equal(story().meta.status, "blocked");
    assert.equal(existsSync(dir), true);
  } finally {
    if (before === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = before;
  }
});

test("a throwing record writer leaves the story merged", async () => {
  // Arrange: a writer that throws synchronously, and one that rejects.
  for (const write of [
    (() => {
      throw new Error("disk full");
    }) as StoryRecords["write"],
    async () => Promise.reject(new Error("disk full")),
  ]) {
    const { calls, records } = spy(write);
    const { ctx, init, host, story } = fixture(records);

    // Act
    await recordMerged(ctx, host, init, story(), pr);
    await new Promise((resolve) => setImmediate(resolve));

    // Assert: the writer was called, and the merge still went through.
    assert.equal(calls.length, 1);
    assert.equal(story().meta.status, "merged");
  }
});

test("the loop giving up on a story writes the record with outcome gave-up", async () => {
  // Arrange: a cause that always escalates, with no loop evidence (the story's place is read from its path).
  const { calls, records } = spy();
  const { ctx, init, story } = fixture(records);

  // Act
  await recover(ctx, story(), "guardrail", { reason: "Touched a protected file.", kind: "step" });

  // Assert: the initiative was found from the story path.
  assert.equal(story().meta.status, "blocked");
  assert.deepEqual(calls, [{ story: "S1", outcome: "gave-up", init: { root: init.root, slug: "demo", dir: init.dir } }]);
});

test("a conflict retry (merge-main) writes no give-up record while it retries", async () => {
  // Arrange
  const { calls, records } = spy();
  const { ctx, story } = fixture(records);

  // Act
  await recover(ctx, story(), "pr-conflict", { reason: "PR #7 conflicts with its base.", kind: "pr" });

  // Assert: the retry was counted, and the story is blocked on its PR but not given up.
  assert.equal(story().meta.cause_tally, "pr-conflict:1");
  assert.equal(story().meta.status, "blocked");
  assert.deepEqual(calls, []);
});

test("two ticks within a day prune once; the stale record is gone after the first", async () => {
  // Arrange: a real record dependency over a temp home with one stale record.
  const home = mkdtempSync(join(tmpdir(), "loop-story-record-home-"));
  made.push(home);
  const stale = (id: string) => {
    const dir = join(home, ".orchestrator", "stories", "repo", "init", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "record.json"), JSON.stringify({ writtenAt: "2000-01-01T00:00:00Z" }));
    return dir;
  };
  const { ctx } = fixture(createStoryRecords({ home }));
  const first = stale("S1");

  // Act
  await tick(ctx);
  const second = stale("S2");
  await tick(ctx);

  // Assert
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(second), true);
});

// A fixture whose context carries a `captureCorrections` hook.
function capturing(hook: NonNullable<Parameters<typeof createContext>[0]["captureCorrections"]>) {
  const made = fixture(spy().records);
  made.ctx.captureCorrections = hook;
  return made;
}

test("a merge captures the story's corrections once, with its root, story and PR link", async () => {
  // Arrange
  const calls: unknown[] = [];
  const { ctx, init, host, story } = capturing((input) => void calls.push(input));
  const merged = story();

  // Act
  await recordMerged(ctx, host, init, merged, pr);

  // Assert
  assert.deepEqual(calls, [{ root: init.root, story: { id: "S1", path: merged.path }, worktree: merged.meta.worktree ?? null, prUrl: "u" }]);
});

test("a capture hook that throws or rejects never undoes the merge", async () => {
  for (const hook of [() => { throw new Error("boom"); }, () => Promise.reject(new Error("boom"))]) {
    // Arrange
    const warn = console.warn;
    console.warn = () => undefined;
    const { ctx, init, host, story } = capturing(hook);

    try {
      // Act
      await recordMerged(ctx, host, init, story(), pr);
      await new Promise((resolve) => setImmediate(resolve));

      // Assert
      assert.equal(story().meta.status, "merged");
    } finally {
      console.warn = warn;
    }
  }
});

// A correction note that qualifies for promotion, written into the fixture's repo.
function seedCorrection(root: string, over: Partial<Note> = {}) {
  writeNote(root, { ...emptyNote("add-a-regression-test", "correction", "2026-12-01"), category: "testing", status: "active", count: 5, body: "Add a regression test for every fixed bug\n", ...over });
}
const correctionNote = (root: string) => readMemory(root).notes.find((n) => n.slug === "add-a-regression-test") as Note;

test("merging a story that came from a correction retires that note and points it at the PR", async () => {
  // Arrange: the story carries the note's id
  const { ctx, init, host, story } = fixture(spy().records);
  seedCorrection(init.root);
  writeFrontmatter(story().path, { discovered_from: "corrections/testing/add-a-regression-test" });

  // Act
  await recordMerged(ctx, host, init, story(), pr);

  // Assert
  assert.equal(correctionNote(init.root).status, "superseded");
  assert.equal(correctionNote(init.root).extra.promoted_to, "u");
});

test("merging a story with no correction behind it leaves the notes alone", async () => {
  const { ctx, init, host, story } = fixture(spy().records);
  seedCorrection(init.root);
  writeFrontmatter(story().path, { discovered_from: "acceptance" });
  await recordMerged(ctx, host, init, story(), pr);
  assert.equal(correctionNote(init.root).status, "active");
  assert.equal(correctionNote(init.root).extra.promoted_to, undefined);
});

test("once capture resolves, a note at 5 mentions gets a promotion story in the merged story's phase", async () => {
  // Arrange: the hook resolves after it has been called, as the real capture does
  const { ctx, init, host, story } = capturing(async () => 1);
  seedCorrection(init.root);
  const merged = story();

  // Act
  await recordMerged(ctx, host, init, merged, pr);
  await new Promise((resolve) => setImmediate(resolve));

  // Assert: a todo story beside the merged one, and the note stamped
  const filed = readStoryFiles(dirname(dirname(merged.path))).filter((s) => s.meta.discovered_from === "corrections/testing/add-a-regression-test");
  assert.equal(filed.length, 1);
  assert.equal(filed[0].meta.status, "todo");
  assert.equal(correctionNote(init.root).extra.promotion_story, filed[0].id);
});

test("a merge with no capture hook files no promotion story", async () => {
  const { ctx, init, host, story } = fixture(spy().records);
  seedCorrection(init.root);
  await recordMerged(ctx, host, init, story(), pr);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readStoryFiles(dirname(dirname(story().path))).length, 1);
});

test("a promotion that throws is a warning and never undoes the merge", async () => {
  // Arrange: capture resolves, but leaves the phase's stories folder unreadable, so filing a story throws
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args);
  let storiesDir = "";
  const { ctx, init, host, story } = capturing(async () => {
    rmSync(storiesDir, { recursive: true });
    writeFileSync(storiesDir, "not a folder");
  });
  seedCorrection(init.root);
  const merged = story();
  storiesDir = dirname(merged.path);

  try {
    // Act
    await recordMerged(ctx, host, init, merged, pr);
    await new Promise((resolve) => setImmediate(resolve));

    // Assert
    assert.ok(warnings.some((w) => String(w[0]).includes("promotion")), JSON.stringify(warnings));
    assert.equal(correctionNote(init.root).extra.promotion_story, undefined);
  } finally {
    console.warn = warn;
  }
});

test("a context built without a capture hook merges a story with no capture at all", async () => {
  // Arrange: nothing passed for capture; a fake `claude` on PATH leaves a mark if it is ever run.
  const bin = mkdtempSync(join(tmpdir(), "loop-no-capture-bin-"));
  made.push(bin);
  const mark = join(bin, "ran");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const { ctx, init, host, story } = fixture(spy().records);

  try {
    // Act
    await recordMerged(ctx, host, init, story(), pr);
    await new Promise((resolve) => setImmediate(resolve));

    // Assert
    assert.equal(story().meta.status, "merged");
    assert.equal(existsSync(mark), false);
  } finally {
    process.env.PATH = path;
  }
});

// A story whose worktree is a real checkout: `server/a.ts` gained two lines on top, so cited lines moved down by two.
function upkeepFixture() {
  const f = fixture(spy().records);
  const worktree = mkdtempSync(join(tmpdir(), "loop-upkeep-wt-"));
  made.push(worktree);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" });
  const lines = ["alpha", "beta", "gamma", "delta"];
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  mkdirSync(join(worktree, "server"));
  writeFileSync(join(worktree, "server", "a.ts"), lines.join("\n"));
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "story");
  writeFileSync(join(worktree, "server", "a.ts"), ["new one", "new two", ...lines].join("\n"));
  git("commit", "-qam", "move");
  const file = join(f.init.dir, "phases", "1-meter", "stories", "01-story.md");
  writeFileSync(file, `---\nid: S1\ntitle: Demo\nstatus: pr-open\nstep: pr\nround: 1\npr: 7\nworktree: ${worktree}\nbase: main\nworkspace: ws-1\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  const note: Note = {
    slug: "seam", type: "fact", steps: [], area: null, files: [], verified_at: null, last_used: null, status: "active", learned_in: [],
    supports: [], supersedes: [], superseded_by: [], globs: [], category: null, count: 0, evidence: [], extra: {}, body: "The seam is here.\n",
    citations: [{ path: "server/a.ts", from: 2, to: 3, hash: citationHash(lines.slice(1, 3)) }],
  };
  writeNote(f.init.root, note);
  const noteFile = join(f.init.root, MEMORY_DIR, "notes", "seam.md");
  return { ...f, noteFile, readNote: () => parseNote(readFileSync(noteFile, "utf8"), "seam") };
}

test("a merge runs memory upkeep before the workspace is archived and writes the changed notes", async () => {
  // Arrange: record what the note looked like at the moment the workspace was archived.
  const { ctx, init, host, story, readNote } = upkeepFixture();
  const refreshed: string[] = [];
  ctx.refreshMemory = async (_root, worktree) => void refreshed.push(worktree);
  let atArchive: [number, number][] | null = null;
  host.archiveStoryWorkspace = async () => {
    atArchive = readNote().citations.map((c) => [c.from, c.to]);
  };

  // Act
  await recordMerged(ctx, host, init, story(), pr);

  // Assert: upkeep had already re-cited the moved lines, after a refresh of the worktree.
  assert.deepEqual(atArchive, [[4, 5]]);
  assert.equal(refreshed.length, 1);
  assert.equal(story().meta.status, "merged");
  assert.equal(readNote().verified_at !== null, true);
});

test("a failing memory upkeep still records the merge and archives the workspace", async () => {
  // Arrange
  const { ctx, init, host, story } = upkeepFixture();
  ctx.refreshMemory = async () => {
    throw new Error("analyzer down");
  };
  let archived = 0;
  host.archiveStoryWorkspace = async () => void archived++;
  const warn = console.warn;
  console.warn = () => undefined;

  // Act
  try {
    await recordMerged(ctx, host, init, story(), pr);
  } finally {
    console.warn = warn;
  }

  // Assert
  assert.equal(story().meta.status, "merged");
  assert.equal(archived, 1);
});
