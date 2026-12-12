import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Keeps CONTEXT.md (the index) and docs/context/*.md (the area files) in step, so a new term can't lose its index line.
const here = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(path, "utf8").split(/\r?\n/);
const indexLines = read(join(here, "..", "..", "CONTEXT.md"));
const areaFiles = readdirSync(here).filter((f) => f.endsWith(".md")).sort();
const headingsOf = (lines: string[]) => lines.flatMap((l) => /^## (.*?)\s*$/.exec(l)?.[1] ?? []);

// `- **Term** · docs/context/<area>.md · <gist>`
const entries = indexLines.flatMap((l) => {
  const m = /^- \*\*(.+?)\*\* · (docs\/context\/[^\s·]+\.md) · (.+)$/.exec(l);
  return m ? [{ term: m[1], file: m[2], gist: m[3] }] : [];
});

test("CONTEXT.md is a short index with its title, purpose, how-to-read note and Phase 1 rule", () => {
  // Arrange and act: read the real index.
  const bytes = Buffer.byteLength(indexLines.join("\n"));
  // Assert: small enough to read whole, and the parts that stay are still there.
  assert.ok(bytes < 15 * 1024, `CONTEXT.md is ${bytes} bytes; the index must stay under 15 KB`);
  assert.equal(indexLines[0], "# Orchestrator: vocabulary");
  assert.match(indexLines.join("\n"), /update the term's file in docs\/context\/ and its index line/);
  assert.ok(headingsOf(indexLines).includes("How to read this"), "missing the How to read this note");
  assert.ok(headingsOf(indexLines).includes("Phase 1 rule"), "missing ## Phase 1 rule");
});

test("each area file starts with its title and a pointer back to the index", () => {
  assert.ok(areaFiles.length > 0, "docs/context has no area files");
  for (const f of areaFiles) {
    const lines = read(join(here, f));
    assert.match(lines[0], /^# \S/, `${f} must start with # <Area>`);
    assert.ok(lines.slice(1, 4).some((l) => l.includes("Part of the vocabulary; index in CONTEXT.md")), `${f} lacks the index note`);
  }
});

test("every heading in the area files sits in exactly one file and has exactly one index line naming it", () => {
  const owners = new Map<string, string[]>();
  for (const f of areaFiles) {
    for (const h of headingsOf(read(join(here, f)))) owners.set(h, [...(owners.get(h) ?? []), `docs/context/${f}`]);
  }
  assert.ok(owners.size > 0, "no headings found in docs/context");
  for (const [heading, files] of owners) {
    assert.deepEqual(files, [files[0]], `"${heading}" appears in more than one file: ${files.join(", ")}`);
    const lines = entries.filter((e) => e.term === heading);
    assert.equal(lines.length, 1, `"${heading}" needs exactly one index line, found ${lines.length}`);
    assert.equal(lines[0].file, files[0], `index line for "${heading}" names ${lines[0].file}, but it lives in ${files[0]}`);
  }
});

test("the index has no term line for a heading that doesn't exist", () => {
  const known = new Set(areaFiles.flatMap((f) => headingsOf(read(join(here, f)))));
  const stale = entries.filter((e) => !known.has(e.term)).map((e) => e.term);
  assert.deepEqual(stale, []);
  assert.ok(entries.length > 0, "the index has no term lines");
});
