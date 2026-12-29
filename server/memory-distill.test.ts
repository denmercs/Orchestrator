import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Ask } from "./claude-cli";
import { MEMORY_DIR, citationHash, liveBrief, noteId, type Memory, type Note } from "./memory";
import {
  applyAnswer,
  buildCitations,
  distillUnverified,
  parseAnswer,
  renderMergeChanges,
  writeMergeChanges,
  type DistillAnswer,
} from "./memory-distill";
import { emptyNote } from "./repo-facts";

const CITE = { path: "src/a.ts", from: 2, to: 3, quote: "const b = 2;\nconst c = 3;" };
const FILES: Record<string, string> = { "src/a.ts": "const a = 1;\n  const b = 2;\n  const c = 3;\nconst d = 4;\n" };
const read = (path: string) => FILES[path] ?? null;

test("parseAnswer accepts confirm, rewrite and supersede, fenced or bare", () => {
  // Arrange: one answer of each kind; the model sometimes wraps its JSON in a fence
  const confirm = { action: "confirm", citations: [CITE] };
  const rewrite = { action: "rewrite", body: "New body.", citations: [CITE] };
  const supersede = { action: "supersede", slug: "new-slug", body: "Replacement.", citations: [CITE] };

  // Act + Assert
  assert.deepEqual(parseAnswer(JSON.stringify(confirm)), confirm);
  assert.deepEqual(parseAnswer(`\`\`\`json\n${JSON.stringify(rewrite)}\n\`\`\``), rewrite);
  assert.deepEqual(parseAnswer(`\`\`\`\n${JSON.stringify(supersede)}\n\`\`\``), supersede);
});

test("parseAnswer returns null for anything that is not a well-formed answer", () => {
  const bad = [
    "not json",
    "[]",
    "null",
    JSON.stringify({ action: "delete", citations: [CITE] }),
    JSON.stringify({ action: "confirm" }),
    JSON.stringify({ action: "confirm", citations: [] }),
    JSON.stringify({ action: "rewrite", body: "x", citations: [] }),
    JSON.stringify({ action: "confirm", citations: [{ ...CITE, path: "../../etc/passwd" }] }),
    JSON.stringify({ action: "confirm", citations: [{ ...CITE, path: "/etc/passwd" }] }),
    JSON.stringify({ action: "confirm", citations: [{ ...CITE, from: "2" }] }),
    JSON.stringify({ action: "rewrite", citations: [CITE] }),
    JSON.stringify({ action: "supersede", body: "x", citations: [CITE] }),
  ];
  for (const text of bad) assert.equal(parseAnswer(text), null, text);
});

test("buildCitations hashes a range whose quote matches the file, ignoring indentation", () => {
  const out = buildCitations([CITE], read);
  assert.deepEqual(out, [{ path: "src/a.ts", from: 2, to: 3, hash: citationHash(["const b = 2;", "const c = 3;"]) }]);
});

test("buildCitations returns null when a quote, range or file does not check out", () => {
  assert.equal(buildCitations([{ ...CITE, quote: "const b = 9;\nconst c = 3;" }], read), null, "quote differs");
  assert.equal(buildCitations([{ ...CITE, from: 4, to: 9 }], read), null, "range past end of file");
  assert.equal(buildCitations([{ ...CITE, path: "src/gone.ts" }], read), null, "file missing");
  assert.equal(buildCitations([CITE, { ...CITE, quote: "nope" }], read), null, "one bad citation fails all");
});

const OLD_CITE = { path: "src/a.ts", from: 1, to: 1, hash: citationHash(["const a = 0;"]) };
const area = { ...emptyNote("server", "area", "2026-12-01"), status: "active" as const, globs: ["src/**"] };
const unverified = (): Note => ({
  ...emptyNote("old-fact", "fact", "2026-12-01"),
  status: "unverified",
  area: "server",
  citations: [OLD_CITE],
  learned_in: ["S1"],
  supports: ["notes/other"],
  last_used: "2026-12-10",
  count: 4,
  extra: { vetoed: "wrong" },
  body: "\nOld body.\n",
});
const OPTS = { read, now: "2026-12-29", story: "S18", existingIds: new Set<string>() };
const GOOD: DistillAnswer = { action: "confirm", citations: [CITE] };
const NEW_CITE = { path: "src/a.ts", from: 2, to: 3, hash: citationHash(["const b = 2;", "const c = 3;"]) };

