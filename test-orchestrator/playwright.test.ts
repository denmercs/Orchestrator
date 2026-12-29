import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { resolveMappedLines } from "./mapped-coverage.ts";
import { playwrightAdapter } from "./playwright.ts";
import { parseCoverageDump } from "./vitest.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { RunRequest, TestCoverage } from "./types.ts";

const fixtures = join(import.meta.dirname, "fixtures");
const read = (name: string) => readFileSync(join(fixtures, name), "utf8");

type Spec = { title: string; ok: boolean };
type Suite = { specs: Spec[]; suites?: Suite[] };
const specsOf = (suite: Suite): Spec[] => [...suite.specs, ...(suite.suites ?? []).flatMap(specsOf)];

test("the shop recordings plant the same formatPrice failure in both layers", () => {
  // Arrange: the four recordings, from one real Vitest run and one real Playwright run of the shop app.
  const vitest = JSON.parse(read("shop-vitest-report.json")) as { testResults: { assertionResults: { fullName: string; status: string }[] }[] };
  const playwright = JSON.parse(read("shop-playwright-report.json")) as { suites: Suite[] };
  const unitCoverage = parseCoverageDump(read("shop-vitest-coverage.json"));
  const e2eCoverage = parseCoverageDump(read("shop-playwright-coverage.json")).map((entry) => resolveMappedLines(entry, shopRoot)); // the recording carries source-mapped `lines`

  // Act: the failed test in each report, and the test each coverage dump says ran formatPrice.
  const unitFailed = vitest.testResults.flatMap((file) => file.assertionResults).filter((t) => t.status === "failed");
  const e2eSpecs = playwright.suites.flatMap(specsOf);
  const ran = (dump: TestCoverage[]) => dump.filter((t) => t.functions.includes("price.js#formatPrice")).map((t) => t.id);

  // Assert: one unit and one e2e test fail on the planted bug, and the e2e "pinned" test passes.
  assert.deepEqual(unitFailed.map((t) => t.fullName), ["price formats cents as dollars"]);
  assert.deepEqual(e2eSpecs.filter((s) => !s.ok).map((s) => s.title), ["shows the formatted price"]);
  assert.equal(e2eSpecs.find((s) => s.title === "pinned browser environment")?.ok, true);
  // Both dumps name the function, each for exactly the failing test (under the shared-utility line).
  assert.deepEqual(ran(unitCoverage), ["price.spec.js > price formats cents as dollars"]);
  assert.deepEqual(ran(e2eCoverage), ["e2e/shop.e2e.js > shop shows the formatted price"]);
});

test("the e2e recording carries the original line of the bundled formatPrice, which resolves to price.js#formatPrice", () => {
  // Arrange: the raw recording entry for the test that clicks "Show price"; the page runs a minified bundle with a source map.
  const dump = JSON.parse(read("shop-playwright-coverage.json")) as { id: string; functions: string[]; lines?: string[] }[];
  const entry = dump.find((t) => t.id === "e2e/shop.e2e.js > shop shows the formatted price")!;

  // Act: fold the recorded lines the way the adapter does.
  const resolved = resolveMappedLines(entry, shopRoot);

  // Assert: the shim recorded a price.js line (not a dist bundle function), and it names formatPrice.
  assert.ok(entry.lines?.some((l) => /^price\.js:\d+$/.test(l)), "no price.js line recorded");
  assert.ok(!entry.functions.some((f) => f.startsWith("dist/")), "bundle function leaked into the recording");
  assert.ok(resolved.functions.includes("price.js#formatPrice"));
});

test("the e2e recording's price test also ran the server's stock.js#inStock, and the pinned test ran no repo code", () => {
  // Arrange: the recorded entries, as the adapter returns them.
  const dump = parseCoverageDump(read("shop-playwright-coverage.json")).map((entry) => resolveMappedLines(entry, shopRoot));

  // Act
  const functionsOf = (id: string) => dump.find((t) => t.id === id)?.functions;

  // Assert: browser hit (via source map) and server hit (via the preload) sit in the same entry; the test that never clicks has neither.
  assert.deepEqual([...(functionsOf("e2e/shop.e2e.js > shop shows the formatted price") ?? [])].sort(), ["price.js#formatPrice", "stock.js#inStock"]);
  assert.deepEqual(functionsOf("e2e/shop.e2e.js > shop pinned browser environment"), []);
});

