import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { parseSliceState, type FactorySlice } from "../shared/factory";
import { DEFAULT_PHASES } from "../shared/pipeline";
import type { StoryContext } from "../shared/story-method";
import { MERGED_STORY_SNAPSHOT, factoryExpectedResult, repoSource } from "./factory-memory";
import { sliceDir } from "./factory-layout";
import { launcher } from "./factory-seat-launch";
import type { TickPaseo } from "./factory-tick";
import { frontmatter } from "./harness-layout";
import { checkAutoOff, memoryArm, readHoldout } from "./holdout";
import { readLearningReport } from "./learning-report";
import { parseNote, writeNote, type Note } from "./memory";
import { analyze } from "./repo-analyzer";
import { fileSource } from "./repo-targets";
import { stepMemory } from "./step-memory";

// A made-up Python repo: no CONTEXT.md, 3 commits.
function pythonRepo() {
  const dir = mkdtempSync(join(tmpdir(), "second-repo-"));
  const run = (env: Record<string, string>, ...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (date: string, message: string) => {
    run({}, "add", "-A");
    run({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, "commit", "-q", "-m", message);
  };
  run({}, "init", "-q", "-b", "main");
  run({}, "config", "user.email", "test@example.com");
  run({}, "config", "user.name", "Test");
  write("pyproject.toml", '[project]\nname = "birdseed"\nversion = "0.1.0"\n');
  write("README.md", "# birdseed\n\nCounts birds.\n");
  write("src/birdseed/__init__.py", "");
  write("src/birdseed/count.py", "def count(xs):\n    return len(xs)\n");
  write("tests/test_count.py", "from birdseed.count import count\n\n\ndef test_count():\n    assert count([1]) == 1\n");
  commit("2026-11-01T12:00:00Z", "start birdseed");
  write("src/birdseed/names.py", "def names():\n    return ['wren']\n");
  write("tests/test_names.py", "from birdseed.names import names\n\n\ndef test_names():\n    assert names()\n");
  commit("2026-11-10T12:00:00Z", "add names");
  write("src/birdseed/count.py", "def count(xs):\n    return sum(1 for _ in xs)\n");
  write("README.md", "# birdseed\n\nCounts birds by name.\n");
  commit("2026-11-20T12:00:00Z", "count any iterable");
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const notesOf = (dir: string) => {
  const memory = join(dir, ".harness", "memory");
  const out: { id: string; text: string; slug: string }[] = [];
  for (const folder of ["areas", "decisions", "notes"]) {
    const sub = join(memory, folder);
    if (!existsSync(sub)) continue;
    for (const f of readdirSync(sub).filter((n) => n.endsWith(".md"))) {
      out.push({ id: `${folder}/${f.slice(0, -3)}`, slug: f.slice(0, -3), text: readFileSync(join(sub, f), "utf8") });
    }
  }
  return out;
};

test("a Python repo without CONTEXT.md seeds folder and root areas and cites only its own paths", async () => {
  const { dir, done } = pythonRepo();
  try {
    const result = await analyze(dir, { corrections: false });
    assert.equal(result.stopped, null);
    assert.ok(existsSync(join(dir, ".harness", "memory", "SUMMARY.md")));

    const areas = notesOf(dir).filter((n) => n.id.startsWith("areas/"));
    const globs = areas.flatMap((n) => parseNote(n.text, n.slug).globs);
    assert.ok(globs.some((g) => g.startsWith("src")), `no src area in ${globs.join(", ")}`);
    assert.ok(globs.some((g) => g.startsWith("tests")), `no tests area in ${globs.join(", ")}`);
    assert.ok(areas.some((n) => /root|entry/.test(n.slug)), `no root-files area in ${areas.map((n) => n.slug).join(", ")}`);

    const cited = notesOf(dir).flatMap((n) => {
      const note = parseNote(n.text, n.slug);
      return [...note.files, ...note.citations.map((c) => c.path)];
    });
    assert.ok(cited.length > 0);
    assert.deepEqual(
      cited.filter((p) => p.startsWith("/") || p.split("/").includes("..")),
      [],
    );
    assert.deepEqual(
      cited.filter((p) => !existsSync(join(dir, p))),
      [],
    );
  } finally {
    done();
  }
});

function mergedSlice(repo: string, id: string, arm: "memory" | "holdout", day: string, mission = "birds", targetRepo?: string, extra = "") {
  const dir = sliceDir(repo, mission, id);
  mkdirSync(dir, { recursive: true });
  if (targetRepo) writeFileSync(join(dir, "..", "..", "mission.md"), `---\nrepo: ${targetRepo}\n---\nOutcome: ship.\n`);
  const mergedAt = `2026-12-${day}T12:00:00.000Z`;
  writeFileSync(join(dir, "state.md"), `---\nkind: ship\nphase: ship\nrun: off\nmerged: ${mergedAt}\n---\n`);
  writeFileSync(join(dir, MERGED_STORY_SNAPSHOT), `---\nid: ${id}\nstatus: merged\nmerged_at: ${mergedAt}\nmemory_arm: ${arm}\n${extra}---\n\n## Outcome\n`);
}

test("the per-repo source reads only that repo's own factory slices", async () => {
  const fixture = pythonRepo();
  const other = pythonRepo();
  try {
    mergedSlice(fixture.dir, "mem-1", "memory", "01");
    mergedSlice(fixture.dir, "hold-1", "holdout", "02");
    mergedSlice(other.dir, "other-1", "memory", "03");
    // A slice in the fixture's own factory that targets the other repo must not count for the fixture.
    mergedSlice(fixture.dir, "away-1", "memory", "04", "away", other.dir);
    const stories = repoSource().stories(fixture.dir);
    assert.deepEqual(stories.map((s) => s.id).sort(), ["hold-1", "mem-1"]);
    const report = await readLearningReport(fixture.dir, null, repoSource(), "2027-01-01");
    assert.deepEqual(report.sc.map((g) => g.n), [{ memory: 1, holdout: 1 }]);
  } finally {
    fixture.done();
    other.done();
  }
});

// A factory seat launch on a repo folder: the minimum of `makeFixture` in factory-seat-launch.test.ts.
function seatFixture(repo: string, mission: string) {
  const root = mkdtempSync(join(tmpdir(), "second-seat-"));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@test", ...args], { cwd: worktree });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const storyFile = join(worktree, ".harness", "story.md");
  writeFileSync(storyFile, "---\nid: S1\ntitle: Rework the src counter\nstatus: planning\n---\n\nShip it.\n");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nstarting\n\n## Plan\n**Files:** `src/birdseed/count.py`\n");
  const dir = sliceDir(root, mission, "s1");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, ".harness", "factory", "missions", mission), { recursive: true });
  writeFileSync(join(root, ".harness", "factory", "missions", mission, "mission.md"), `---\nrepo: ${repo}\n---\nOutcome: ship.\n`);
  writeFileSync(join(dir, "state.md"), `---\nphase: build\nrun: on\nworktree: ${worktree}\nstory: ${storyFile}\n---\n`);
  const slice: FactorySlice = { id: "s1", mission, state: parseSliceState(frontmatter(readFileSync(join(dir, "state.md"), "utf8"))), spec: "Rework the src counter", design: "", proof: "" };
  const created: { prompt: string; labels: Record<string, string> }[] = [];
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (spec) => {
        created.push({ prompt: spec.prompt, labels: spec.labels });
        return { id: `a-${created.length}` };
      },
      list: async () => ({ entries: [] }),
    },
    steps: {
      api: { config: { get: async () => ({ config: { daemon: { agentProfiles: [] } } }) } } as never,
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
  };
  const ctx: StoryContext = {
    id: "S1", title: "Rework the src counter", body: "Ship it.", ticketKey: null, ticketUrl: null, storyFile, storiesDir: null, phaseLabel: null,
    phaseTitle: null, architectureFile: null, initiativeTitle: null, initiativeFile: null, branch: "s1", base: "origin/main",
  };
  return { root, slice, storyFile, created, ports, launch: launcher(root, slice, ports, ctx), done: () => rmSync(root, { recursive: true, force: true }) };
}