test("applyAnswer confirm re-activates the note with the new citations and keeps the rest", () => {
  // Arrange + Act
  const [change, ...rest] = applyAnswer(unverified(), GOOD, OPTS);

  // Assert: only the verification fields move; links, use stamps and the veto stay
  assert.equal(rest.length, 0);
  assert.equal(change.why, "confirmed");
  assert.deepEqual(change.note, {
    ...unverified(),
    status: "active",
    citations: [NEW_CITE],
    verified_at: "2026-12-29",
    extra: { vetoed: "wrong", rewritten_at: "2026-12-29" },
  });
});

test("applyAnswer rewrite also replaces the body", () => {
  const [change] = applyAnswer(unverified(), { action: "rewrite", body: "New body.", citations: [CITE] }, OPTS);

  assert.equal(change.why, "rewritten");
  assert.equal(change.note.body, "New body.");
  assert.equal(change.note.status, "active");
  assert.deepEqual(change.note.citations, [NEW_CITE]);
  assert.equal(change.note.extra.rewritten_at, "2026-12-29");
  assert.equal(change.note.extra.vetoed, "wrong");
  assert.deepEqual([change.note.learned_in, change.note.supports, change.note.last_used, change.note.count], [["S1"], ["notes/other"], "2026-12-10", 4]);
});

test("applyAnswer supersede writes a new active note and retires the old one", () => {
  // Arrange: the slug is taken, so the new note gets a -2 suffix
  const answer: DistillAnswer = { action: "supersede", slug: "new-fact", body: "Replacement.", citations: [CITE] };
  const existingIds = new Set(["notes/new-fact"]);

  // Act
  const changes = applyAnswer(unverified(), answer, { ...OPTS, existingIds });

  // Assert
  const fresh = changes.find((c) => c.note.slug !== "old-fact")!;
  const old = changes.find((c) => c.note.slug === "old-fact")!;
  assert.deepEqual([changes.length, fresh.why, old.why], [2, "superseded", "retired"]);
  assert.equal(fresh.note.slug, "new-fact-2");
  assert.deepEqual(
    [fresh.note.status, fresh.note.type, fresh.note.area, fresh.note.body, fresh.note.learned_in],
    ["active", "fact", "server", "Replacement.", ["S18"]],
  );
  assert.deepEqual([fresh.note.supersedes, fresh.note.citations, fresh.note.verified_at], [["notes/old-fact"], [NEW_CITE], "2026-12-29"]);
  assert.equal(fresh.note.extra.rewritten_at, "2026-12-29");
  assert.deepEqual([old.note.status, old.note.superseded_by], ["superseded", ["notes/new-fact-2"]]);
});

test("applyAnswer changes nothing for a failing citation, a null answer, or a bad superseding slug", () => {
  const badCite = { ...CITE, quote: "const b = 9;\nconst c = 3;" };
  assert.deepEqual(applyAnswer(unverified(), { action: "confirm", citations: [badCite] }, OPTS), []);
  assert.deepEqual(applyAnswer(unverified(), null, OPTS), []);
  // Supersede with failing new citations writes no new note and leaves the old one as it was
  const superseding: DistillAnswer = { action: "supersede", slug: "new-fact", body: "x", citations: [badCite] };
  assert.deepEqual(applyAnswer(unverified(), superseding, OPTS), []);
  assert.deepEqual(applyAnswer(unverified(), { ...superseding, slug: "../evil", citations: [CITE] }, OPTS), []);
});