test("the recordings are portable: the checkout path is a placeholder, not a personal path", () => {
  // Arrange and act: every recording as text.
  const names = ["shop-vitest-report.json", "shop-vitest-coverage.json", "shop-playwright-report.json", "shop-playwright-coverage.json"];

  // Assert: none carries a user directory; the reports point at {{ROOT}} so replay can rebase them.
  for (const name of names) assert.ok(!/[/\\]Users[/\\]|\b[A-Z]:[/\\]/.test(read(name).replaceAll("{{ROOT}}", "")), `${name} leaks a local path`);
  assert.ok(read("shop-playwright-report.json").includes("{{ROOT}}/e2e/shop.e2e.js"));
  assert.ok(read("shop-vitest-report.json").includes("{{ROOT}}/price.spec.js"));
});

const shopRoot = resolve(fixtures, "shop-app");
// Replay stands in for spawning Playwright: the recorded report pointed at this checkout, and the recorded coverage when asked.
const replayShop = async (request?: RunRequest) => ({
  report: read("shop-playwright-report.json").replaceAll("{{ROOT}}", shopRoot.replaceAll("\\", "/")),
  coverage: request?.coverage ? parseCoverageDump(read("shop-playwright-coverage.json")) : undefined,
});

test("a replayed Playwright run parses into e2e results that line up with the coverage ids", async () => {
  // Act
  const adapter = playwrightAdapter({ spawn: replayShop });
  const outcome = await adapter.run({ root: shopRoot, tests: [], env: {}, controls: defaultControls, coverage: true });

  // Assert: the adapter is the e2e layer, and each result is the recorded test under a repo-relative file.
  assert.equal(adapter.layer, "e2e");
  const failed = outcome.results.find((result) => result.status === "failed");
  const pinned = outcome.results.find((result) => result.name === "shop pinned browser environment");
  assert.deepEqual([failed?.file, failed?.line, failed?.name], ["e2e/shop.e2e.js", 4, "shop shows the formatted price"]);
  assert.deepEqual([pinned?.status, pinned?.line], ["passed", 10]);
  assert.equal(outcome.results.length, 3);
  // The message says what the assertion said: no frames, no terminal colour codes.
  assert.match(failed?.message ?? "", /toHaveText\(expected\) failed/);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
  assert.doesNotMatch(failed?.message ?? "", /\n\s+at |\u001b/);
  // The stack keeps the test's own frame and drops node_modules frames.
  assert.ok(failed?.stack?.some((frame) => frame.includes("e2e/shop.e2e.js:7")));
  assert.ok(failed?.stack?.every((frame) => !frame.includes("node_modules")));
  // The coverage ids are file > name, so a map can join them.
  // (the console-error spec ran no app code, so it has no coverage entry)
  assert.deepEqual(
    outcome.results.filter((result) => result.name !== "shop logs a console error while passing").map((result) => `${result.file} > ${result.name}`).sort(),
    outcome.coverage?.map((entry) => entry.id).sort(),
  );
});

test("a replayed Playwright run tags every result as web, and the adapter declares the web platform", async () => {
  // Act
  const adapter = playwrightAdapter({ spawn: replayShop });
  const outcome = await adapter.run({ root: shopRoot, tests: [], env: {}, controls: defaultControls });

  // Assert: all recorded tests (one failed, two passed) carry the platform, so it does not depend on status.
  assert.equal(outcome.results.length, 3);
  assert.deepEqual(outcome.results.map((result) => result.platform), ["web", "web", "web"]);
  assert.deepEqual(adapter.platforms, ["web"]);
});

test("detect is true for a root with a Playwright config and false for a Vitest-only app", async () => {
  // Arrange
  const adapter = playwrightAdapter({ spawn: replayShop });

  // Assert
  assert.equal(await adapter.detect(shopRoot), true);
  assert.equal(await adapter.detect(resolve(fixtures, "vitest-app")), false);
});

test("detect ignores a stray backup of a Playwright config", async () => {
  // Arrange: only `playwright.config.mjs.bak`, which the spawn would not accept as a config.
  const root = mkdtempSync(join(tmpdir(), "pw-root-"));
  writeFileSync(join(root, "playwright.config.mjs.bak"), "export default {};");

  // Act + Assert
  assert.equal(await playwrightAdapter({ spawn: replayShop }).detect(root), false);
  rmSync(root, { recursive: true, force: true });
});

