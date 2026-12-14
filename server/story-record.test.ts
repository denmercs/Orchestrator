import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { recordDecisionIn } from "./decision-log";
import type { Initiative } from "./initiative-loop/common";
import { createStoryRecords, pruneStoryRecords, storyRecordDir, writeStoryRecord } from "./story-record";

let base: string;
beforeEach(() => void (base = mkdtempSync(join(tmpdir(), "story-record-"))));
afterEach(() => rmSync(base, { recursive: true, force: true }));

// An initiative at <base>/repo/.harness/initiatives/init with one story file; the home is <base>/home unless a test moves it.
function setup() {
  const root = join(base, "repo");
  const dir = join(root, ".harness", "initiatives", "init");
  const storyPath = join(dir, "phases", "p1", "stories", "S1.md");
  mkdirSync(join(dir, "phases", "p1", "stories"), { recursive: true });
  writeFileSync(storyPath, "---\nid: S1\n---\n");
  const init: Initiative = { root, slug: "init", dir };
  const story = { path: storyPath, id: "S1", meta: { id: "S1" } as Record<string, string>, body: "" };
  return { init, story, home: join(base, "home") };
}

test("storyRecordDir is <home>/.orchestrator/stories/<repo>/<initiative>/<id>", () => {
  const dir = storyRecordDir(join(base, "my-repo"), "init", "S1", "/home/me");

  assert.equal(dir, join("/home/me", ".orchestrator", "stories", "my-repo", "init", "S1"));
});

test("a home inside the repo or the worktree writes nothing and says why", async () => {
  // Arrange: one home inside the repo, one inside the story's worktree.
  const { init, story } = setup();
  const worktree = join(base, "wt");
  mkdirSync(worktree);
  const noop = { telemetryFile: join(base, "none.jsonl") };

  // Act
  const inRepo = await writeStoryRecord(init, story, "merged", { ...noop, home: join(init.root, "home") });
  const inWorktree = await writeStoryRecord(init, { ...story, meta: { ...story.meta, worktree } }, "merged", { ...noop, home: join(worktree, "home") });

  // Assert: refused with a reason, and no folder appeared anywhere under the repo or worktree.
  assert.equal(inRepo.written, false);
  assert.match(inRepo.written ? "" : inRepo.reason, /inside/);
  assert.equal(inWorktree.written, false);
  assert.equal(existsSync(join(init.root, "home")), false);
  assert.equal(existsSync(join(worktree, "home")), false);
});

test("a story id or initiative that climbs out of the stories folder writes nothing", async () => {
  // Arrange: an id of `../../..` would resolve to the home's own folder, and `..` in the slug to another initiative's.
  const { init, story, home } = setup();
  const noop = { telemetryFile: join(base, "none.jsonl"), home };

  // Act
  const byId = await writeStoryRecord(init, { ...story, id: "../../../../escape" }, "merged", noop);
  const bySlug = await writeStoryRecord({ ...init, slug: "../../.." }, story, "merged", noop);

  // Assert
  assert.equal(byId.written, false);
  assert.match(byId.written ? "" : byId.reason, /not inside/);
  assert.equal(bySlug.written, false);
  assert.equal(existsSync(join(home, ".orchestrator", "escape")), false);
  assert.equal(existsSync(join(home, "escape")), false);
});

test("an old activity line with no `by` reads the same in decisions.tsv as on the Story page", async () => {
  // Arrange: a line written before decisions had a `by`.
  const { init, story, home } = setup();
  mkdirSync(init.dir, { recursive: true });
  writeFileSync(join(init.dir, "activity.jsonl"), `${JSON.stringify({ at: "2026-01-01T00:00:00Z", who: "loop", text: "Old line", story: "S1", initiative: "init" })}\n`);

  // Act
  const result = await writeStoryRecord(init, story, "merged", { home, telemetryFile: join(base, "none.jsonl") });

  // Assert
  assert.ok(result.written);
  const rows = readFileSync(join(result.written ? result.dir : "", "decisions.tsv"), "utf8").split("\n");
  assert.equal(rows[1], "2026-01-01T00:00:00Z\tnote\tloop\tOld line\t");
});

const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