test("liveBrief over applied results lists the passing note only", () => {
  // Arrange: one note confirmed, one whose answer failed and so stays unverified
  const base = { ...unverified(), extra: {} };
  const passing = applyAnswer({ ...base, slug: "passes", body: "\nPasses.\n" }, GOOD, OPTS)[0].note;
  const failing = { ...base, slug: "fails", body: "\nFails.\n" };
  assert.deepEqual(applyAnswer(failing, { action: "confirm", citations: [{ ...CITE, quote: "nope\nnope" }] }, OPTS), []);
  const memory: Memory = { areas: [area], notes: [passing, failing], backlinks: {}, summary: "", errors: [] };

  // Act
  const out = liveBrief(memory, { step: "implement", paths: ["src/a.ts"] }, { read });

  // Assert
  assert.deepEqual(out.loaded, ["areas/server", noteId(passing)]);
});

// Output priced alone so a call's worst case is MAX_TOKENS (2000) x $0.00025 = $0.50.
const MODEL = { name: "m", inputUsdPerToken: 0, outputUsdPerToken: 0.00025 };
const webArea = { ...emptyNote("web", "area", "2026-12-01"), status: "active" as const, globs: ["web/**"] };
const fact = (slug: string, extra: Partial<Note> = {}): Note => ({ ...unverified(), slug, body: `\nBody of ${slug}.\n`, extra: {}, ...extra });
const answer = (a: object) => JSON.stringify(a);

function distillWith(notes: Note[], ask: Ask, costCap = 1) {
  const log: string[] = [];
  const run = distillUnverified({
    notes: [area, webArea, ...notes],
    diff: ["src/a.ts"],
    diffText: "DIFF-TEXT",
    read,
    ask,
    model: MODEL,
    costCap,
    now: "2026-12-29",
    story: "S18",
    log: (line) => log.push(line),
  });
  return { run, log };
}

test("distillUnverified sends only unverified, unvetoed fact and decision notes in touched areas, in id order", async () => {
  // Arrange: one eligible note per kind plus four that must be skipped
  const notes = [
    fact("c-decision", { type: "decision" }),
    fact("a-fact"),
    fact("vetoed", { extra: { vetoed: "wrong" } }),
    fact("active", { status: "active" }),
    fact("elsewhere", { area: "web" }),
    fact("a-correction", { type: "correction", category: "style" }),
  ];
  const prompts: string[] = [];
  const ask: Ask = async (_system, prompt) => {
    prompts.push(prompt);
    return { text: answer({ action: "confirm", citations: [CITE] }), costUsd: 0.01 };
  };

  // Act
  const { run } = distillWith(notes, ask);
  const result = await run;

  // Assert: asked in id order, and each prompt carries note, citations, diff and cited file text
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Body of c-decision\./, "decisions/ sorts before notes/");
  assert.match(prompts[1], /Body of a-fact\./);
  assert.match(prompts[0], /src\/a\.ts/);
  assert.match(prompts[0], /DIFF-TEXT/);
  assert.match(prompts[0], /const d = 4;/);
  assert.equal(result.changed.length, 2);
  assert.equal(Math.round(result.spentUsd * 100) / 100, 0.02);
  assert.equal(result.stopped, null);
});

test("distillUnverified lands each answer kind, and leaves a note on a garbage reply or a throw", async () => {
  // Arrange: five notes in id order, one answer each
  const notes = ["n1-confirm", "n2-rewrite", "n3-garbage", "n4-throws", "n5-supersede"].map((slug) => fact(slug));
  const replies: Record<string, () => { text: string; costUsd: number }> = {
    "n1-confirm": () => ({ text: answer({ action: "confirm", citations: [CITE] }), costUsd: 0.01 }),
    "n2-rewrite": () => ({ text: answer({ action: "rewrite", body: "Fresh.", citations: [CITE] }), costUsd: 0.01 }),
    "n3-garbage": () => ({ text: "I cannot say", costUsd: 0.01 }),
    "n4-throws": () => {
      throw Object.assign(new Error("boom"), { costUsd: 0.02 });
    },
    "n5-supersede": () => ({ text: answer({ action: "supersede", slug: "n5-new", body: "New.", citations: [CITE] }), costUsd: 0.01 }),
  };
  const ask: Ask = async (_system, prompt) => replies[/Body of (n\d-\w+)\./.exec(prompt)![1]]();

  // Act
  const { run, log } = distillWith(notes, ask);
  const result = await run;

  // Assert: the run goes on past the bad two; the failed call's reported cost is counted and logged
  assert.deepEqual(
    result.changed.map((c) => [c.note.slug, c.why]),
    [["n1-confirm", "confirmed"], ["n2-rewrite", "rewritten"], ["n5-new", "superseded"], ["n5-supersede", "retired"]],
  );
  assert.equal(Math.round(result.spentUsd * 100) / 100, 0.06);
  assert.equal(result.stopped, null);
  assert.ok(log.some((line) => line.includes("boom")));
});

