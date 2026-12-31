import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createTicketInitiative,
  frontmatter,
  refreshInitiativeIndex,
  readStories,
  readStoryFiles,
  setFrontmatter,
  writeFrontmatter,
} from "./harness-layout";

test("frontmatter reads LF and CRLF fences, with or without a newline after the closing fence", () => {
  const lf = "---\nphase: build\nrun: on\n---\n\n# Slice\n";
  const crlf = "---\r\nphase: build\r\nrun: on\r\n---\r\n\r\n# Slice\r\n";
  const crlfNoTrail = "---\r\nphase: spec\r\nrun: off\r\n---";
  const expected = { phase: "build", run: "on" };
  assert.deepEqual(frontmatter(lf), expected);
  assert.deepEqual(frontmatter(crlf), expected);
  assert.deepEqual(frontmatter(crlfNoTrail), { phase: "spec", run: "off" });
});

test("the initiative.md index shows an Accepted column: pass, gaps, checking, failed, or a dash when absent", () => {
  // Arrange: one merged phase per acceptance value
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    writeFileSync(join(dir, "initiative.md"), "# Initiative: T\n");
    const values: Array<[string, string | null]> = [["1-a", "pass"], ["2-b", "gaps"], ["3-c", "pending"], ["4-d", "running"], ["5-e", "failed"], ["6-f", null]];
    for (const [name, acceptance] of values) {
      const phase = join(dir, "phases", name);
      mkdirSync(join(phase, "stories"), { recursive: true });
      writeFileSync(join(phase, "phase.md"), `---\nphase: ${name[0]}\ntitle: P${name[0]}\n${acceptance ? `acceptance: ${acceptance}\n` : ""}---\n`);
      writeFileSync(join(phase, "stories", "01-s.md"), "---\nid: S1\ntitle: A\nstatus: merged\n---\n");
    }

    // Act
    refreshInitiativeIndex(dir);

    // Assert
    const rows = readFileSync(join(dir, "initiative.md"), "utf8").split("\n").filter((line) => /^\| Phase \d/.test(line));
    assert.match(readFileSync(join(dir, "initiative.md"), "utf8"), /\| Phase \| Stories \| Merged \| Accepted \| Path \|/);
    assert.deepEqual(rows.map((row) => row.split("|")[4].trim()), ["pass", "gaps", "checking", "checking", "failed", "—"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readStoryFiles strips frontmatter from LF and CRLF story bodies", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const stories = join(dir, "stories");
    mkdirSync(stories);
    writeFileSync(join(stories, "01-lf.md"), "---\nid: S1\ntitle: A\nstatus: todo\n---\n\n# Body\n");
    writeFileSync(join(stories, "02-crlf.md"), "---\r\nid: S2\r\ntitle: B\r\nstatus: todo\r\n---\r\n\r\n# Body\r\n");
    const files = readStoryFiles(dir);
    assert.deepEqual(
      files.map((story) => [story.id, story.meta.status, story.body.trim()]),
      [
        ["S1", "todo", "# Body"],
        ["S2", "todo", "# Body"],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeFrontmatter patches a CRLF file and rewrites the block with LF", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const file = join(dir, "state.md");
    writeFileSync(file, "---\r\nphase: spec\r\nrun: off\r\n---\r\n\r\nnotes\r\n");
    writeFrontmatter(file, { run: "on" });
    const text = readFileSync(file, "utf8");
    assert.deepEqual(frontmatter(text), { phase: "spec", run: "on" });
    assert.ok(!text.includes("\r\n"));
    assert.match(text, /\n---\n\nnotes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setFrontmatter updates keys inside a CRLF frontmatter block", () => {
  const md = "---\r\njira_refreshed: 2026-01-01\r\nstatus: draft\r\n---\r\n\r\nbody\r\n";
  const next = setFrontmatter(md, { jira_refreshed: "2026-12-03", status: "agreed" });
  assert.deepEqual(frontmatter(next), { jira_refreshed: "2026-12-03", status: "agreed" });
  assert.match(next, /\r\n---\r\n\r\nbody/);
});

test("readStories returns skill_warnings as skillWarnings, empty when unset", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const stories = join(dir, "stories");
    mkdirSync(stories);
    writeFileSync(join(stories, "01-a.md"), "---\nid: S1\ntitle: A\nstatus: todo\nskill_warnings: tdd not found · copy failed\n---\n");
    writeFileSync(join(stories, "02-b.md"), "---\nid: S2\ntitle: B\nstatus: todo\n---\n");
    assert.deepEqual(
      readStories(dir).map((story) => story.skillWarnings),
      ["tdd not found · copy failed", ""],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readStories returns blocked_from as blockedFrom, empty when unset", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const stories = join(dir, "stories");
    mkdirSync(stories);
    writeFileSync(join(stories, "01-a.md"), "---\nid: S1\ntitle: A\nstatus: blocked\nblocked_from: implementing\n---\n");
    writeFileSync(join(stories, "02-b.md"), "---\nid: S2\ntitle: B\nstatus: todo\n---\n");
    assert.deepEqual(
      readStories(dir).map((story) => story.blockedFrom),
      ["implementing", ""],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readStories returns paused_until and paused_for as pausedUntil and pausedFor, empty when unset", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const stories = join(dir, "stories");
    mkdirSync(stories);
    writeFileSync(join(stories, "01-a.md"), "---\nid: S1\ntitle: A\nstatus: implementing\npaused_until: 2026-10-12T07:32:00.000Z\npaused_for: claude\n---\n");
    writeFileSync(join(stories, "02-b.md"), "---\nid: S2\ntitle: B\nstatus: todo\n---\n");
    assert.deepEqual(
      readStories(dir).map((story) => [story.pausedUntil, story.pausedFor]),
      [["2026-10-12T07:32:00.000Z", "claude"], ["", ""]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readStories returns block_kind as blockKind, empty when unset", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const stories = join(dir, "stories");
    mkdirSync(stories);
    writeFileSync(join(stories, "01-a.md"), "---\nid: S1\ntitle: A\nstatus: blocked\nblock_kind: cost-cap\n---\n");
    writeFileSync(join(stories, "02-b.md"), "---\nid: S2\ntitle: B\nstatus: todo\n---\n");
    assert.deepEqual(
      readStories(dir).map((story) => story.blockKind),
      ["cost-cap", ""],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readStories returns track diagnose for track: diagnose frontmatter, plan otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const stories = join(dir, "stories");
    mkdirSync(stories);
    writeFileSync(join(stories, "01-a.md"), "---\nid: S1\ntitle: A\nstatus: todo\ntrack: diagnose\n---\n");
    writeFileSync(join(stories, "02-b.md"), "---\nid: S2\ntitle: B\nstatus: todo\n---\n");
    writeFileSync(join(stories, "03-c.md"), "---\nid: S3\ntitle: C\nstatus: todo\ntrack: other\n---\n");
    assert.deepEqual(
      readStories(dir).map((story) => story.track),
      ["diagnose", "plan", "plan"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ticketRepo = () => {
  const repo = mkdtempSync(join(tmpdir(), "harness-ticket-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  return repo;
};
const ticket = (repo: string, issueType: string) =>
  createTicketInitiative({
    repo,
    key: "QUICK-12",
    summary: "Fix login",
    url: "https://example.atlassian.net/browse/QUICK-12",
    issueType,
  });
const ticketDir = (repo: string) => join(repo, ".harness", "initiatives", "quick-12-fix-login");
const ticketStory = (repo: string) =>
  join(ticketDir(repo), "phases", "1-fix-login", "stories", "01-fix-login.md");

test("createTicketInitiative writes a one-story initiative on the plan track for a Story", async () => {
  const repo = ticketRepo();
  try {
    const result = await ticket(repo, "Story");
    assert.deepEqual(result, { ok: true, error: null, initiative: "quick-12-fix-login", track: "plan" });
    const initiative = readFileSync(join(ticketDir(repo), "initiative.md"), "utf8");
    assert.equal(frontmatter(initiative).tracker, "local");
    assert.match(initiative, /QUICK-12 — Fix login/);
    assert.ok(existsSync(join(ticketDir(repo), "phases", "1-fix-login", "phase.md")));
    const story = readFileSync(ticketStory(repo), "utf8");
    assert.deepEqual(frontmatter(story), {
      id: "S1",
      title: "Fix login",
      status: "todo",
      jira: "QUICK-12",
      jira_url: "https://example.atlassian.net/browse/QUICK-12",
    });
    assert.match(story, /Fix login/);
    assert.match(story, /https:\/\/example\.atlassian\.net\/browse\/QUICK-12/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("createTicketInitiative writes track: diagnose for a Bug, any case", async () => {
  const repo = ticketRepo();
  try {
    const result = await ticket(repo, "bug");
    assert.equal(result.track, "diagnose");
    assert.equal(frontmatter(readFileSync(ticketStory(repo), "utf8")).track, "diagnose");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("createTicketInitiative reuses an existing initiative for the same key and writes nothing new", async () => {
  const repo = ticketRepo();
  try {
    await ticket(repo, "Story");
    const before = readFileSync(ticketStory(repo), "utf8");
    const again = await createTicketInitiative({
      repo,
      key: "quick-12",
      summary: "Fix login again",
      url: "https://example.atlassian.net/browse/QUICK-12",
      issueType: "Story",
    });
    assert.deepEqual(again, { ok: true, error: null, initiative: "quick-12-fix-login", track: "plan" });
    assert.deepEqual(readdirSync(join(repo, ".harness", "initiatives")), ["quick-12-fix-login"]);
    assert.deepEqual(readdirSync(join(ticketDir(repo), "phases")), ["1-fix-login"]);
    assert.deepEqual(readdirSync(join(ticketDir(repo), "phases", "1-fix-login", "stories")), ["01-fix-login.md"]);
    assert.equal(readFileSync(ticketStory(repo), "utf8"), before);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("readStories returns the story's shape, feature when unset and bugfix on a diagnose track", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-layout-"));
  try {
    const stories = join(dir, "stories");
    mkdirSync(stories);
    writeFileSync(join(stories, "01-a.md"), "---\nid: S1\ntitle: A\nstatus: todo\nshape: perf\n---\n");
    writeFileSync(join(stories, "02-b.md"), "---\nid: S2\ntitle: B\nstatus: todo\n---\n");
    writeFileSync(join(stories, "03-c.md"), "---\nid: S3\ntitle: C\nstatus: todo\ntrack: diagnose\n---\n");
    writeFileSync(join(stories, "04-d.md"), "---\nid: S4\ntitle: D\nstatus: todo\nshape: wizardry\n---\n");
    assert.deepEqual(
      readStories(dir).map((story) => story.shape),
      ["perf", "feature", "bugfix", "feature"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