// A throwaway repo root holding just a Playwright config, so the wrapper file can be seen appearing and disappearing.
const tempRoot = (config: string) => {
  const root = mkdtempSync(join(tmpdir(), "pw-root-"));
  writeFileSync(join(root, "playwright.config.mjs"), config);
  return root;
};
const wrappersIn = (root: string) => readdirSync(root).filter((file) => /^playwright\.testorch-.+\.config\.mjs$/.test(file));
const configOf = (args: string[]) => args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length);

test("the spawn runs Playwright through a wrapper config that pins the environment and is removed afterwards", async () => {
  // Arrange: a fake process that records what it was given and writes the report and coverage the way Playwright and the shim would.
  const root = tempRoot("export default {};");
  const seen: { args: string[]; env: RunRequest["env"]; wrapper: string; wrapperFiles: string[] }[] = [];
  const spawnProcess = async (args: string[], { env }: { cwd: string; env: RunRequest["env"] }) => {
    seen.push({ args, env, wrapper: readFileSync(configOf(args), "utf8"), wrapperFiles: wrappersIn(root) });
    writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME!, read("shop-playwright-report.json").replaceAll("{{ROOT}}", root.replaceAll("\\", "/")));
    writeFileSync(env.TEST_ORCHESTRATOR_COVERAGE_DUMP!, read("shop-playwright-coverage.json"));
    writeFileSync(env.TEST_ORCHESTRATOR_SHIM_MARKER!, "loaded\n");
  };
  const controls = { ...defaultControls, timeZone: "Asia/Tokyo", locale: "fr-FR", viewport: { width: 800, height: 600 } };

  // Act
  const outcome = await playwrightAdapter({ spawnProcess }).run({ root, tests: ["e2e/shop.e2e.js:4"], env: { NODE_OPTIONS: "--no-warnings" }, controls, coverage: true });

  // Assert: the command line, with the filter last.
  const [run] = seen;
  assert.deepEqual(run.args.slice(0, 3), ["playwright", "test", "--reporter=json"]);
  assert.match(run.args[3], /^--config=.*playwright\.testorch-[0-9a-f]+\.config\.mjs$/);
  assert.deepEqual(run.args.slice(4), ["e2e/shop.e2e.js:4"]);
  // The wrapper sits next to the repo config while the process runs, loads it, and pins every control.
  assert.equal(run.wrapperFiles.length, 1);
  assert.ok(configOf(run.args).startsWith(`${root.replaceAll("\\", "/")}/playwright.testorch-`));
  assert.ok(run.wrapper.includes("playwright.config.mjs"));
  assert.match(run.wrapper, /browserName: "chromium"/);
  assert.match(run.wrapper, /viewport: \{"width":800,"height":600\}/);
  assert.match(run.wrapper, /timezoneId: "Asia\/Tokyo"/);
  assert.match(run.wrapper, /locale: "fr-FR"/);
  assert.match(run.wrapper, /retries: 0/);
  // The env keeps the caller's NODE_OPTIONS, adds the hook import, and carries the controls and paths for the shim.
  assert.match(run.env.NODE_OPTIONS ?? "", /^--no-warnings --import file:\/\/\/.*playwright-hook\.mjs$/);
  assert.deepEqual(JSON.parse(run.env.TESTORCH_CONTROLS!).allowHosts, defaultControls.allowHosts);
  assert.equal(run.env.TEST_ORCHESTRATOR_ROOT, root.replaceAll("\\", "/"));
  assert.ok(run.env.TEST_ORCHESTRATOR_COVERAGE_DUMP);
  assert.ok(run.env.TEST_ORCHESTRATOR_SHIM_MARKER);
  // The report and the coverage dump the process wrote come back parsed, and the wrapper is gone.
  assert.equal(outcome.results.length, 3);
  assert.equal(outcome.coverage?.length, 2);
  assert.deepEqual(wrappersIn(root), []);
  rmSync(root, { recursive: true, force: true });
});

