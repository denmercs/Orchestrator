import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { citationHash, MEMORY_DIR, noteId, parseNote, readMemory, writeNote, type Flag, type Note } from "./memory";
import { mergedDiff, mergeUpkeep, upkeep, type UpkeepInput } from "./memory-upkeep";

const NOW = "2026-12-29T10:00:00.000Z";

function note(over: Partial<Note> = {}): Note {
  return {
    slug: "a-note",
    type: "fact",
    steps: [],
    area: null,
    files: [],
    citations: [],
    verified_at: null,
    last_used: null,
    status: "active",
    learned_in: [],
    supports: [],
    supersedes: [],
    superseded_by: [],
    globs: [],
    category: null,
    count: 0,
    evidence: [],
    extra: { last_used_merge: "10" },
    body: "The seam lives here.\n",
    ...over,
  };
}

const LINES = ["alpha", "beta", "gamma", "delta", "epsilon"];
const text = (lines: string[]) => lines.join("\n");
// A note citing lines 2-3 of server/a.ts as `LINES` has them.
const cite = (over: Partial<Note> = {}) =>
  note({
    citations: [{ path: "server/a.ts", from: 2, to: 3, hash: citationHash(LINES.slice(1, 3)) }],
    files: ["server/a.ts"],
    ...over,
  });

function run(notes: Note[], over: Partial<UpkeepInput> = {}) {
  return upkeep({ notes, files: {}, diff: [], loaded: [], flags: [], reports: [], mergedCount: 11, now: NOW, ...over });
}

test("unchanged cited lines stamp verified_at and keep the citation", () => {
  const changes = run([cite()], { diff: ["server/a.ts"], files: { "server/a.ts": text([...LINES, "appended"]) } });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].why, "verified");
  assert.equal(changes[0].note.verified_at, NOW);
  assert.equal(changes[0].note.status, "active");
  assert.deepEqual(changes[0].note.citations, cite().citations);
});

test("cited lines that moved are re-cited with the same hash", () => {
  // Arrange: the cited lines now sit two lines lower
  // Act
  const changes = run([cite()], { diff: ["server/a.ts"], files: { "server/a.ts": text(["new top", "another", ...LINES]) } });
  // Assert: re-cited at the new lines, same hash, still active
  assert.equal(changes[0].why, "recited");
  assert.deepEqual(changes[0].note.citations, [{ path: "server/a.ts", from: 4, to: 5, hash: cite().citations[0].hash }]);
  assert.equal(changes[0].note.verified_at, NOW);
  assert.equal(changes[0].note.status, "active");
});

test("cited lines that were edited make the note unverified", () => {
  const edited = ["alpha", "beta changed", "gamma", "delta", "epsilon"];
  const changes = run([cite()], { diff: ["server/a.ts"], files: { "server/a.ts": text(edited) } });
  assert.equal(changes[0].why, "unverified");
  assert.equal(changes[0].note.status, "unverified");
  assert.equal(changes[0].note.verified_at, null);
});

test("a cited file that was deleted makes the note unverified", () => {
  const changes = run([cite()], { diff: ["server/a.ts"], files: { "server/a.ts": null } });
  assert.equal(changes[0].note.status, "unverified");
});

test("a note with only a files list unverifies when that file is deleted", () => {
  const changes = run([note({ files: ["server/a.ts"] })], { diff: ["server/a.ts"], files: { "server/a.ts": null } });
  assert.equal(changes[0].note.status, "unverified");
});

test("a candidate whose cited file was deleted stays a candidate but loses its verification", () => {
  // Arrange: Phase 3 activation relies on candidates staying quarantined
  const candidate = cite({ status: "candidate", verified_at: "2026-01-01T00:00:00.000Z" });
  // Act
  const changes = run([candidate], { diff: ["server/a.ts"], files: { "server/a.ts": null } });
  // Assert
  assert.equal(changes[0].note.status, "candidate");
  assert.equal(changes[0].note.verified_at, null);
});

