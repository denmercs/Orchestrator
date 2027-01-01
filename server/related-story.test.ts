import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { recordDecisionIn } from "./decision-log";
import { frontmatter } from "./harness-layout";
import { type RelatedStory, recordPlannedPaths, relatedForPlan, relatedLines, relatedStory } from "./related-story";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "related-story-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// One story file under <initiative>/phases/<phase>/stories/<id>.md.
function story(id: string, meta: Record<string, string>, body: string, phase = "p1") {
  const stories = join(dir, "phases", phase, "stories");
  mkdirSync(stories, { recursive: true });
  const front = Object.entries({ id, ...meta }).map(([k, v]) => `${k}: ${v}`).join("\n");
  writeFileSync(join(stories, `${id}.md`), `---\n${front}\n---\n\n${body}\n`);
}

const CURRENT = "Change `server/foo.ts` so it retries.";

test("a merged story that names the same path is found, with what the block renders", () => {
  // Arrange: an earlier merged story with outcome lines and a decision line.
  story("S1", { status: "merged", merged_at: "2026-01-01T00:00:00Z", pr: "#7", review_rounds: "2", fix_attempts: "1" }, "Touches server/foo.ts.\n\n## Outcome\n\n### Merged\n- merged as #7");
  recordDecisionIn(dir, "S1", { kind: "plan", text: "Plan approved", by: "you", why: "fine" });

  // Act
  const found = relatedStory(dir, "S2", CURRENT);

  // Assert
  assert.equal(found?.id, "S1");
  assert.equal(found?.status, "merged");
  assert.equal(found?.at, "2026-01-01T00:00:00Z");
  assert.equal(found?.pr, "#7");
  assert.equal(found?.outcome.reviewRounds, 2);
  assert.equal(found?.outcome.fixAttempts, 1);
  assert.equal(found?.outcome.entries[0]?.title, "Merged");
  assert.deepEqual(found?.decisions.map((d) => d.text), ["Plan approved"]);
});

test("a blocked story is found and carries its reason and time", () => {
  story("S1", { status: "blocked", blocked_at: "2026-01-02T00:00:00Z", blocked_reason: "verify kept failing" }, "Edits server/foo.ts.");

  const found = relatedStory(dir, "S2", CURRENT);

  assert.equal(found?.status, "blocked");
  assert.equal(found?.at, "2026-01-02T00:00:00Z");
  assert.equal(found?.blockedReason, "verify kept failing");
});

test("a merged story that shares no path is not found", () => {
  story("S1", { status: "merged", merged_at: "2026-01-01T00:00:00Z" }, "Touches server/bar.ts only.");

  assert.equal(relatedStory(dir, "S2", CURRENT), null);
});

test("a story still running is not found even when it shares a path", () => {
  story("S1", { status: "running" }, "Touches server/foo.ts.");
  story("S3", { status: "ready" }, "Touches server/foo.ts.");

  assert.equal(relatedStory(dir, "S2", CURRENT), null);
});

test("the story itself is not its own related story", () => {
  story("S2", { status: "blocked", blocked_at: "2026-01-02T00:00:00Z" }, CURRENT);

  assert.equal(relatedStory(dir, "S2", CURRENT), null);
});

test("a path most stories in the initiative name does not relate them", () => {
  // Arrange: four earlier stories all name the gap register; the current story names only it.
  for (const id of ["S1", "S3", "S4", "S5"]) story(id, { status: "merged", merged_at: "2026-01-01T00:00:00Z" }, `Edits server/${id}.ts and docs/gaps.md.`);

  // Act + Assert: the register alone is not a match, but a path of their own still is.
  assert.equal(relatedStory(dir, "S2", "Update docs/gaps.md."), null);
  assert.equal(relatedStory(dir, "S2", "Update docs/gaps.md and server/S3.ts.")?.id, "S3");
});

