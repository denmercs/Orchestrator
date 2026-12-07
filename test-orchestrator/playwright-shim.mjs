// Stands in for `@playwright/test` in repo specs (see playwright-hook.mjs). It re-exports the real package, with `test`
// extended so every test's page blocks hosts outside the allow-list and records the repo functions the test ran.
import { appendFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { test as base } from "@playwright/test";

export * from "@playwright/test";

const controls = JSON.parse(process.env.TESTORCH_CONTROLS ?? "{}");
const allowHosts = new Set(controls.allowHosts ?? []);
const dump = process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP;
const root = (process.env.TEST_ORCHESTRATOR_ROOT ?? process.cwd()).replaceAll("\\", "/");

// "http://localhost:4173/price.js" -> "price.js" when that file is in the repo (how Vite dev and static servers serve it).
const repoFile = (url) => {
  if (!/^https?:/.test(url)) return undefined;
  const path = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, "");
  const full = join(root, path).replaceAll("\\", "/");
  return path && !path.includes("..") && !path.includes("node_modules/") && existsSync(full) ? path : undefined;
};

export const test = base.extend({
  page: async ({ page, context }, use, testInfo) => {
    await context.route("**/*", (route) => {
      const { hostname } = new URL(route.request().url());
      return allowHosts.has(hostname) ? route.fallback() : route.abort();
    });
    // `context.route` does not see WebSockets, so they get their own block.
    await context.routeWebSocket("**/*", (ws) => (allowHosts.has(new URL(ws.url()).hostname) ? ws.connectToServer() : ws.close()));
    if (dump) await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await use(page);
    if (!dump) return;
    const entries = await page.coverage.stopJSCoverage().catch(() => []);
    const functions = new Set();
    for (const script of entries) {
      const file = repoFile(script.url);
      if (!file) continue;
      for (const fn of script.functions) if (fn.functionName && fn.ranges[0].count > 0) functions.add(`${file}#${fn.functionName}`);
    }
    const file = relative(root, testInfo.file).replaceAll("\\", "/");
    // titlePath is [file under testDir, ...describe titles, test title]; the id swaps the file for its repo-relative path.
    const names = testInfo.titlePath.slice(1);
    const entry = { id: `${file} > ${names.join(" ")}`, file, line: testInfo.line, functions: [...functions].sort() };
    appendFileSync(dump, `${JSON.stringify(entry)}\n`);
  },
});