test("the wrapper keeps one Chromium project with the pinned use over its own, and a run without coverage sets no dump", async () => {
  // Arrange: a repo with a Firefox project first, then a project with no browserName; the wrapper is evaluated, not just read.
  const root = tempRoot(
    `export default { use: { baseURL: "http://x" }, retries: 3, projects: [ { name: "ff", use: { browserName: "firefox" } }, { name: "main", testDir: "e2e", retries: 2, use: { baseURL: "http://y", locale: "de-DE" } } ] };`,
  );
  let evaluated: { retries: number; projects: { name: string; testDir: string; retries: number; use: Record<string, unknown> }[] } | undefined;
  let env: RunRequest["env"] = {};
  const spawnProcess = async (args: string[], options: { cwd: string; env: RunRequest["env"] }) => {
    env = options.env;
    evaluated = (await import(`file:///${configOf(args)}`)).default;
    writeFileSync(options.env.PLAYWRIGHT_JSON_OUTPUT_NAME!, JSON.stringify({ config: { rootDir: root }, suites: [] }));
  };

  // Act
  const outcome = await playwrightAdapter({ spawnProcess }).run({ root, tests: [], env: {}, controls: defaultControls });

  // Assert: only the second project survives; its own fields stay, the pinned ones win, and retries is 0.
  assert.equal(evaluated?.retries, 0);
  assert.equal(evaluated?.projects[0].retries, 0);
  assert.deepEqual(evaluated?.projects.map((project) => [project.name, project.testDir]), [["main", "e2e"]]);
  assert.deepEqual(evaluated?.projects[0].use, { baseURL: "http://y", locale: "en-US", browserName: "chromium", viewport: { width: 1280, height: 720 }, timezoneId: evaluated?.projects[0].use.timezoneId });
  assert.equal(outcome.coverage, undefined);
  assert.equal(env.TEST_ORCHESTRATOR_COVERAGE_DUMP, undefined);
  rmSync(root, { recursive: true, force: true });
});

test("with no projects the wrapper pins the top-level use", async () => {
  // Arrange
  const root = tempRoot(`export default { use: { baseURL: "http://x" } };`);
  let evaluated: { use: Record<string, unknown>; projects?: unknown } | undefined;
  const spawnProcess = async (args: string[], options: { cwd: string; env: RunRequest["env"] }) => {
    evaluated = (await import(`file:///${configOf(args)}`)).default;
    writeFileSync(options.env.PLAYWRIGHT_JSON_OUTPUT_NAME!, JSON.stringify({ config: { rootDir: root }, suites: [] }));
  };

  // Act
  await playwrightAdapter({ spawnProcess }).run({ root, tests: [], env: {}, controls: defaultControls });

  // Assert
  assert.equal(evaluated?.projects, undefined);
  assert.equal(evaluated?.use.baseURL, "http://x");
  assert.equal(evaluated?.use.browserName, "chromium");
  rmSync(root, { recursive: true, force: true });
});

type Server = { command: string; env?: Record<string, string> };
type Evaluated = { workers?: number; webServer?: Server | Server[] };
// Runs the adapter over a repo config and returns the evaluated wrapper config and the env the process got.
const evaluate = async (config: string, request: Partial<RunRequest>) => {
  const root = tempRoot(config);
  let evaluated: Evaluated | undefined;
  let env: RunRequest["env"] = {};
  const spawnProcess = async (args: string[], options: { cwd: string; env: RunRequest["env"] }) => {
    env = options.env;
    evaluated = (await import(`file:///${configOf(args)}`)).default;
    writeFileSync(options.env.PLAYWRIGHT_JSON_OUTPUT_NAME!, JSON.stringify({ config: { rootDir: root }, suites: [] }));
    if (options.env.TEST_ORCHESTRATOR_COVERAGE_DUMP) writeFileSync(options.env.TEST_ORCHESTRATOR_COVERAGE_DUMP, "");
  };
  await playwrightAdapter({ spawnProcess }).run({ root, tests: [], env: {}, controls: defaultControls, ...request });
  rmSync(root, { recursive: true, force: true });
  return { evaluated: evaluated!, env, root };
};

