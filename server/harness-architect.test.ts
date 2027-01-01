import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { architectPrompt } from "./harness-architect";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "architect-prompt-"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const prompt = () =>
  architectPrompt({
    root,
    epicPath: ".harness/initiatives/x/phases/1-a",
    initiativePath: ".harness/initiatives/x",
    initiative: "X",
    tracker: "local",
    number: "1",
    phase: "P1",
    title: "A",
  });

test("a repo with CONTEXT.md and docs/context gets the index in the read line, the long-file note and the vocabulary line", () => {
  // Arrange
  writeFileSync(join(root, "CONTEXT.md"), "# terms\n");
  mkdirSync(join(root, "docs/context"), { recursive: true });

  // Act
  const text = prompt();

  // Assert: today's wording, pinned
  assert.ok(
    text.includes(
      "- The repo's AGENTS.md, CLAUDE.md, CONTEXT.md (an index; its terms live in docs/context/), docs/adr/, package or build files, entry points.\n" +
        "  When a file is long (an area file under docs/context/ can be), search it for the terms this phase\n" +
        "  touches and read only those sections.",
    ),
  );
  assert.ok(text.includes("Prefer the repo's own names for domain concepts (CONTEXT.md, README) over invented ones."));
});

test("a repo with neither names neither file anywhere in the prompt, and keeps the other sections", () => {
  // Act
  const text = prompt();

  // Assert
  assert.doesNotMatch(text, /CONTEXT\.md/);
  assert.doesNotMatch(text, /docs\/context/);
  assert.ok(text.includes("- The repo's AGENTS.md, CLAUDE.md, docs/adr/, package or build files, entry points."));
  assert.ok(text.includes("Prefer the repo's own names for domain concepts (README) over invented ones."));
  for (const heading of ["## Tracker", "## This phase", "## Read before writing", "# How to plan a phase's architecture", "## Decision loop"]) {
    assert.ok(text.includes(heading), heading);
  }
});

test("docs/context without CONTEXT.md keeps the long-file note but drops the index", () => {
  // Arrange
  mkdirSync(join(root, "docs/context"), { recursive: true });

  // Act
  const text = prompt();

  // Assert
  assert.doesNotMatch(text, /CONTEXT\.md/);
  assert.ok(text.includes("When a file is long (an area file under docs/context/ can be), search it"));
});

test("CONTEXT.md without docs/context names the index plainly and has no long-file note", () => {
  // Arrange
  writeFileSync(join(root, "CONTEXT.md"), "# terms\n");

  // Act
  const text = prompt();

  // Assert
  assert.ok(text.includes("CLAUDE.md, CONTEXT.md, docs/adr/"));
  assert.doesNotMatch(text, /docs\/context/);
});