test("a note on an untouched file gets no change", () => {
  const changes = run([cite()], { diff: ["server/other.ts"], files: { "server/other.ts": "x" } });
  assert.deepEqual(changes, []);
});

test("a correction is re-verified like any other note", () => {
  const correction = cite({ type: "correction", category: "scope", count: 2, slug: "keep-scope" });
  const changes = run([correction], { diff: ["server/a.ts"], files: { "server/a.ts": text(["x", ...LINES]) } });
  assert.equal(changes[0].why, "recited");
  assert.equal(noteId(changes[0].note), "corrections/scope/keep-scope");
  assert.equal(changes[0].note.count, 2);
});

const LOADED_NOTE = (over: Partial<Note> = {}) => cite({ slug: "loaded-one", body: "Retries stop after three tries.\n", ...over });
const LOADED_ID = "notes/loaded-one";

test("a flagged note becomes unverified even when its hash still matches", () => {
  const changes = run([LOADED_NOTE()], {
    flags: [{ note: LOADED_ID, citation: "server/a.ts:2-3", reason: "moved" }],
    diff: ["server/a.ts"],
    files: { "server/a.ts": text(LINES) },
  });
  assert.equal(changes[0].why, "flagged");
  assert.equal(changes[0].note.status, "unverified");
});

const REREAD: Flag = { note: LOADED_ID, citation: "", reason: "reread" };

test("a reread flag keeps the status and counts a reread", () => {
  const changes = run([LOADED_NOTE()], { flags: [REREAD], loaded: [LOADED_ID] });
  assert.equal(changes[0].why, "reread");
  assert.equal(changes[0].note.status, "active");
  assert.equal(changes[0].note.extra.rereads, "1");
  assert.equal(changes[0].note.extra.reread_at, NOW);
});

test("two reread flags from one story count once", () => {
  const changes = run([LOADED_NOTE()], { flags: [REREAD, REREAD] });
  assert.equal(changes[0].note.extra.rereads, "1");
});

test("the third reread expires the note", () => {
  const two = run([LOADED_NOTE({ extra: { last_used_merge: "10", rereads: "1" } })], { flags: [REREAD] });
  assert.equal(two[0].note.status, "active");
  assert.equal(two[0].note.extra.rereads, "2");
  const changes = run([LOADED_NOTE({ extra: { last_used_merge: "10", rereads: "2" } })], { flags: [REREAD] });
  assert.equal(changes[0].why, "expired");
  assert.equal(changes[0].note.status, "expired");
  assert.equal(changes[0].note.extra.rereads, "3");
});

test("a moved flag still unverifies a note that also has a reread flag", () => {
  const changes = run([LOADED_NOTE()], { flags: [REREAD, { note: LOADED_ID, citation: "server/a.ts:2-3", reason: "moved" }] });
  assert.equal(changes[0].why, "flagged");
  assert.equal(changes[0].note.status, "unverified");
});

test("a flag names a note whether or not the story loaded it", () => {
  const changes = run([LOADED_NOTE()], { flags: [{ note: LOADED_ID, citation: "server/a.ts:2-3", reason: "missing" }] });
  assert.equal(changes[0].note.status, "unverified");
});

test("a report that starts with the note's first line unverifies a loaded note", () => {
  // Arrange: a loaded note and a report that quotes its first line
  // Act
  const changes = run([LOADED_NOTE()], {
    loaded: [LOADED_ID],
    reports: ["- Retries stop after three tries. — it is five now"],
    diff: ["server/a.ts"],
    files: { "server/a.ts": text(LINES) },
  });
  // Assert: the report unverifies the note even though its hash still matches
  assert.equal(changes[0].why, "reported");
  assert.equal(changes[0].note.status, "unverified");
});

test("a report that names the note's slug unverifies a loaded note", () => {
  const changes = run([LOADED_NOTE()], { loaded: [LOADED_ID], reports: ["- loaded-one is wrong about the retry count"] });
  assert.equal(changes[0].note.status, "unverified");
});