test("under coverage every webServer entry keeps its env and gains the server preload, and workers is 1", async () => {
  // Arrange: one config with a webServer object (own NODE_OPTIONS), one with an array (no env on one entry).
  const object = `export default { workers: 4, webServer: { command: "node a", env: { PORT: "1", NODE_OPTIONS: "--no-deprecation" } } };`;
  const array = `export default { webServer: [{ command: "node a", env: { PORT: "1" } }, { command: "node b" }] };`;

  // Act
  const one = await evaluate(object, { coverage: true, env: { NODE_OPTIONS: "--from-caller" } });
  const many = await evaluate(array, { coverage: true, env: { NODE_OPTIONS: "--from-caller" } });

  // Assert: an object entry appends to its own NODE_OPTIONS; array entries keep their env, and one without NODE_OPTIONS takes the caller's.
  const entry = one.evaluated.webServer as Server;
  assert.match(entry.env!.NODE_OPTIONS!, /^--no-deprecation --import file:\/\/\/.*server-coverage\.mjs$/);
  assert.equal(entry.env!.PORT, "1");
  assert.equal(entry.env!.TEST_ORCHESTRATOR_ROOT, one.root.replaceAll("\\", "/"));
  // The server dir is the one the shim is given, so it can read the port files.
  assert.ok(entry.env!.TEST_ORCHESTRATOR_SERVER_COVERAGE);
  assert.equal(entry.env!.TEST_ORCHESTRATOR_SERVER_COVERAGE, one.env.TEST_ORCHESTRATOR_SERVER_COVERAGE);
  assert.equal(one.evaluated.workers, 1);
  const [first, second] = many.evaluated.webServer as Server[];
  assert.equal(first.env!.PORT, "1");
  assert.match(first.env!.NODE_OPTIONS!, /^--from-caller --import file:\/\/\/.*server-coverage\.mjs$/);
  assert.match(second.env!.NODE_OPTIONS!, /^--from-caller --import file:\/\/\/.*server-coverage\.mjs$/);
  assert.equal(second.command, "node b");
  assert.equal(many.evaluated.workers, 1);
});

test("without coverage the webServer and workers are untouched", async () => {
  // Arrange + Act
  const { evaluated, env } = await evaluate(`export default { workers: 4, webServer: [{ command: "node a", env: { PORT: "1" } }] };`, {});

  // Assert
  assert.deepEqual(evaluated.webServer, [{ command: "node a", env: { PORT: "1" } }]);
  assert.equal(evaluated.workers, 4);
  assert.equal(env.TEST_ORCHESTRATOR_SERVER_COVERAGE, undefined);
});

test("the wrapper is removed even when the process cannot start", async () => {
  // Arrange: a process that fails after the wrapper was written.
  const root = tempRoot("export default {};");
  let during: string[] = [];
  const spawnProcess = async () => {
    during = wrappersIn(root);
    throw new Error("spawn npx ENOENT");
  };

  // Act and assert: the failure surfaces as a config error, and no wrapper is left behind.
  await assert.rejects(() => playwrightAdapter({ spawnProcess }).run({ root, tests: [], env: {}, controls: defaultControls }), /playwright produced no usable report: spawn npx ENOENT/);
  assert.equal(during.length, 1);
  assert.deepEqual(wrappersIn(root), []);
  rmSync(root, { recursive: true, force: true });
});

test("host blocking still works on a Playwright without routeWebSocket", async () => {
  // Arrange: a context from before Playwright 1.48 (no routeWebSocket) that records its route handler.
  const { blockOutsideHosts } = await import("./playwright-block.mjs");
  let handler: ((route: { request: () => { url: () => string }; abort: () => string; fallback: () => string }) => string) | undefined;
  const context = { route: async (_glob: string, fn: typeof handler) => {
    handler = fn;
  } };
  const route = (url: string) => ({ request: () => ({ url: () => url }), abort: () => "aborted", fallback: () => "allowed" });

  // Act
  await blockOutsideHosts(context, new Set(["localhost"]));

  // Assert: requests are still filtered, and nothing threw on the missing method.
  assert.equal(handler?.(route("http://localhost:4173/")), "allowed");
  assert.equal(handler?.(route("https://example.com/")), "aborted");
});

test("host blocking also closes WebSockets to outside hosts when routeWebSocket exists", async () => {
  // Arrange
  const { blockOutsideHosts } = await import("./playwright-block.mjs");
  let socketHandler: ((ws: { url: () => string; close: () => string; connectToServer: () => string }) => string) | undefined;
  const context = {
    route: async () => {},
    routeWebSocket: async (_glob: string, fn: typeof socketHandler) => {
      socketHandler = fn;
    },
  };
  const socket = (url: string) => ({ url: () => url, close: () => "closed", connectToServer: () => "connected" });

  // Act
  await blockOutsideHosts(context, new Set(["localhost"]));

  // Assert
  assert.equal(socketHandler?.(socket("ws://localhost:4173/")), "connected");
  assert.equal(socketHandler?.(socket("wss://example.com/")), "closed");
});