// A story with decisions, telemetry rows (two agents for S1, one other story), a Verify run and a coverage snapshot at the verified SHA.
function populate(init: Initiative, story: ReturnType<typeof setup>["story"]) {
  recordDecisionIn(init.dir, "S1", { kind: "plan", text: "You approved the plan", by: "you", why: "looks\tright" });
  recordDecisionIn(init.dir, "S1", { kind: "merge", text: "S1 merged (PR #7)", by: "policy", why: "the PR merged" });
  recordDecisionIn(init.dir, "S2", { kind: "plan", text: "Other story", by: "you", why: "" });
  const telemetryFile = join(base, "telemetry.jsonl");
  const row = (agentId: string, storyId: string, initiative = "init") => JSON.stringify({ at: "2026-01-01T00:00:00Z", agentId, provider: "p", step: "implement", used: 1, max: 2, event: "turn", story: storyId, initiative });
  writeFileSync(telemetryFile, [row("agent-a", "S1"), row("agent-a", "S1"), row("agent-b", "S1"), row("agent-c", "S2"), row("agent-d", "S1", "elsewhere")].join("\n") + "\n");
  mkdirSync(join(init.dir, "verify"), { recursive: true });
  writeFileSync(join(init.dir, "verify", "S1.json"), JSON.stringify({ version: 1, runs: [{ sha: "abc", at: "2026-01-02T00:00:00Z", ok: true, trigger: "pr", storyId: "S1", base: "main", tree: "t", commands: [], reason: null, scope: "off" }] }));
  mkdirSync(join(init.dir, "coverage"), { recursive: true });
  writeFileSync(join(init.dir, "coverage", "S1.json"), JSON.stringify({ version: 1, storyId: "S1", headSha: "abc", files: [] }));
  story.meta.verified_sha = "abc";
  story.meta.pr = "7";
  story.meta.agent = "agent-live";
  return telemetryFile;
}