test("a report about a note the story did not load changes nothing", () => {
  const changes = run([LOADED_NOTE()], { loaded: [], reports: ["- loaded-one is wrong about the retry count"] });
  assert.deepEqual(changes, []);
});

test("a report that matches no note changes nothing", () => {
  // Arrange: a loaded note and a report about something else
  // Act
  const changes = run([LOADED_NOTE()], { loaded: [LOADED_ID], reports: ["- something unrelated entirely"] });
  // Assert: only the use stamp changes; the note stays active
  assert.deepEqual(changes.map((c) => c.why), ["used"]);
  assert.equal(changes[0].note.status, "active");
});

const stamped = (over: Partial<Note> & { merge?: string } = {}) => {
  const { merge, ...rest } = over;
  return note({ slug: "plain", extra: merge === undefined ? {} : { last_used_merge: merge }, ...rest });
};

test("a loaded note gets last_used and last_used_merge", () => {
  const changes = run([stamped({ merge: "3" })], { loaded: ["notes/plain"], mergedCount: 11 });
  assert.equal(changes[0].why, "used");
  assert.equal(changes[0].note.last_used, NOW);
  assert.equal(changes[0].note.extra.last_used_merge, "11");
});

test("a note citing a diff path counts as used", () => {
  const changes = run([cite({ extra: { last_used_merge: "3" } })], { diff: ["server/a.ts"], files: { "server/a.ts": text(LINES) } });
  assert.equal(changes[0].note.last_used, NOW);
  assert.equal(changes[0].note.extra.last_used_merge, "11");
});

test("a note never stamped starts its window now", () => {
  const changes = run([stamped()], { mergedCount: 40 });
  assert.equal(changes[0].note.extra.last_used_merge, "40");
  assert.equal(changes[0].note.status, "active");
});

test("expiry: 24 merges since use keeps the note, 25 expires it", () => {
  // Arrange: a note last used at merge 10
  // Act: upkeep at merge 34 (24 since use), then at merge 35 (25 since use)
  const kept = run([stamped({ merge: "10" })], { mergedCount: 34 });
  const expired = run([stamped({ merge: "10" })], { mergedCount: 35 });
  // Assert: kept at 24, expired (never removed) at 25
  assert.deepEqual(kept, []);
  assert.equal(expired[0].why, "expired");
  assert.equal(expired[0].note.status, "expired");
});

test("a used note does not expire however long ago it was last used", () => {
  const changes = run([stamped({ merge: "1" })], { loaded: ["notes/plain"], mergedCount: 90 });
  assert.equal(changes[0].note.status, "active");
  assert.equal(changes[0].note.extra.last_used_merge, "90");
});

test("corrections and candidates never expire", () => {
  const correction = stamped({ merge: "1", type: "correction", category: "scope", slug: "c" });
  const candidate = stamped({ merge: "1", status: "candidate", slug: "d" });
  assert.deepEqual(run([correction, candidate], { mergedCount: 90 }), []);
});

test("superseded and expired notes are left alone, and links survive every change", () => {
  const superseded = stamped({ merge: "1", status: "superseded", slug: "old", superseded_by: ["notes/new"] });
  const expired = stamped({ merge: "1", status: "expired", slug: "gone" });
  assert.deepEqual(run([superseded, expired], { mergedCount: 90, loaded: ["notes/old", "notes/gone"] }), []);
  const linked = stamped({ merge: "1", slug: "linked", superseded_by: ["notes/new"], supersedes: ["notes/older"] });
  const [change] = run([linked], { mergedCount: 90 });
  assert.equal(change.note.status, "expired");
  assert.deepEqual(change.note.superseded_by, ["notes/new"]);
  assert.deepEqual(change.note.supersedes, ["notes/older"]);
});

test("one upkeep never drops a note", () => {
  const notes = [stamped({ merge: "1", slug: "a" }), stamped({ merge: "1", slug: "b", status: "unverified" }), stamped({ slug: "c" })];
  const changed = run(notes, { mergedCount: 90 }).map((c) => c.note.slug);
  assert.deepEqual(changed.sort(), ["a", "b", "c"]);
});