// A mission name whose slice key `<mission>/s1` (what a factory seat hashes) falls in the wanted arm.
function missionFor(arm: "memory" | "holdout") {
  for (let i = 0; i < 1000; i++) if (memoryArm(`birds${i}/s1`) === arm) return `birds${i}`;
  throw new Error(`no ${arm} mission found`);
}

test("about a quarter of 100 made-up slice keys are held out", () => {
  const holdouts = Array.from({ length: 100 }, (_, i) => memoryArm(`mission${Math.floor(i / 10)}/S${i}`)).filter((a) => a === "holdout").length;
  assert.ok(holdouts >= 15 && holdouts <= 35, `holdout count ${holdouts}`);
});

test("a seeded second repo: a memory slice gets the brief, a holdout slice gets none, a repo without memory gets no arm", async () => {
  const seeded = pythonRepo();
  const bare = pythonRepo();
  const fixtures: { done: () => void }[] = [];
  try {
    await analyze(seeded.dir, { corrections: false });
    const base: Omit<Note, "slug" | "type" | "area" | "category" | "count" | "body"> = { steps: [], files: [], citations: [], verified_at: null, last_used: null, status: "active", learned_in: [], supports: [], supersedes: [], superseded_by: [], globs: [], evidence: [], extra: {} };
    writeNote(seeded.dir, { ...base, slug: "count-empty", type: "correction", area: "src", category: "testing", count: 3, body: "\nCount an empty list too.\n" });
    writeNote(seeded.dir, { ...base, slug: "count-iterable", type: "fact", area: "src", category: null, count: 0, body: "\ncount() takes any iterable.\n" });
    const seat = (repo: string, mission: string) => {
      const fx = seatFixture(repo, mission);
      fixtures.push(fx);
      return fx;
    };

    const inMemory = seat(seeded.dir, missionFor("memory"));
    assert.equal((await inMemory.launch("plan", 1)).kind, "restarted");
    assert.equal(frontmatter(readFileSync(inMemory.storyFile, "utf8")).memory_arm, "memory");
    assert.match(inMemory.created[0].prompt, /## Memory brief/);
    assert.match(inMemory.created[0].prompt, /## Known mistakes[\s\S]*Count an empty list too\./);

    const held = seat(seeded.dir, missionFor("holdout"));
    assert.equal((await held.launch("plan", 1)).kind, "restarted");
    assert.equal(frontmatter(readFileSync(held.storyFile, "utf8")).memory_arm, "holdout");
    assert.equal(held.created[0].labels["loop-arm"], "holdout");
    assert.doesNotMatch(held.created[0].prompt, /## Memory brief/);
    assert.doesNotMatch(held.created[0].prompt, /## Known mistakes/);
    assert.equal(await factoryExpectedResult(held.root, held.slice, "implement", held.ports), null);

    const none = seat(bare.dir, missionFor("memory"));
    assert.equal((await none.launch("plan", 1)).kind, "restarted");
    const meta = frontmatter(readFileSync(none.storyFile, "utf8"));
    assert.equal(meta.memory_arm, undefined);
    assert.doesNotMatch(none.created[0].prompt, /## Memory brief/);
    assert.equal(existsSync(join(bare.dir, ".harness", "memory")), false);
  } finally {
    for (const f of fixtures) f.done();
    seeded.done();
    bare.done();
  }
});

// 12 memory slices that each took 3 review rounds, and 12 clean holdout slices: the memory arm misses the bar.
function missingFactoryRepo() {
  const fixture = pythonRepo();
  for (let i = 0; i < 12; i++) {
    const day = String(i + 1).padStart(2, "0");
    mergedSlice(fixture.dir, `mem-${i}`, "memory", day, "birds", undefined, "review_rounds: 3\n");
    mergedSlice(fixture.dir, `hold-${i}`, "holdout", day);
  }
  return fixture;
}
const offFile = (dir: string) => join(dir, ".harness", "memory", "auto-off.json");

test("a repo with only initiative stories reads the same under the file and the per-repo source", async () => {
  const fixture = pythonRepo();
  try {
    const stories = join(fixture.dir, ".harness", "initiatives", "birds", "stories");
    mkdirSync(stories, { recursive: true });
    for (const [id, arm] of [["i1", "memory"], ["i2", "holdout"]]) {
      writeFileSync(join(stories, `${id}.md`), `---\nid: ${id}\nstatus: merged\nmerged_at: 2026-12-01T12:00:00.000Z\nmemory_arm: ${arm}\n---\n`);
    }
    const quiet = (source: ReturnType<typeof fileSource>) => ({ ...source, telemetry: async () => [] });
    const file = quiet(fileSource());
    const repo = quiet(repoSource());
    assert.deepEqual(await checkAutoOff(fixture.dir, repo), await checkAutoOff(fixture.dir, file));
    assert.deepEqual(await readHoldout([fixture.dir], repo), await readHoldout([fixture.dir], file));
    assert.deepEqual(await readLearningReport(fixture.dir, null, repo, "2027-01-01"), await readLearningReport(fixture.dir, null, file, "2027-01-01"));
  } finally {
    fixture.done();
  }
});

test("a factory-only repo turns memory off when the holdout says so", async () => {
  const fixture = missingFactoryRepo();
  const other = pythonRepo();
  try {
    mergedSlice(other.dir, "other-1", "memory", "03");
    // A slice in the fixture's own factory that targets the other repo counts for neither repo here.
    mergedSlice(fixture.dir, "away-1", "memory", "13", "away", other.dir, "review_rounds: 3\n");
    const source = { ...repoSource(), telemetry: async () => [] };
    const off = await checkAutoOff(fixture.dir, source);
    assert.ok(off);
    assert.equal(off.memory.n, 12);
    assert.ok(existsSync(offFile(fixture.dir)));

    const { repos } = await readHoldout([fixture.dir, other.dir], source);
    const mine = repos.find((r) => r.repo === fixture.dir);
    assert.deepEqual([mine?.memory.n, mine?.holdout.n], [12, 12]);
    // The other repo reads only its own factory: its one slice, not the fixture's.
    assert.equal(repos.find((r) => r.repo === other.dir)?.memory.n, 1);
  } finally {
    fixture.done();
    other.done();
  }
});

test("the memory step, the debrief and the holdout RPC read factory slices, not the file source", () => {
  for (const file of ["step-memory.ts", "plugin/events.ts", "rpc/slack-memory.ts"]) {
    assert.doesNotMatch(readFileSync(join(import.meta.dirname, file), "utf8"), /\bfileSource\b/, file);
  }
});

test("stepMemory's default auto-off check sees a factory-only repo that missed the bar", async () => {
  const fixture = missingFactoryRepo();
  try {
    // A note that would make the brief non-empty with memory on, so an empty brief means memory is off.
    await analyze(fixture.dir, { corrections: false });
    writeNote(fixture.dir, { slug: "count-iterable", type: "fact", area: "src", category: null, count: 0, body: "\ncount() takes any iterable.\n", steps: [], files: [], citations: [], verified_at: null, last_used: null, status: "active", learned_in: [], supports: [], supersedes: [], superseded_by: [], globs: [], evidence: [], extra: {} });
    const result = await stepMemory({
      root: fixture.dir, worktree: fixture.dir, storyFile: join(fixture.dir, "story.md"), story: "birds/next", step: "review", plan: "", storyText: "",
      base: "origin/main", inflight: new Map(), seed: async () => {},
    });
    assert.deepEqual(result.brief, []);
    assert.ok(existsSync(offFile(fixture.dir)));
  } finally {
    fixture.done();
  }
});