test("annotate attaches the entries as a testorch-runtime annotation, and nothing when there are none", async () => {
  // Arrange: the shim cannot be imported here (@playwright/test belongs to the repo under test), so its annotate helper stands in.
  const { annotate } = await import("./playwright-runtime.mjs");
  const quiet = { annotations: [] as { type: string; description?: string }[] };
  const noisy = { annotations: [] as { type: string; description?: string }[] };

  // Act: one test recorded an error, another recorded nothing.
  annotate(quiet, []);
  annotate(noisy, [{ kind: "CONSOLE", text: "boom" }]);

  // Assert: the entries ride along as JSON; a test with none gets no annotation.
  assert.deepEqual(quiet.annotations, []);
  assert.deepEqual(noisy.annotations, [{ type: "testorch-runtime", description: JSON.stringify([{ kind: "CONSOLE", text: "boom" }]) }]);
});

test("a report whose test carries a testorch-runtime annotation yields TestResult.runtime; a malformed annotation is ignored", async () => {
  // Arrange: one report with a test per annotation shape (valid, mixed entries, bad JSON, non-array, none).
  const annotated = (title: string, description?: string) => ({
    title,
    file: "e2e/a.e2e.js",
    line: 1,
    tests: [{ results: [{ status: "passed", duration: 1 }], annotations: description === undefined ? [] : [{ type: "testorch-runtime", description }] }],
  });
  const report = JSON.stringify({
    config: { rootDir: shopRoot },
    suites: [{
      title: "e2e/a.e2e.js",
      file: "e2e/a.e2e.js",
      specs: [
        annotated("valid", JSON.stringify([{ kind: "CONSOLE", text: "boom" }, { kind: "NETWORK", text: "GET /api 500" }])),
        annotated("mixed", JSON.stringify([{ kind: "CONSOLE", text: "ok" }, { kind: "OTHER", text: "x" }, { kind: "NETWORK" }, null, 7])),
        annotated("bad json", "{not json"),
        annotated("not an array", JSON.stringify({ kind: "CONSOLE", text: "boom" })),
        annotated("empty", "[]"),
        annotated("none"),
      ],
    }],
  });

  // Act
  const outcome = await playwrightAdapter({ spawn: async () => ({ report }) }).run({ root: shopRoot, tests: [], env: {}, controls: defaultControls });
  const byName = Object.fromEntries(outcome.results.map((result) => [result.name, result]));

  // Assert: valid entries are copied; junk entries are dropped; unusable annotations leave no `runtime` key at all.
  assert.deepEqual(byName.valid.runtime, [{ kind: "CONSOLE", text: "boom" }, { kind: "NETWORK", text: "GET /api 500" }]);
  assert.deepEqual(byName.mixed.runtime, [{ kind: "CONSOLE", text: "ok" }]);
  for (const name of ["bad json", "not an array", "empty", "none"]) assert.equal("runtime" in byName[name], false, name);
  assert.equal(outcome.results.length, 6);
});

