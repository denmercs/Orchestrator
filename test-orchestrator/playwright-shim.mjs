// Stands in for `@playwright/test` in repo specs (see playwright-hook.mjs). It re-exports the real package, with `test`
// extended so every test's page blocks hosts outside the allow-list and records the repo functions the test ran.
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test as base } from "@playwright/test";
import { hitsOf } from "./coverage-map.mjs";
import { blockOutsideHosts } from "./playwright-block.mjs";
import { markShimLoaded } from "./playwright-marker.mjs";
import { annotate, watchPage } from "./playwright-runtime.mjs";

export * from "@playwright/test";

const controls = JSON.parse(process.env.TESTORCH_CONTROLS ?? "{}");
const allowHosts = new Set(controls.allowHosts ?? []);
const dump = process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP;
const root = (process.env.TEST_ORCHESTRATOR_ROOT ?? process.cwd()).replaceAll("\\", "/");

// The adapter checks the marker file after the run (see spawnPlaywrightWith).
markShimLoaded(process.env);

const serverDir = process.env.TEST_ORCHESTRATOR_SERVER_COVERAGE;

// Calls a server preload control endpoint (see server-coverage.mjs) on every listed port; unreachable or stale ports are skipped.
async function controlServers(action) {
  const results = [];
  if (!serverDir || !existsSync(serverDir)) return results;
  for (const name of readdirSync(serverDir).filter((f) => f.endsWith(".port"))) {
    try {
      const port = readFileSync(join(serverDir, name), "utf8").trim();
      const response = await fetch(`http://127.0.0.1:${port}/${action}`, { method: "POST", signal: AbortSignal.timeout(5000) });
      if (response.ok) results.push(await response.json());
    } catch {}
  }
  return results;
}

// What the page fixture saw per test; the auto fixture below merges it with the server's hits and writes the entry.
const browserHits = new WeakMap();

export const test = base.extend({
  page: async ({ page, context }, use, testInfo) => {
    const blocked = await blockOutsideHosts(context, allowHosts);
    const runtime = watchPage(page, blocked);
    if (dump) await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await use(page);
    annotate(testInfo, runtime);
    if (!dump) return;
    const entries = await page.coverage.stopJSCoverage().catch(() => []);
    // A `sourceMappingURL=` reference is fetched from Node (not the page); a failed fetch skips that map.
    const maps = new Map();
    for (const script of entries) {
      const ref = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(script.source ?? "")?.[1];
      if (!ref || ref.startsWith("data:")) continue;
      try {
        const response = await fetch(new URL(ref, script.url));
        if (response.ok) maps.set(script.url, await response.text());
      } catch {}
    }
    browserHits.set(testInfo, hitsOf(entries, { root, sourceMapOf: (script) => maps.get(script.url) }));
  },
  // Wraps every test, with or without a page, so a test that only uses `request` still records its server hits.
  _coverage: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a test uses from this destructuring pattern; a named parameter makes it throw
    async ({}, use, testInfo) => {
      if (!dump) return use();
      await controlServers("reset");
      await use();
      const servers = await controlServers("take");
      const browser = browserHits.get(testInfo) ?? { functions: [], lines: [], blocks: [] };
      const merge = (key) => [...new Set([...browser[key], ...servers.flatMap((s) => s[key] ?? [])])].sort();
      const file = relative(root, testInfo.file).replaceAll("\\", "/");
      // titlePath is [file under testDir, ...describe titles, test title]; the id swaps the file for its repo-relative path.
      const names = testInfo.titlePath.slice(1);
      const entry = { id: `${file} > ${names.join(" ")}`, file, line: testInfo.line, functions: merge("functions"), lines: merge("lines"), blocks: merge("blocks") };
      appendFileSync(dump, `${JSON.stringify(entry)}
`);
    },
    { auto: true },
  ],
});