// A repo root and a story worktree on disk, with one story file that loaded `notes/loaded-one`.
function merge() {
  const root = mkdtempSync(join(tmpdir(), "memory-upkeep-root-"));
  const worktree = mkdtempSync(join(tmpdir(), "memory-upkeep-wt-"));
  const put = (base: string, path: string, body: string) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), body);
  };
  const storyFile = join(root, "story.md");
  writeFileSync(storyFile, "---\nid: s1\nmemory_loaded: notes/loaded-one\n---\n\n# S1\n");
  put(worktree, "server/a.ts", text(["new top", ...LINES]));
  put(worktree, ".harness/state.md", "# S1\n\n## Memory reports\n- Retries stop after three tries. — it is five\n\n## Status\nimplement-done\n");
  const memory = (path: string) => join(root, MEMORY_DIR, path);
  const read = (id: string) => parseNote(readFileSync(memory(`${id}.md`), "utf8"), id.split("/").pop()!);
  const flagsFile = memory("flags.jsonl");
  return {
    root,
    worktree,
    storyFile,
    memory,
    read,
    flagsFile,
    put,
    run: (over: Partial<Parameters<typeof mergeUpkeep>[0]> = {}) =>
      mergeUpkeep({ root, worktree, story: "s1", storyFile, base: "origin/main", now: NOW, diffPaths: () => ["server/a.ts"], ...over }),
    done: () => {
      rmSync(root, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    },
  };
}

const merges = (m: ReturnType<typeof merge>) => readFileSync(m.memory("merges.jsonl"), "utf8").trim().split("\n");

