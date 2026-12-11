// Starts the Control Room on 127.0.0.1 with a block-level coverage fixture: one file with tested (green), half-tested (yellow)
// and untested (grey) lines, built through the real reader (`fileLines`) from a map with `blocks`. Prints the URL and waits.
// Usage: node --import ./test-support/register.mjs scripts/serve-coverage-fixture.mjs
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoard } from "../server/control-room-board.ts";
import { startConsoleServer } from "../server/console-server.ts";
import { fileLines } from "../server/coverage-reader.ts";
import { coverageFile, coveragePage } from "../shared/coverage-page.ts";

const source = [
  "export function label(n) {",
  "  if (n < 0) return \"neg\";",
  "  const size = n > 5 ? \"big\" : \"small\";",
  "  if (n === 0) {",
  "    return \"zero\";",
  "  }",
  "  return size;",
  "}",
].join("\n");
const map = {
  version: 1,
  tests: { "label.test.ts > small positives": { line: 1, functions: ["src/label.ts#label"], layer: "unit" } },
  functions: { "src/label.ts#label": { file: "src/label.ts", name: "label", start: 1, end: 8 } },
  // Line 2 ran but its return did not (partly run), line 3 lost its "big" arm, lines 4-6 never ran.
  blocks: { "src/label.ts": [[2, 2, 1], [3, 3, 1], [4, 6, 1]] },
};
const lines = fileLines("src/label.ts", source, map).map((l) => ({ ...l, changed: l.n >= 2 && l.n <= 6, branches: l.branches ?? null }));
const answer = {
  source: "worktree",
  granularity: "block",
  map: { commit: "8f4b5441d1", builtAt: new Date().toISOString() },
  reason: null,
  files: [{ path: "src/label.ts", code: true, pct: null, untestedChanged: lines.filter((l) => l.changed && l.gutter === "untested").length, lines }],
};
const dir = mkdtempSync(join(tmpdir(), "coverage-fixture-"));
const repo = join(dir, "repo");
const server = await startConsoleServer({
  port: 0,
  stateFile: join(dir, "control-room.json"),
  webDir: new URL("../web/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
  board: async () => buildBoard({ repos: [repo], connected: true, rows: [], baseCap: 10, adopted: () => false, repoUrls: {} }),
  coverage: async (route, params) => {
    const filters = { scope: params.scope ?? "changed", layer: params.layer ?? "both", sort: params.sort ?? "untested-changed" };
    return route === "summary" ? coveragePage(answer, filters) : coverageFile(answer, filters.layer, { half: params.half === "1" });
  },
  activity: () => [],
  act: async () => ({ ok: false, reason: "fixture" }),
});
console.log(server.url);
process.on("SIGTERM", () => server.stop().then(() => process.exit(0)));