test("distillUnverified stops before a call the cap cannot cover and keeps what it has", async () => {
  // Arrange: three notes; each call costs $0.30 and its worst case is $0.50, so a $1.00 cap fits two
  const notes = ["n1", "n2", "n3"].map((slug) => fact(slug));
  let calls = 0;
  const ask: Ask = async () => {
    calls++;
    return { text: answer({ action: "confirm", citations: [CITE] }), costUsd: 0.3 };
  };

  // Act
  const { run, log } = distillWith(notes, ask, 1);
  const result = await run;

  // Assert
  assert.equal(calls, 2);
  assert.deepEqual(result.changed.map((c) => c.note.slug), ["n1", "n2"]);
  assert.equal(result.stopped, "cap");
  assert.equal(Math.round(result.spentUsd * 100) / 100, 0.6);
  assert.equal(log[0], "cost cap $1.00");
  assert.ok(log.some((line) => line.startsWith("stopped at cap")));
  assert.equal(log[log.length - 1], "spent $0.6000");
});

const changeOf = (slug: string, body: string, why: "confirmed" | "rewritten" | "superseded" | "retired") => ({
  note: { ...emptyNote(slug, "fact", "2026-12-01"), body },
  why,
});

test("renderMergeChanges lists kind, id, first line of the body and story, or says none", () => {
  // Arrange + Act
  const section = renderMergeChanges(
    [changeOf("a-fact", "\nFirst line.\nSecond line.\n", "rewritten"), changeOf("b-fact", "Kept.", "confirmed")],
    "S18",
  );

  // Assert
  assert.ok(section.startsWith("## Changed at last merge\n"));
  assert.match(section, /rewritten.*notes\/a-fact.*First line\..*S18/);
  assert.match(section, /confirmed.*notes\/b-fact.*Kept\..*S18/);
  assert.ok(!section.includes("Second line."));
  assert.match(renderMergeChanges([], "S18"), /^## Changed at last merge\n\nNone this merge\.\n?$/);
});

test("writeMergeChanges replaces the section, keeps the rest of SUMMARY.md and creates it when missing", () => {
  // Arrange: a SUMMARY.md with sections on both sides of an old one
  const root = mkdtempSync(join(tmpdir(), "distill-summary-"));
  mkdirSync(join(root, MEMORY_DIR), { recursive: true });
  const file = join(root, MEMORY_DIR, "SUMMARY.md");
  writeFileSync(file, "# Memory\n\n## Changed at last merge\n\n- old entry\n\n## Top corrections\n\nNone yet.\n");

  // Act
  writeMergeChanges(root, [changeOf("a-fact", "New line.", "confirmed")], "S18");

  // Assert
  const text = readFileSync(file, "utf8");
  assert.equal(text.split("## Changed at last merge").length, 2, "replaced, not appended");
  assert.ok(!text.includes("old entry"));
  assert.match(text, /New line\./);
  assert.ok(text.startsWith("# Memory\n"));
  assert.match(text, /## Top corrections\n\nNone yet\./);

  // Act: no SUMMARY.md at all
  const bare = mkdtempSync(join(tmpdir(), "distill-summary-"));
  writeMergeChanges(bare, [], "S18");

  // Assert
  assert.match(readFileSync(join(bare, MEMORY_DIR, "SUMMARY.md"), "utf8"), /^## Changed at last merge\n\nNone this merge\./);
});
