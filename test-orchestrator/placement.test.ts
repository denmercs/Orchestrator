import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// An import (static, re-export or dynamic) whose path goes into test-orchestrator/.
const orchestratorImport = /(?:from|import)\s*\(?\s*["'][^"']*test-orchestrator\//;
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

test("the import guard matches real imports of test-orchestrator/ and nothing else", () => {
  // Arrange: samples a regex typo would get wrong, so the guard below cannot pass on an empty match.
  const imports = [
    'import { x } from "../test-orchestrator/core.ts";',
    'export * from "../test-orchestrator/core.ts";',
    'const m = await import("../test-orchestrator/core.ts");',
  ];
  const others = ['import { x } from "../shared/test-orchestrator-notes.ts";', 'const dir = "test-orchestrator";'];

  // Assert: every import form is caught; look-alikes are not.
  for (const line of imports) assert.ok(orchestratorImport.test(line), `should match: ${line}`);
  for (const line of others) assert.ok(!orchestratorImport.test(line), `should not match: ${line}`);
});

test("plugin code never imports from test-orchestrator/", () => {
  // Arrange: every source file the plugin ships: the root entry files plus server/, shared/ and client/.
  const rootEntries = ["index.client.ts", "index.client.tsx", "index.server.ts", "index.server.tsx"].filter((file) =>
    existsSync(join(root, file)),
  );
  const sources = [
    ...rootEntries,
    ...["server", "shared", "client"].flatMap((dir) =>
      (readdirSync(join(root, dir), { recursive: true }) as string[])
        .filter((file) => /\.tsx?$/.test(file))
        .map((file) => join(dir, file)),
    ),
  ];

  // Act: find those that mention the folder in an import path.
  const importers = sources.filter((file) => orchestratorImport.test(readFileSync(join(root, file), "utf8")));

  // Assert: there are sources to check, and none import the orchestrator.
  assert.ok(sources.length > 0, "expected to find plugin sources to scan");
  assert.ok(rootEntries.length > 0, "expected to scan the root entry files");
  assert.deepEqual(importers, []);
});

const contextTerms = [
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

// Checks the vocabulary file for the test orchestrator section and the eleven names later stories must reuse.
function checkContextPlacement(context: string) {
  // Act: cut out the section, from its heading to the next `## ` heading.
  const section = context.split(/^## Test orchestrator\r?$/m)[1]?.split(/^## /m)[0] ?? "";
  const index = context.split(/\r?\n/).find((line) => line.includes("Sections, in order:")) ?? "";

  // Assert: the section exists, is in the index, and bolds every term.
  assert.ok(section.length > 0, "CONTEXT.md needs a `## Test orchestrator` section");
  assert.ok(index.endsWith("Slack drawer · Test orchestrator."), "index line must list Test orchestrator last");
  for (const term of contextTerms) {
    assert.ok(section.includes(`**${term}**`), `section must bold **${term}**`);
  }
}

test("CONTEXT.md names the test orchestrator and bolds each of its terms", () => {
  // Arrange: the vocabulary file as checked out here (LF or CRLF).
  const context = readFileSync(join(root, "CONTEXT.md"), "utf8");

  // Act and assert: the placement check passes on it.
  checkContextPlacement(context);
});

test("the CONTEXT.md placement check passes on CRLF line endings", () => {
  // Arrange: the same file forced to CRLF, as a Windows checkout with core.autocrlf=true has it.
  const context = readFileSync(join(root, "CONTEXT.md"), "utf8").replace(/\r?\n/g, "\r\n");

  // Act and assert: CI checks out LF, so this copy is what keeps the check line-ending safe.
  checkContextPlacement(context);
});