test("an unparseable merged_at does not stop a later story from winning", () => {
  story("S1", { status: "merged", merged_at: "not a date" }, "server/foo.ts");
  story("S3", { status: "merged", merged_at: "2026-02-01T00:00:00Z" }, "server/foo.ts");

  assert.equal(relatedStory(dir, "S2", CURRENT)?.id, "S3");
});

test("a path in planned_paths counts when the story text does not name it", () => {
  story("S1", { status: "merged", merged_at: "2026-01-01T00:00:00Z", planned_paths: "client/a.ts, server/foo.ts" }, "No paths named here.");

  assert.equal(relatedStory(dir, "S2", CURRENT)?.id, "S1");
});

test("the most recent match wins, across phases, merged or blocked", () => {
  story("S1", { status: "merged", merged_at: "2026-01-01T00:00:00Z" }, "server/foo.ts");
  story("S4", { status: "blocked", blocked_at: "2026-03-01T00:00:00Z" }, "server/foo.ts", "p2");
  story("S3", { status: "merged", merged_at: "2026-02-01T00:00:00Z" }, "server/foo.ts");

  assert.equal(relatedStory(dir, "S2", CURRENT)?.id, "S4");
});

const decision = (at: string, kind: "plan" | "note", text: string) => ({ at, who: "you" as const, text, story: "S1", kind, by: "you", why: "" });
const related = (over: Partial<RelatedStory> = {}): RelatedStory => ({
  id: "S1",
  status: "merged",
  at: "2026-01-01T00:00:00Z",
  pr: "#7",
  blockedReason: "",
  outcome: { reviewRounds: 2, fixAttempts: 1, failedChecks: [], entries: [{ title: "Merged", lines: ["- merged as #7"] }] },
  decisions: [decision("2026-01-01T00:00:01Z", "plan", "Plan approved"), decision("2026-01-01T00:00:02Z", "note", "just a note")],
  ...over,
});

test("the lines hold the header, the outcome and the decisions, without notes", () => {
  const lines = relatedLines(related());

  assert.equal(lines[0], "S1 merged #7, 2 review rounds, 1 fix attempt");
  assert.ok(lines.includes("Merged"));
  assert.ok(lines.includes("- merged as #7"));
  assert.ok(lines.some((line) => line.includes("Plan approved")));
  assert.ok(!lines.some((line) => line.includes("just a note")));
});

test("a blocked story's header carries its reason", () => {
  const lines = relatedLines(related({ status: "blocked", pr: "", blockedReason: "verify kept failing" }));

  assert.ok(lines[0]?.startsWith("S1 blocked: verify kept failing"));
});

test("the lines never pass 20, and the newest decisions survive the trim", () => {
  const many = Array.from({ length: 30 }, (_, i) => decision(`2026-01-01T00:00:${String(i).padStart(2, "0")}Z`, "plan", `decision ${i}`));
  const lines = relatedLines(related({ decisions: many }));

  assert.equal(lines.length, 20);
  assert.ok(lines.some((line) => line.includes("decision 29")));
  assert.ok(!lines.some((line) => line.includes("decision 0")));
});

test("each line is cut to 200 characters", () => {
  const lines = relatedLines(related({ blockedReason: "x".repeat(500), status: "blocked", outcome: { reviewRounds: 0, fixAttempts: 0, failedChecks: [], entries: [{ title: "T", lines: ["y".repeat(500)] }] } }));

  assert.ok(lines.length > 1);
  assert.ok(lines.every((line) => line.length <= 200));
});

const PLAN = (files: string) => `# S1\n\n## Plan\nChange things.\n${files}\n## Cycles\n- [ ] Cycle 1\n`;

test("recordPlannedPaths writes the plan's files as a comma list, and nothing when there are none", () => {
  // Arrange
  story("S1", { status: "planning" }, "Goal.");
  const file = join(dir, "phases", "p1", "stories", "S1.md");

  // Act + Assert: no Files list writes nothing.
  recordPlannedPaths(file, PLAN(""));
  assert.equal(frontmatter(readFileSync(file, "utf8")).planned_paths, undefined);

  // Act + Assert: a Files list is written in order.
  recordPlannedPaths(file, PLAN("\n**Files:**\n- `server/a.ts`\n- `server/b.ts`\n"));
  assert.equal(frontmatter(readFileSync(file, "utf8")).planned_paths, "server/a.ts,server/b.ts");
});