test("mergeUpkeep logs the merge once, refreshes first, and applies reports, flags and re-cites", async () => {
  const m = merge();
  try {
    writeNote(m.root, cite({ slug: "loaded-one", body: "Retries stop after three tries.\n" }));
    writeNote(m.root, note({ slug: "flagged", body: "Another note.\n" }));
    writeFileSync(
      m.flagsFile,
      `${JSON.stringify({ note: "notes/flagged", citation: "x", reason: "moved", story: "s1", at: "t" })}\n${JSON.stringify({ note: "notes/other", citation: "y", reason: "moved", story: "s2", at: "t" })}\n`,
    );
    // The refresh runs before memory is read: a note it writes is upkept in the same merge.
    const refreshed: string[] = [];
    const refresh = async (worktree: string) => {
      refreshed.push(worktree);
      writeNote(m.root, cite({ slug: "fresh", status: "seeded", body: "Fresh seeded note.\n" }));
    };

    const result = await m.run({ refresh });

    assert.deepEqual(refreshed, [m.worktree]);
    assert.deepEqual(result.warnings, []);
    assert.equal(merges(m).length, 1);
    assert.equal(JSON.parse(merges(m)[0]).story, "s1");
    // The report unverified the loaded note; the flag unverified the other; the refreshed note was re-cited.
    assert.equal(m.read("notes/loaded-one").status, "unverified");
    assert.equal(m.read("notes/flagged").status, "unverified");
    assert.deepEqual(m.read("notes/fresh").citations.map((c) => [c.from, c.to]), [[3, 4]]);
    // Only this story's flag is gone.
    const flags = readFileSync(m.flagsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(flags.map((f) => f.story), ["s2"]);
    assert.equal(readMemory(m.root).notes.length, 3);
  } finally {
    m.done();
  }
});

test("a second mergeUpkeep for the same story does nothing", async () => {
  const m = merge();
  try {
    writeNote(m.root, note({ slug: "plain", extra: { last_used_merge: "0" } }));
    await m.run();
    const after = readFileSync(m.memory("notes/plain.md"), "utf8");
    writeFileSync(m.flagsFile, `${JSON.stringify({ note: "notes/plain", citation: "x", reason: "moved", story: "s1", at: "t" })}\n`);
    let refreshes = 0;

    const again = await m.run({ refresh: async () => void refreshes++ });

    assert.equal(refreshes, 0);
    assert.equal(merges(m).length, 1);
    assert.equal(readFileSync(m.memory("notes/plain.md"), "utf8"), after);
    assert.match(readFileSync(m.flagsFile, "utf8"), /notes\/plain/);
    assert.deepEqual(again.changed, []);
  } finally {
    m.done();
  }
});

test("a throwing refresh is a warning and upkeep still runs", async () => {
  const m = merge();
  try {
    writeNote(m.root, cite({ slug: "loaded-one", body: "Retries stop after three tries.\n" }));
    const result = await m.run({ refresh: async () => { throw new Error("analyzer down"); } });
    assert.match(result.warnings.join("\n"), /refresh failed: analyzer down/);
    assert.equal(m.read("notes/loaded-one").status, "unverified");
  } finally {
    m.done();
  }
});

test("mergeUpkeep runs distill after upkeep's writes, saves its changes and the SUMMARY section, and logs through log", async () => {
  // Arrange: a note the report unverifies; the fake distill rewrites it
  const m = merge();
  try {
    writeNote(m.root, cite({ slug: "loaded-one", body: "Retries stop after three tries.\n" }));
    writeNote(m.root, note({ slug: "plain", extra: {} }));
    const logged: string[] = [];
    const seen: { statuses: string[]; diff: string[]; diffText: string; line: string | null; story: string }[] = [];
    // The fake sees the notes as upkeep left them, so the note the report just unverified is in what it is sent.
    const distill: NonNullable<Parameters<typeof mergeUpkeep>[0]["distill"]> = async (input) => {
      seen.push({
        statuses: input.notes.filter((n) => n.slug === "loaded-one").map((n) => n.status),
        diff: input.diff,
        diffText: input.diffText,
        line: input.read("server/a.ts")?.split("\n")[0] ?? null,
        story: input.story,
      });
      input.log("distill ran");
      const before = input.notes.find((n) => n.slug === "loaded-one")!;
      return [{ note: { ...before, status: "active", body: "Retries stop after five tries.\n" }, why: "rewritten" }];
    };

    // Act
    const result = await m.run({ distill, diffText: () => "diff --git a/server/a.ts b/server/a.ts", log: (line) => logged.push(line) });

    // Assert: distill saw the post-upkeep notes; its change is saved and listed; use stamps are not listed
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(seen, [{ statuses: ["unverified"], diff: ["server/a.ts"], diffText: "diff --git a/server/a.ts b/server/a.ts", line: "new top", story: "s1" }]);
    assert.deepEqual(logged, ["distill ran"]);
    assert.equal(m.read("notes/loaded-one").status, "active");
    assert.match(m.read("notes/loaded-one").body, /five tries/);
    assert.ok(result.changed.some((c) => c.why === "rewritten"));
    const summary = readFileSync(m.memory("SUMMARY.md"), "utf8");
    assert.match(summary, /## Changed at last merge/);
    assert.match(summary, /rewritten: notes\/loaded-one: Retries stop after five tries\. \(s1\)/);
    assert.ok(result.changed.some((c) => c.why === "used"), "upkeep stamped a use");
    assert.ok(!/^- used:/m.test(summary), "use stamps stay out of the section");
  } finally {
    m.done();
  }
});

test("a throwing distill is a warning and upkeep's writes stand", async () => {
  // Arrange
  const m = merge();
  try {
    writeNote(m.root, cite({ slug: "loaded-one", body: "Retries stop after three tries.\n" }));
    // Act
    const result = await m.run({ distill: async () => { throw new Error("model down"); }, diffText: () => "" });
    // Assert
    assert.match(result.warnings.join("\n"), /distill failed: model down/);
    assert.equal(m.read("notes/loaded-one").status, "unverified");
    assert.match(readFileSync(m.memory("SUMMARY.md"), "utf8"), /reported: notes\/loaded-one/);
  } finally {
    m.done();
  }
});

test("a failing upkeep returns a warning, throws nothing, and keeps the flags", async () => {
  const m = merge();
  try {
    writeNote(m.root, note({ slug: "plain" }));
    const flag = `${JSON.stringify({ note: "notes/plain", citation: "x", reason: "moved", story: "s1", at: "t" })}\n`;
    writeFileSync(m.flagsFile, flag);
    const result = await m.run({ diffPaths: () => { throw new Error("no merge base"); } });
    assert.match(result.warnings.join("\n"), /upkeep failed: no merge base/);
    assert.equal(readFileSync(m.flagsFile, "utf8"), flag);
    assert.equal(m.read("notes/plain").status, "active");
  } finally {
    m.done();
  }
});

test("a story with no worktree is skipped with a warning", async () => {
  const m = merge();
  try {
    const result = await m.run({ worktree: null });
    assert.match(result.warnings.join("\n"), /no worktree/);
    assert.equal(existsSync(m.memory("merges.jsonl")), false);
  } finally {
    m.done();
  }
});

test("a story whose head is already on the base branch is still re-cited from the merge commit", async () => {
  // Arrange: the story moved the cited lines; a fetch then put its merge on `main`, so the merge base is HEAD
  const m = merge();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: m.worktree, encoding: "utf8" }).trim();
  const write = (body: string) => writeFileSync(join(m.worktree, "server", "a.ts"), body);
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    write(text(LINES));
    git("add", "server/a.ts");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "story");
    write(text(["new top", ...LINES]));
    git("commit", "-q", "-am", "story");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge story", "story");
    const mergeCommit = git("rev-parse", "HEAD");
    git("checkout", "-q", "story");
    writeNote(m.root, cite({ slug: "cited-one", body: "Cites a.ts.\n" }));
    // Act
    const result = await mergeUpkeep({ root: m.root, worktree: m.worktree, story: "s1", storyFile: m.storyFile, base: "main", now: NOW, mergeCommit });
    // Assert: the citation moved down one line and was re-cited, not left stale
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(m.read("notes/cited-one").citations.map((c) => [c.from, c.to]), [[3, 4]]);
  } finally {
    m.done();
  }
});

