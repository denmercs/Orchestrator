import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = process.cwd();
const readJson = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));

test("test-orchestrator/ is type-checked and stays out of the published package", () => {
  // Arrange: the two files that decide what the gates cover and what ships.
  const tsconfig = readJson("tsconfig.json");
  const pkg = readJson("package.json");

  // Assert: typecheck covers the folder; the plugin package does not ship it.
  assert.ok(
    tsconfig.include.some((glob: string) => glob.startsWith("test-orchestrator/")),
    "tsconfig.json include must cover test-orchestrator/",
  );
  assert.ok(
    !pkg.files.some((entry: string) => entry.startsWith("test-orchestrator")),
    "package.json files must not list test-orchestrator/",
  );
});

test("plugin code never imports from test-orchestrator/", () => {
  // Arrange: every source file the plugin ships from server/, shared/ and client/.
  const sources = ["server", "shared", "client"].flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => join(dir, file)),
  );

  // Act: find those that mention the folder in an import path.
  const importers = sources.filter((file) =>
    /(?:from|import)\s*\(?\s*["'][^"']*test-orchestrator\//.test(readFileSync(join(root, file), "utf8")),
  );

  // Assert: there are sources to check, and none import the orchestrator.
  assert.ok(sources.length > 0, "expected to find plugin sources to scan");
  assert.deepEqual(importers, []);
});

test("CONTEXT.md names the test orchestrator and bolds each of its terms", () => {
  // Arrange: the vocabulary file and the eleven names later stories must reuse.
  const context = readFileSync(join(root, "CONTEXT.md"), "utf8");
  const terms = [
    "Orchestrator core",
    "Runner adapter",
    "Test map",
    "Diff analyzer",
    "Selector and scheduler",
    "Correlator",
    "Results history",
    "Reporter",
    "Summary",
    "Failure detail",
    "Root cause",
  ];

  // Act: cut out the section, from its heading to the next `## ` heading.
  const section = context.split(/^## Test orchestrator$/m)[1]?.split(/^## /m)[0] ?? "";
  const index = context.split("\n").find((line) => line.startsWith("It is long.")) ?? "";

  // Assert: the section exists, is in the index, and bolds every term.
  assert.ok(section.length > 0, "CONTEXT.md needs a `## Test orchestrator` section");
  assert.ok(index.endsWith("Slack drawer · Test orchestrator."), "index line must list Test orchestrator last");
  for (const term of terms) {
    assert.ok(section.includes(`**${term}**`), `section must bold **${term}**`);
  }
});