// A repo root with an initiative whose earlier story S1 (merged, names server/foo.ts) and current story S2 sit on disk.
function repoWith(arm: string | null, pipeline?: object) {
  const root = join(dir, "repo");
  const initiative = join(root, ".harness", "initiatives", "init-a");
  const stories = join(initiative, "phases", "p1", "stories");
  mkdirSync(stories, { recursive: true });
  writeFileSync(join(stories, "S1.md"), "---\nid: S1\nstatus: merged\nmerged_at: 2026-01-01T00:00:00Z\npr: #7\n---\n\nTouches server/foo.ts.\n");
  const front = ["id: S2", "status: planning", ...(arm ? [`memory_arm: ${arm}`] : [])].join("\n");
  writeFileSync(join(stories, "S2.md"), `---\n${front}\n---\n\n${CURRENT}\n`);
  if (pipeline) {
    mkdirSync(join(root, ".orchestrator"), { recursive: true });
    writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify(pipeline));
  }
  return { root, file: join(stories, "S2.md") };
}
const head = (file: string) => frontmatter(readFileSync(file, "utf8"));

test("the memory arm gets the lines and records related_story and related_shown true", () => {
  const { root, file } = repoWith("memory");

  const lines = relatedForPlan(root, { id: "S2", path: file });

  assert.ok(lines?.[0]?.startsWith("S1 merged #7"));
  assert.equal(head(file).related_story, "S1");
  assert.equal(head(file).related_shown, "true");
});

test("the holdout arm gets nothing and records related_shown false", () => {
  const { root, file } = repoWith("holdout");

  assert.equal(relatedForPlan(root, { id: "S2", path: file }), undefined);
  assert.equal(head(file).related_story, "S1");
  assert.equal(head(file).related_shown, "false");
});

test("a story with no arm records related_shown from the arm it would get, and leaves memory_arm unset", () => {
  const { root, file } = repoWith(null);

  const lines = relatedForPlan(root, { id: "S2", path: file });

  assert.equal(head(file).related_shown, String(lines !== undefined));
  assert.equal(head(file).memory_arm, undefined);
});

test("a story in another initiative is not found", () => {
  // Arrange: S1 matches, but it sits in init-b while S2 is in init-a.
  const { root, file } = repoWith("memory");
  rmSync(join(root, ".harness", "initiatives", "init-a", "phases", "p1", "stories", "S1.md"));
  const other = join(root, ".harness", "initiatives", "init-b", "phases", "p1", "stories");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "S1.md"), "---\nid: S1\nstatus: merged\nmerged_at: 2026-01-01T00:00:00Z\n---\n\nTouches server/foo.ts.\n");

  assert.equal(relatedForPlan(root, { id: "S2", path: file }), undefined);
  assert.equal(head(file).related_story, undefined);
});

test("a read error gives nothing instead of throwing", () => {
  const { root, file } = repoWith("memory");
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(relatedForPlan(root, { id: "S2", path: `${file}.missing` }), undefined);
  } finally {
    console.warn = warn;
  }
});

test("relatedStory false gives nothing and writes nothing", () => {
  const { root, file } = repoWith("memory", { relatedStory: false });

  assert.equal(relatedForPlan(root, { id: "S2", path: file }), undefined);
  assert.equal(head(file).related_story, undefined);
  assert.equal(head(file).related_shown, undefined);
});

test("no match gives nothing and writes nothing", () => {
  const { root, file } = repoWith("memory");
  writeFileSync(file, "---\nid: S2\nstatus: planning\nmemory_arm: memory\n---\n\nChange `server/other.ts`.\n");

  assert.equal(relatedForPlan(root, { id: "S2", path: file }), undefined);
  assert.equal(head(file).related_story, undefined);
  assert.equal(head(file).related_shown, undefined);
});
