import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SKILLS = dirname(fileURLToPath(import.meta.url));

function skillFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? skillFiles(join(dir, e.name)) : e.name === "SKILL.md" ? [join(dir, e.name)] : [],
  );
}

// A `cd` in a step leaves the agent's shell in that folder, so later relative paths in the
// same skill land in the wrong place. A command span that cds must wrap it in a subshell.
test("a SKILL.md command that cds runs it in a subshell", () => {
  const bare = [];
  for (const file of skillFiles(SKILLS)) {
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/`cd [^`]*`/.test(line)) bare.push(`${relative(SKILLS, file)}:${i + 1}`);
    });
  }
  assert.deepEqual(bare, []);
});
