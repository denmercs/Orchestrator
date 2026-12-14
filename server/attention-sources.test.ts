import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { attentionFor } from "../shared/attention";
import { attentionStories } from "./attention-sources";

let repo: string;
beforeEach(() => void (repo = mkdtempSync(join(tmpdir(), "attention-sources-"))));
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const initiativeDir = (slug: string) => join(repo, ".harness", "initiatives", slug);

function addStory(slug: string, id: string, meta: Record<string, string>, phase = "1-first") {
  const dir = join(initiativeDir(slug), "phases", phase, "stories");
  mkdirSync(dir, { recursive: true });
  const front = Object.entries({ id, title: `Title ${id}`, ...meta }).map(([k, v]) => `${k}: ${v}`).join("\n");
  writeFileSync(join(dir, `${id}.md`), `---\n${front}\n---\n\nBody\n`);
}

const line = (slug: string, entry: Record<string, unknown>) => {
  mkdirSync(initiativeDir(slug), { recursive: true });
  appendFileSync(join(initiativeDir(slug), "activity.jsonl"), `${JSON.stringify({ who: "loop", text: "x", ...entry })}\n`);
};

function put(slug: string, rel: string, data: unknown) {
  mkdirSync(join(initiativeDir(slug), rel, ".."), { recursive: true });
  writeFileSync(join(initiativeDir(slug), rel), JSON.stringify(data));
}

test("collects every story of every initiative with its frontmatter, its own activity, latest Verify run and coverage", () => {
  // Arrange: two initiatives; A1 blocked with an advisor line, A2 merged with Verify and coverage facts.
  addStory("alpha", "A1", { status: "blocked", block_cause: "same-test-failing", blocked_at: "2026-05-01T10:00:00.000Z" });
  addStory("beta", "B1", { status: "merged", merged_at: "2026-05-02T10:00:00.000Z" }, "2-second");
  line("alpha", { at: "2026-05-01T09:00:00.000Z", story: "A1", kind: "advisor", why: "asked" });
  line("alpha", { at: "2026-05-01T09:30:00.000Z", story: "other", kind: "alert", why: "not ours" });
  const run = (at: string, scope: unknown) => ({ storyId: "B1", trigger: "t", base: "main", at, sha: "s", tree: "t", ok: true, commands: [], reason: null, scope });
  put("beta", "verify/B1.json", { version: 1, runs: [run("2026-05-02T09:00:00.000Z", { outOfScope: ["a.ts"], explained: [] }), run("2026-05-01T09:00:00.000Z", "off")] });
  put("beta", "coverage/B1.json", { version: 1, storyId: "B1", writtenAt: "2026-05-02T09:30:00.000Z", untestedChanged: 3, files: [] });

  // Act
  const stories = attentionStories(repo);

  // Assert
  assert.deepEqual(stories.map((s) => `${s.initiative}/${s.id}`).sort(), ["alpha/A1", "beta/B1"]);
  const a1 = stories.find((s) => s.id === "A1")!;
  assert.deepEqual([a1.repo, a1.title, a1.status, a1.blockCause, a1.blockedAt, a1.mergedAt], [repo, "Title A1", "blocked", "same-test-failing", "2026-05-01T10:00:00.000Z", null]);
  assert.deepEqual(a1.activity.map((e) => e.kind), ["advisor"]);
  assert.equal(a1.verify, null);
  assert.equal(a1.coverage, null);
  const b1 = stories.find((s) => s.id === "B1")!;
  assert.deepEqual(b1.verify, { at: "2026-05-02T09:00:00.000Z", outOfScope: ["a.ts"] });
  assert.deepEqual(b1.coverage, { at: "2026-05-02T09:30:00.000Z", untestedChanged: 3 });
  // The facts feed attentionFor directly.
  assert.deepEqual(attentionFor(stories, 0).map((i) => `${i.story.id}:${i.kind}`), ["A1:blocked", "B1:scope", "B1:untested", "A1:advisor"]);
});

test("a Verify run whose scope is plain text has nothing out of scope", () => {
  addStory("alpha", "A1", { status: "implementing" });
  put("alpha", "verify/A1.json", { version: 1, runs: [{ storyId: "A1", at: "2026-05-02T09:00:00.000Z", scope: "no plan files" }] });
  assert.deepEqual(attentionStories(repo)[0].verify, { at: "2026-05-02T09:00:00.000Z", outOfScope: [] });
});

test("an unreadable story is skipped and the rest still list; an unknown block cause reads as none", () => {
  addStory("alpha", "A1", { status: "blocked", block_cause: "made-up" });
  // A story file that cannot be read (a folder named like one) in a second phase.
  mkdirSync(join(initiativeDir("alpha"), "phases", "2-bad", "stories", "bad.md"), { recursive: true });
  addStory("beta", "B1", { status: "todo" });

  const stories = attentionStories(repo);

  assert.deepEqual(stories.map((s) => s.id).sort(), ["A1", "B1"]);
  assert.equal(stories.find((s) => s.id === "A1")!.blockCause, null);
});

test("a repo with no harness folder has no stories", () => {
  assert.deepEqual(attentionStories(repo), []);
});

test("a Verify run whose files outside the plan were all explained has no out-of-scope files and gives no scope item", () => {
  addStory("alpha", "A1", { status: "implementing" });
  put("alpha", "verify/A1.json", { version: 1, runs: [{ storyId: "A1", at: "2026-05-02T09:00:00.000Z", scope: { outOfScope: [], explained: ["x.ts"] } }] });

  const stories = attentionStories(repo);

  assert.deepEqual(stories[0].verify, { at: "2026-05-02T09:00:00.000Z", outOfScope: [] });
  assert.deepEqual(attentionFor(stories, 0), []);
});