test("a coverage run whose shim never loaded fails loudly, and a run where it loaded returns coverage", async () => {
  // Arrange: a fake process that runs tests but never loads the shim (no marker), and one that does.
  const root = tempRoot("export default {};");
  const fake = (loadShim: boolean, statuses = false) => async (_args: string[], { env }: { cwd: string; env: RunRequest["env"] }) => {
    const report = read("shop-playwright-report.json").replaceAll("{{ROOT}}", root.replaceAll("\\", "/"));
    // statuses=true turns every result into a skipped one.
    writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME!, statuses ? report.replaceAll('"status": "passed"', '"status": "skipped"').replaceAll('"status": "failed"', '"status": "skipped"') : report);
    if (env.TEST_ORCHESTRATOR_COVERAGE_DUMP) writeFileSync(env.TEST_ORCHESTRATOR_COVERAGE_DUMP, read("shop-playwright-coverage.json"));
    if (loadShim && env.TEST_ORCHESTRATOR_SHIM_MARKER) writeFileSync(env.TEST_ORCHESTRATOR_SHIM_MARKER, "loaded\n");
  };
  const request = { root, tests: [], env: {}, controls: defaultControls, coverage: true };
  try {
    // Act + Assert: without the marker the run is rejected with a message naming the shim.
    await assert.rejects(playwrightAdapter({ spawnProcess: fake(false) }).run(request), (error: Error) => {
      assert.ok(error instanceof OrchestratorConfigError);
      assert.match(error.message, /shim never loaded/);
      return true;
    });
    // With the marker the same run returns its coverage.
    const outcome = await playwrightAdapter({ spawnProcess: fake(true) }).run(request);
    assert.equal(outcome.coverage?.length, 2);
    // No error when coverage was not asked for, or when every test was skipped, even with no marker.
    const noCoverage = await playwrightAdapter({ spawnProcess: fake(false) }).run({ ...request, coverage: false });
    assert.equal(noCoverage.coverage, undefined);
    assert.ok(noCoverage.results.length > 0);
    const allSkipped = await playwrightAdapter({ spawnProcess: fake(false, true) }).run(request);
    assert.ok(allSkipped.results.every((t) => t.status === "skipped"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a spawn that reports mapped lines comes back as the functions holding them, with no lines left", async () => {
  // Arrange: the shim saw only a source-mapped hit on price.js line 3 (inside formatPrice) and one outside any function.
  const spawn = async () => ({
    report: read("shop-playwright-report.json").replaceAll("{{ROOT}}", shopRoot.replaceAll("\\", "/")),
    coverage: [{ id: "e2e/shop.e2e.js > shop shows the formatted price", file: "e2e/shop.e2e.js", line: 4, functions: [], lines: ["price.js:3", "price.js:1"] }],
  });

  // Act
  const outcome = await playwrightAdapter({ spawn }).run({ root: shopRoot, tests: [], env: {}, controls: defaultControls, coverage: true });

  // Assert
  assert.deepEqual(outcome.coverage?.[0]?.functions, ["price.js#formatPrice"]);
  assert.equal("lines" in (outcome.coverage?.[0] ?? {}), false);
});

test("listSpecs asks Playwright to list the specs and returns each file relative to the root", async () => {
  // Arrange: a fake process that checks the list command and writes a list report the way Playwright would.
  const seen: { args: string[]; cwd: string }[] = [];
  const spawnProcess = async (args: string[], { cwd, env }: { cwd: string; env: RunRequest["env"] }) => {
    seen.push({ args, cwd });
    writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME!, read("shop-playwright-list.json").replaceAll("{{ROOT}}", shopRoot.replaceAll("\\", "/")));
  };

  // Act
  const specs = await playwrightAdapter({ spawnProcess }).listSpecs!(shopRoot, {});

  // Assert: the repo's own config, no wrapper, and the spec file the report names.
  assert.deepEqual(seen[0].args, ["playwright", "test", "--list", "--reporter=json", `--config=${shopRoot.replaceAll("\\", "/")}/playwright.config.js`]);
  assert.equal(seen[0].cwd, shopRoot);
  assert.deepEqual(specs, ["e2e/shop.e2e.js"]);
});

test("listSpecs rejects when Playwright cannot start", async () => {
  const spawnProcess = async () => {
    throw new Error("spawn npx ENOENT");
  };
  await assert.rejects(() => playwrightAdapter({ spawnProcess }).listSpecs!(shopRoot, {}), /spawn npx ENOENT/);
});

test("listSpecs rejects with Playwright's own error when a spec file fails to load", async () => {
  // Arrange: a list report whose top-level errors say a new spec has a syntax error, so it is missing from the suites.
  const spawnProcess = async (_args: string[], { env }: { cwd: string; env: RunRequest["env"] }) => {
    const report = JSON.parse(read("shop-playwright-list.json").replaceAll("{{ROOT}}", shopRoot.replaceAll("\\", "/")));
    report.errors = [{ message: "SyntaxError: Unexpected token in e2e/checkout.e2e.js" }];
    writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME!, JSON.stringify(report));
  };

  // Act and assert: the error text reaches the caller instead of a listing that silently lacks the file.
  await assert.rejects(() => playwrightAdapter({ spawnProcess }).listSpecs!(shopRoot, {}), /SyntaxError: Unexpected token in e2e\/checkout\.e2e\.js/);
});