test("mergeUpkeep counts a reread flag on the note and drops the story's reread flags", async () => {
  const m = merge();
  try {
    writeNote(m.root, note({ slug: "plain", body: "Plain note.\n" }));
    writeFileSync(
      m.flagsFile,
      `${JSON.stringify({ note: "notes/plain", citation: "", reason: "reread", story: "s1", step: "implement", started: "t0", at: "t" })}\n${JSON.stringify({ note: "notes/plain", citation: "", reason: "reread", story: "s2", step: "plan", started: "t1", at: "t" })}\n`,
    );
    await m.run();
    const plain = m.read("notes/plain");
    assert.equal(plain.status, "active");
    assert.equal(plain.extra.rereads, "1");
    const flags = readFileSync(m.flagsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(flags.map((f) => f.story), ["s2"]);
  } finally {
    m.done();
  }
});

test("mergedDiff prints the story's diff against the base, or the merge commit's diff once the base holds the story", () => {
  // Arrange: a story branch that adds one line to a.ts, then merged into main
  const m = merge();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: m.worktree, encoding: "utf8" }).trim();
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(m.worktree, "server", "a.ts"), text(LINES));
    git("add", "server/a.ts");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "story");
    writeFileSync(join(m.worktree, "server", "a.ts"), text(["added line", ...LINES]));
    git("commit", "-q", "-am", "story");

    // Act + Assert: plain range, the base has not moved
    const plain = mergedDiff(m.worktree, "main");
    assert.match(plain, /^\+added line$/m);

    // Act + Assert: after the merge lands on main, the merge commit's diff still carries the story's change
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge story", "story");
    const mergeCommit = git("rev-parse", "HEAD");
    git("checkout", "-q", "story");
    assert.equal(mergedDiff(m.worktree, "main"), "", "without the merge commit the diff is empty");
    assert.match(mergedDiff(m.worktree, "main", mergeCommit), /^\+added line$/m);
  } finally {
    m.done();
  }
});