test("the record folder holds decisions.tsv and a record.json with every link", async () => {
  // Arrange
  const { init, story, home } = setup();
  const telemetryFile = populate(init, story);
  const git = async () => "sha1\t2026-01-01T00:00:00+00:00\tAdd S1\n";
  const prChecks = async () => ({ url: "https://example.test/pr/7", checks: [{ name: "CI / test", url: "https://example.test/runs/1", outcome: "SUCCESS" }] });

  // Act
  const result = await writeStoryRecord(init, story, "merged", { home, telemetryFile, git, prChecks, now: new Date("2026-02-01T00:00:00Z") });

  // Assert: only S1's two decisions, oldest first, tab in the text escaped.
  assert.equal(result.written, true);
  const dir = storyRecordDir(init.root, "init", "S1", home);
  const rows = readFileSync(join(dir, "decisions.tsv"), "utf8").trimEnd().split("\n");
  assert.equal(rows[0], "at\tkind\tby\ttext\twhy");
  assert.equal(rows.length, 3);
  assert.match(rows[1], /^\S+\tplan\tyou\tYou approved the plan\tlooks\\tright$/);
  assert.match(rows[2], /\tmerge\tpolicy\tS1 merged \(PR #7\)\t/);
  // Assert: every link, links only (agent ids, a row count, file paths), no transcript content.
  const record = json(join(dir, "record.json"));
  assert.deepEqual(
    { version: record.version, story: record.story, initiative: record.initiative, repo: record.repo, outcome: record.outcome, writtenAt: record.writtenAt, decisions: record.decisions },
    { version: 1, story: "S1", initiative: "init", repo: "repo", outcome: "merged", writtenAt: "2026-02-01T00:00:00.000Z", decisions: "decisions.tsv" },
  );
  assert.deepEqual(record.agents, ["agent-a", "agent-b", "agent-live"]);
  assert.deepEqual(record.storyHistory, { file: story.path, commits: [{ sha: "sha1", at: "2026-01-01T00:00:00+00:00", subject: "Add S1" }] });
  assert.deepEqual(record.telemetry, { file: telemetryFile, story: "S1", initiative: "init", rows: 3 });
  assert.deepEqual(record.ci, { pr: 7, url: "https://example.test/pr/7", checks: [{ name: "CI / test", url: "https://example.test/runs/1", outcome: "SUCCESS" }] });
  assert.deepEqual(record.verify, { file: join(init.dir, "verify", "S1.json"), runs: [{ sha: "abc", at: "2026-01-02T00:00:00Z", ok: true, trigger: "pr" }] });
  assert.deepEqual(record.coverage, { file: join(init.dir, "coverage", "S1.json"), headSha: "abc" });
});

test("a missing source is recorded as null with a reason, a throwing reader is caught, and the write still succeeds", async () => {
  // Arrange: no telemetry file, an untracked story file (git prints nothing), no PR, no Verify runs, a snapshot at another SHA.
  const { init, story, home } = setup();
  mkdirSync(join(init.dir, "coverage"), { recursive: true });
  writeFileSync(join(init.dir, "coverage", "S1.json"), JSON.stringify({ version: 1, storyId: "S1", headSha: "other", files: [] }));
  story.meta.verified_sha = "abc";

  // Act
  const result = await writeStoryRecord(init, story, "gave-up", { home, telemetryFile: join(base, "none.jsonl"), git: async () => "" });

  // Assert: every link is { value: null, reason } with a non-empty reason.
  assert.equal(result.written, true);
  const record = json(join(storyRecordDir(init.root, "init", "S1", home), "record.json"));
  for (const key of ["agents", "storyHistory", "telemetry", "ci", "verify", "coverage"]) {
    const linked = record[key] as { value: unknown; reason: string };
    assert.equal(linked.value, null, key);
    assert.ok(linked.reason.length > 0, key);
  }
  assert.match((record.coverage as { reason: string }).reason, /other/);
  assert.equal(record.outcome, "gave-up");

  // Act: a story with a PR whose gh reader throws, and a git reader that throws.
  story.meta.pr = "7";
  const again = await writeStoryRecord(init, story, "merged", {
    home,
    telemetryFile: join(base, "none.jsonl"),
    git: async () => {
      throw new Error("not a git repository");
    },
    prChecks: async () => {
      throw new Error("gh is down");
    },
  });

  // Assert: still written; each throw is its link's reason.
  assert.equal(again.written, true);
  const next = json(join(storyRecordDir(init.root, "init", "S1", home), "record.json"));
  assert.match((next.ci as { reason: string }).reason, /gh is down/);
  assert.match((next.storyHistory as { reason: string }).reason, /not a git repository/);
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-01T00:00:00Z");

// A record folder under <home>/.orchestrator/stories/<repo>/<initiative>/<id>; `writtenAt` goes in record.json unless it is null (unreadable file).
function plant(home: string, id: string, writtenAt: Date | null, extra = "") {
  const dir = join(home, ".orchestrator", "stories", "repo", `init${extra}`, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "decisions.tsv"), "at\tkind\tby\ttext\twhy\n");
  writeFileSync(join(dir, "record.json"), writtenAt ? JSON.stringify({ writtenAt: writtenAt.toISOString() }) : "{ not json");
  return dir;
}

test("pruneStoryRecords removes records older than 90 days, keeps newer ones, falls back to mtime, and drops empty parents", async () => {
  // Arrange
  const home = join(base, "home");
  const old = plant(home, "S1", new Date(NOW.getTime() - 91 * DAY), "-old");
  const fresh = plant(home, "S2", new Date(NOW.getTime() - 89 * DAY));
  const brokenOld = plant(home, "S3", null);
  const brokenFresh = plant(home, "S4", null);
  utimesSync(brokenOld, new Date(NOW.getTime() - 120 * DAY), new Date(NOW.getTime() - 120 * DAY));
  utimesSync(brokenFresh, new Date(NOW.getTime() - 1 * DAY), new Date(NOW.getTime() - 1 * DAY));

  // Act
  const removed = await pruneStoryRecords(NOW, home);

  // Assert: the 91-day and unreadable-120-day folders go, the others stay, and the emptied initiative folder is gone.
  assert.deepEqual(removed.sort(), [old, brokenOld].sort());
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(dirname(old)), false);
  assert.equal(existsSync(brokenOld), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(brokenFresh), true);
});

test("createStoryRecords prunes at most once per 24 hours", async () => {
  // Arrange: a stale record, pruned on the first call.
  const home = join(base, "home");
  const records = createStoryRecords({ home });
  const first = plant(home, "S1", new Date(NOW.getTime() - 100 * DAY));
  assert.deepEqual(await records.prune(NOW), [first]);

  // Act: a second stale record appears; one call within the day and one after it.
  const second = plant(home, "S2", new Date(NOW.getTime() - 100 * DAY));
  const sameDay = await records.prune(new Date(NOW.getTime() + 23 * DAY / 24));
  const nextDay = await records.prune(new Date(NOW.getTime() + DAY));

  // Assert
  assert.deepEqual(sameDay, []);
  assert.deepEqual(nextDay, [second]);
});
