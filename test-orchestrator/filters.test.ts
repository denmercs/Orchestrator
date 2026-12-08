import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { globEscape, lineFilters } from "./filters.ts";

const withSpec = (source: string, run: (root: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), "testorch-filters-"));
  try {
    writeFileSync(join(root, "a.test.ts"), source);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("lineFilters turns file:line into the path plus an end-anchored titles pattern", () => {
  withSpec(`import { test } from "node:test";\ntest("adds (1) up", () => {});\n`, (root) => {
    const { paths, titles } = lineFilters(root, ["a.test.ts:2"]);
    assert.deepEqual(paths, ["a.test.ts"]);
    assert.equal(titles, "(^| )(adds \\(1\\) up)$");
  });
});

test("lineFilters drops the titles when a line cannot be read, and keeps bare paths as they are", () => {
  withSpec(`test("one", () => {});\n`, (root) => {
    assert.deepEqual(lineFilters(root, ["a.test.ts:1", "a.test.ts:99"]), { paths: ["a.test.ts"], titles: undefined });
    assert.deepEqual(lineFilters(root, ["a.test.ts"]), { paths: ["a.test.ts"], titles: undefined });
  });
});

test("globEscape escapes every glob metacharacter so a path matches only itself", () => {
  assert.equal(globEscape("src/[id]/(group)/a*b?.test.ts"), "src/\\[id\\]/\\(group\\)/a\\*b\\?.test.ts");
  assert.equal(globEscape("x{1,2}!y"), "x\\{1,2\\}\\!y");
  assert.equal(globEscape("plain/path.test.ts"), "plain/path.test.ts");
});
