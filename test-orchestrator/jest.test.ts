import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { basename, join } from "node:path";
import { defaultControls } from "./controls.ts";
import { createOrchestrator } from "./core.ts";
import { fakeGit, tempDir } from "./fixtures/replay.ts";
import { jestRoot, jestReplay } from "./fixtures/jest-replay.ts";
import { lineFilters } from "./filters.ts";
import { jestAdapter } from "./jest.ts";
import { fitsCommandLine } from "./shell-args.ts";
import type { RunRequest } from "./types.ts";

const runnerPath = fileURLToPath(new URL("./argv-runner.mjs", import.meta.url));

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

test("detect recognises a Jest project and not a Vitest one", async () => {
  // Act
  const adapter = jestAdapter();

  // Assert: the Jest fixture has a jest config; the Vitest fixture has neither a config nor a dependency on jest.
  assert.equal(await adapter.detect(fixture("jest-app")), true);
  assert.equal(await adapter.detect(fixture("vitest-app")), false);
});

const request = { root: jestRoot, tests: [], env: {}, controls: defaultControls };

test("run turns a replayed report into one result per test, with the planted failure's message", async () => {
  // Act
  const outcome = await jestAdapter({ spawn: jestReplay }).run(request);

  // Assert: five tests, root-relative file, 1-based line of the failing assertion, full name and status.
  assert.equal(outcome.results.length, 5);
  assert.ok(outcome.results.every((result) => result.file === "cart.spec.js"));
  const failed = outcome.results.filter((result) => result.status === "failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.name, "cart a one item cart totals that item");
  assert.equal(failed[0]?.line, 17);
  assert.match(failed[0]?.message ?? "", /Expected: 2\s+Received: 1/);
  assert.equal(outcome.results.filter((result) => result.status === "passed").length, 4);
});

test("a suite that fails to load is one failed result, never a pass", async () => {
  // Arrange: Jest reports a suite-level failure (a syntax error, say) with no assertion results.
  const file = join(jestRoot, "broken.spec.js");
  const report = JSON.stringify({
    startTime: 1,
    testResults: [{ name: file, status: "failed", message: "SyntaxError: Unexpected token", assertionResults: [] }],
  });

  // Act
  const outcome = await jestAdapter({ spawn: async () => ({ report }) }).run(request);

  // Assert
  assert.equal(outcome.results.length, 1);
  assert.equal(outcome.results[0]?.file, "broken.spec.js");
  assert.equal(outcome.results[0]?.status, "failed");
  assert.match(outcome.results[0]?.message ?? "", /SyntaxError: Unexpected token/);
});

test("Jest's pending, todo and disabled tests are skipped", async () => {
  // Arrange
  const file = join(jestRoot, "cart.spec.js");
  const assertionResults = ["pending", "todo", "disabled"].map((status) => ({ fullName: status, status, failureMessages: [] }));
  const report = JSON.stringify({ testResults: [{ name: file, status: "passed", assertionResults }] });

  // Act
  const outcome = await jestAdapter({ spawn: async () => ({ report }) }).run(request);

  // Assert
  assert.deepEqual(outcome.results.map((result) => result.status), ["skipped", "skipped", "skipped"]);
});

test("a run with no readable report is a config error", async () => {
  // Act and assert
  await assert.rejects(jestAdapter({ spawn: async () => ({ report: "not json" }) }).run(request), { message: /jest produced no usable report/ });
});

// A fake process that records what Jest would be started with. The wrapper config sits in a temp dir removed after the run, so read it inside the call.
// The missing report makes the run fail after the spawn.
const spawned = async (flake: { testNamePattern?: string; shuffleSeed?: number } = {}, tests = ["cart.spec.js"]) => {
  const seen: { args: string[]; env: Record<string, string | undefined>; config: string }[] = [];
  const spawnProcess = async (args: string[], { env }: { env: Record<string, string | undefined> }) => {
    const configArg = args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length);
    seen.push({ args, env, config: readFileSync(configArg, "utf8") });
  };
  const run = jestAdapter({ spawnProcess }).run({ ...request, tests, ...flake });
  await assert.rejects(run, { message: /jest produced no usable report/ });
  return seen[0]!;
};

test("Jest is started with the JSON report flags, the pinned seed and the spec paths", async () => {
  // Act
  const { args } = await spawned();

  // Assert: --runTestsByPath keeps spec paths from being read as regexes; the pinned seed rides in --seed.
  assert.equal(args[0], "jest");
  for (const flag of ["--json", "--testLocationInResults", "--runTestsByPath", `--seed=${defaultControls.seed}`, "cart.spec.js"]) assert.ok(args.includes(flag), flag);
  assert.ok(args.some((arg) => arg.startsWith("--outputFile=")));
  assert.ok(!args.includes("--randomize"));
});

test("the wrapper config loads the repo's config and adds the setup file", async () => {
  // Act
  const { args, config } = await spawned();

  // Assert: --config points at the wrapper, which reads the repo's config through jest-config resolved from the repo.
  assert.ok(args.some((arg) => arg.startsWith("--config=")));
  assert.match(config, /readInitialOptions/);
  assert.ok(config.includes(JSON.stringify(jestRoot.replaceAll("\\", "/"))));
  assert.ok(config.includes("jest-setup.cjs"));
});

test("the child env carries the controls, the time zone and no colour", async () => {
  // Act
  const { env } = await spawned();

  // Assert
  assert.deepEqual(JSON.parse(env.TESTORCH_CONTROLS!), defaultControls);
  assert.equal(env.TZ, defaultControls.timeZone);
  assert.equal(env.FORCE_COLOR, "0");
});

test("a flake check shuffles with its own seed and filters by test name", async () => {
  // Act
  const { args } = await spawned({ shuffleSeed: 42, testNamePattern: "adds (two) numbers" });

  // Assert: the shuffle seed replaces the pinned seed, and the pattern stays one argv element after -t.
  assert.ok(args.includes("--randomize"));
  assert.ok(args.includes("--seed=42"));
  assert.ok(!args.includes(`--seed=${defaultControls.seed}`));
  assert.deepEqual(args.slice(-2), ["-t", "adds (two) numbers"]);
});

// What follows -t, or undefined when the run is not filtered by name.
const titleFilter = (args: string[]) => (args.includes("-t") ? args[args.indexOf("-t") + 1] : undefined);
const pathsOf = (args: string[]) => args.slice(args.indexOf("--runTestsByPath") + 1).filter((arg, i, rest) => arg !== "-t" && rest[i - 1] !== "-t");

test("a file:line filter runs that spec file, narrowed to the title of the test at that line", async () => {
  // Act: line 8 of cart.spec.js is `test("an empty cart totals zero", ...)`.
  const { args } = await spawned({}, ["cart.spec.js:8"]);

  // Assert: the line suffix is gone from the path (Jest would read it as part of a file name), and -t is anchored to the end of the full name.
  assert.deepEqual(pathsOf(args), ["cart.spec.js"]);
  assert.equal(titleFilter(args), "(^| )(an empty cart totals zero)$");
});

test("several filters share one deduplicated path list and one alternation of titles", async () => {
  // Act: two tests in the same file.
  const { args } = await spawned({}, ["cart.spec.js:4", "cart.spec.js:12"]);

  // Assert
  assert.deepEqual(pathsOf(args), ["cart.spec.js"]);
  assert.equal(titleFilter(args), "(^| )(totals line items|applies a ten percent discount)$");
});

test("a title with regex characters is escaped", async () => {
  // Arrange: a spec whose title holds parentheses and a dot.
  const dir = mkdtempSync(join(tmpdir(), "testorch-spec-"));
  try {
    writeFileSync(join(dir, "odd.spec.js"), 'test("adds (two) numbers v1.0", () => {});\n');
    const seen: string[][] = [];
    await jestAdapter({ spawnProcess: async (args) => void seen.push(args) }).run({ ...request, root: dir, tests: ["odd.spec.js:1"] }).catch(() => undefined);

    // Assert: each metacharacter is escaped, so the title matches only itself.
    assert.equal(titleFilter(seen[0]!), "(^| )(adds \\(two\\) numbers v1\\.0)$");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a line that is not a test call keeps the file and drops -t, so the run only widens", async () => {
  // Act: line 1 is the require, line 99 is past the end, and nosuch.spec.js does not exist.
  for (const filter of ["cart.spec.js:1", "cart.spec.js:99", "nosuch.spec.js:3"]) {
    const { args } = await spawned({}, [filter]);

    // Assert
    assert.deepEqual(pathsOf(args), [filter.split(":")[0]], filter);
    assert.equal(args.includes("-t"), false, filter);
  }
});

test("one unreadable filter drops -t for every file, since -t would hide that file's other tests", async () => {
  // Act
  const { args } = await spawned({}, ["cart.spec.js:4", "cart.spec.js:1"]);

  // Assert: widen, never drop.
  assert.deepEqual(pathsOf(args), ["cart.spec.js"]);
  assert.equal(args.includes("-t"), false);
});

test("a bare spec path next to a line filter runs whole, with no -t", async () => {
  // Act
  const { args } = await spawned({}, ["cart.spec.js:4", "other.spec.js"]);

  // Assert
  assert.deepEqual(pathsOf(args), ["cart.spec.js", "other.spec.js"]);
  assert.equal(args.includes("-t"), false);
});

test("a flake check's test name wins over the titles read from line filters", async () => {
  // Act
  const { args } = await spawned({ testNamePattern: "cart totals line items" }, ["cart.spec.js:8"]);

  // Assert: one -t only, the flake check's, and the path is still clean.
  assert.deepEqual(pathsOf(args), ["cart.spec.js"]);
  assert.deepEqual(args.slice(-2), ["-t", "cart totals line items"]);
  assert.equal(args.filter((arg) => arg === "-t").length, 1);
});

// `count` specs under long directory names.
const longListFiles = (count: number) =>
  Array.from({ length: count }, (_, i) => `packages/a-rather-long-package-name-${i}/src/features/some-deeply-nested-feature-folder/spec-${i}.spec.js`);

// Runs the adapter on a request with a fake process that reads the wrapper and the argv file before the adapter deletes them.
const spawnedWith = async (dir: string, extra: Partial<RunRequest>) => {
  const seen: { args: string[]; node?: boolean; config: string; argvFile?: string[] }[] = [];
  const spawnProcess = async (args: string[], options: { node?: boolean }) => {
    const argvFile = options.node ? (JSON.parse(readFileSync(args[2]!, "utf8")) as string[]) : undefined;
    const configArg = (argvFile ?? args).find((arg) => arg.startsWith("--config="))!.slice("--config=".length);
    seen.push({ args, node: options.node, config: readFileSync(configArg, "utf8"), argvFile });
  };
  await assert.rejects(jestAdapter({ spawnProcess }).run({ ...request, root: dir, ...extra }), { message: /jest produced no usable report/ });
  return seen[0]!;
};

test("a long file:line list spawns the argv runner with an argv file holding every path and the titles, and the wrapper has no filters", async () => {
  // Arrange: ~500 long filters would overflow cmd.exe's command line if they rode in argv.
  const dir = mkdtempSync(join(tmpdir(), "testorch-long-"));
  const files = longListFiles(500);
  try {
    for (const [i, file] of files.entries()) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), `test("title number ${i}", () => {});\n`);
    }

    // Act
    const { args, node, argvFile, config } = await spawnedWith(dir, { tests: files.map((file) => `${file}:1`) });

    // Assert: the runner starts through node with the jest package and the argv file; nothing else rides on the command line.
    assert.equal(node, true);
    assert.deepEqual([args[0], args[1], args.length], [runnerPath, "jest", 3]);
    assert.ok(fitsCommandLine(args));
    // Assert: the file holds the argv a short list uses (after the bin name): every path after --runTestsByPath, then the titles.
    const at = argvFile!.indexOf("--runTestsByPath");
    assert.deepEqual(argvFile!.slice(at + 1, at + 1 + files.length), files);
    assert.deepEqual(argvFile!.slice(-2), ["-t", lineFilters(dir, files.map((file) => `${file}:1`)).titles]);
    assert.ok(argvFile!.at(-1)!.includes("title number 499"));
    // Assert: the wrapper carries only the setup files, no test filters.
    assert.ok(!/testMatch|testRegex|testNamePattern/.test(config));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a long list with a flake check's test name puts that name after -t in the argv file, not the line titles", async () => {
  // Arrange
  const files = longListFiles(500);

  // Act
  const { args, argvFile } = await spawnedWith(tmpdir(), { tests: files.map((file) => `${file}:1`), testNamePattern: "flake name" });

  // Assert
  assert.deepEqual(argvFile!.slice(-2), ["-t", "flake name"]);
  assert.ok(!args.includes("-t"));
});

// --- Per-test coverage: the setup file's dump becomes the test map's input ---

const diffInApplyDiscount = async () => ["diff --git a/cart.js b/cart.js", "--- a/cart.js", "+++ b/cart.js", "@@ -6 +6 @@", ""].join("\n");

// An orchestrator over the Jest replay that records each request the adapter gets.
const recorded = (dataDir: string, diff?: (root: string, base?: string) => Promise<string>) => {
  const requests: RunRequest[] = [];
  const run = createOrchestrator({
    root: jestRoot,
    dataDir,
    diff,
    adapters: [jestAdapter({ spawn: async (r) => {
      requests.push(r);
      return jestReplay(r);
    } })],
    env: {},
    git: fakeGit(),
  });
  return { requests, run };
};

test("the first run builds the map, and a diff in one function then runs only the tests that execute it", async () => {
  // Arrange: first run, no map yet.
  const dataDir = tempDir();
  const first = recorded(dataDir);

  // Act
  const firstSummary = await first.run.testChanges();

  // Assert: a full run that asked for coverage and saved the map.
  assert.equal(first.requests[0]?.coverage, true);
  assert.equal(firstSummary.text.split("\n")[2], "No test map yet: ran all tests to build it.");
  assert.ok(existsSync(join(dataDir, "test-map.json")));

  // Act: change only applyDiscount (cart.js lines 5-7).
  const second = recorded(dataDir, diffInApplyDiscount);
  await second.run.testChanges();

  // Assert: only the test that executes applyDiscount is sent, as a file:line filter.
  assert.deepEqual(second.requests.map((r) => r.tests), [["cart.spec.js:12"]]);
});

test("the summary lists the pinned values", async () => {
  // Act
  const summary = await recorded(tempDir()).run.testChanges();

  // Assert
  assert.equal(summary.text.split("\n")[1], "Pinned: seed 1 · clock 2026-01-01T00:00:00.000Z · TZ UTC · locale en-US");
});

test("Jest is a unit adapter: it declares no platform, tags no result, and still runs when platforms are requested", async () => {
  // Arrange
  const { requests, run } = recorded(tempDir());

  // Act
  const outcome = await jestAdapter({ spawn: jestReplay }).run(request);
  const summary = await run.testChanges({ platforms: ["ios"] });

  // Assert: unit evidence is platform-independent, so no result is tagged and the request reaches Jest without platforms.
  assert.equal(jestAdapter().platforms, undefined);
  assert.equal(outcome.results.length, 5);
  assert.ok(outcome.results.every((result) => result.platform === undefined));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.platforms, undefined);
  assert.equal(summary.total, 5);
  assert.deepEqual(summary.notTested, [{ platform: "ios", reason: "no runner" }]);
});

// A fake Jest process: writes the recorded report, and a dump the way the setup file would (no lines, it can't see them).
const dumpingProcess = async (args: string[], { env }: { env: Record<string, string | undefined> }) => {
  const outputFile = args.find((arg) => arg.startsWith("--outputFile="))!.slice("--outputFile=".length);
  const { report } = await jestReplay({ ...request, coverage: false });
  writeFileSync(outputFile, report);
  const entry = { id: "cart.spec.js > cart a one item cart totals that item", file: "cart.spec.js", line: 0, functions: ["cart.js#total"] };
  writeFileSync(env.TEST_ORCHESTRATOR_COVERAGE_DUMP!, `${JSON.stringify(entry)}\n`);
};

test("with coverage requested, Jest gets the coverage setup file and the dump's lines come from the report", async () => {
  // Arrange: capture the wrapper config and env of the call.
  let config = "";
  let seenEnv: Record<string, string | undefined> = {};
  const process = async (args: string[], options: { cwd: string; env: Record<string, string | undefined> }) => {
    config = readFileSync(args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length), "utf8");
    seenEnv = options.env;
    await dumpingProcess(args, options);
  };

  // Act
  const outcome = await jestAdapter({ spawnProcess: process }).run({ ...request, coverage: true });

  // Assert: the failing test's own line is 17 in the report's failure frame, but its map line is where `test(` is, 16.
  assert.ok(config.includes("jest-coverage-setup.cjs"));
  assert.ok(seenEnv.TEST_ORCHESTRATOR_COVERAGE_DUMP);
  assert.equal(seenEnv.TEST_ORCHESTRATOR_ROOT, jestRoot);
  assert.deepEqual(outcome.coverage, [{ id: "cart.spec.js > cart a one item cart totals that item", file: "cart.spec.js", line: 16, functions: ["cart.js#total"] }]);
});

test("without coverage requested, Jest gets no coverage setup file and no dump", async () => {
  // Arrange
  let config = "";
  let seenEnv: Record<string, string | undefined> = {};
  const process = async (args: string[], options: { cwd: string; env: Record<string, string | undefined> }) => {
    config = readFileSync(args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length), "utf8");
    seenEnv = options.env;
    writeFileSync(args.find((arg) => arg.startsWith("--outputFile="))!.slice("--outputFile=".length), (await jestReplay(request)).report);
  };

  // Act
  const outcome = await jestAdapter({ spawnProcess: process }).run(request);

  // Assert
  assert.ok(!config.includes("jest-coverage-setup.cjs"));
  assert.equal(seenEnv.TEST_ORCHESTRATOR_COVERAGE_DUMP, undefined);
  assert.equal(outcome.coverage, undefined);
});

// The setup file runs inside Jest's sandbox, so here it runs against stand-ins for Jest's globals.
// cart.js is loaded for real between the hooks, so the inspector sees an actual repo function run.
test("the coverage setup file records, per test, the named repo functions it ran", async () => {
  // Arrange: Jest's globals, an env pointing at a dump, and the setup file loaded fresh.
  const dir = mkdtempSync(join(tmpdir(), "testorch-cov-"));
  const dump = join(dir, "coverage.jsonl");
  const hooks: { beforeEach: (() => Promise<void>)[]; afterEach: (() => Promise<void>)[] } = { beforeEach: [], afterEach: [] };
  const globals = globalThis as Record<string, unknown>;
  globals.beforeEach = (fn: () => Promise<void>) => hooks.beforeEach.push(fn);
  globals.afterEach = (fn: () => Promise<void>) => hooks.afterEach.push(fn);
  globals.expect = { getState: () => ({ currentTestName: "cart totals line items", testPath: join(jestRoot, "cart.spec.js") }) };
  process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP = dump;
  process.env.TEST_ORCHESTRATOR_ROOT = jestRoot;
  let setup: { default: { disconnect: () => void } } | undefined;
  try {
    setup = await import("./jest-coverage-setup.cjs");
    const { default: cart } = (await import(pathToFileURL(join(jestRoot, "cart.js")).href)) as { default: { total: (items: { price: number; qty: number }[]) => number } };

    // Act: one test that runs total() but not applyDiscount().
    for (const hook of hooks.beforeEach) await hook();
    cart.total([{ price: 1, qty: 2 }]);
    for (const hook of hooks.afterEach) await hook();

    // Assert: one entry, with the test's id and only the functions it ran; the setup files themselves are not repo code.
    const entries = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(entries, [{ id: "cart.spec.js > cart totals line items", file: "cart.spec.js", line: 0, functions: ["cart.js#total"], blocks: [] }]);
  } finally {
    setup?.default.disconnect(); // the setup file leaves its inspector session open otherwise
    delete process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP;
    delete process.env.TEST_ORCHESTRATOR_ROOT;
    for (const name of ["beforeEach", "afterEach", "expect"]) delete globals[name];
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listSpecs asks Jest to list its test files and returns each relative to the root with forward slashes", async () => {
  // Arrange: a fake process that records the command and answers the way `jest --listTests --json` prints: absolute paths, one of them twice.
  const seen: { args: string[]; cwd: string; env: Record<string, string | undefined>; config: string }[] = [];
  const spawnProcess = async (args: string[], { cwd, env }: { cwd: string; env: Record<string, string | undefined> }) => {
    const configArg = args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length);
    seen.push({ args, cwd, env, config: readFileSync(configArg, "utf8") });
    return JSON.stringify([join(jestRoot, "cart.spec.js"), join(jestRoot, "sub", "price.spec.js"), join(jestRoot, "cart.spec.js")]);
  };

  // Act
  const specs = await jestAdapter({ spawnProcess }).listSpecs!(jestRoot, { PATH: "p" });

  // Assert: the list command goes through the wrapper config (which loads the repo's), with colour off, and one relative path per file.
  assert.deepEqual(seen[0]!.args.map((arg) => arg.replace(/=.*/, "=")), ["jest", "--listTests", "--json", "--config="]);
  assert.match(seen[0]!.config, /readInitialOptions/);
  assert.equal(seen[0]!.cwd, jestRoot);
  assert.equal(seen[0]!.env.FORCE_COLOR, "0");
  assert.equal(seen[0]!.env.PATH, "p");
  assert.deepEqual(specs, ["cart.spec.js", "sub/price.spec.js"]);
});

test("listSpecs rejects when Jest cannot start", async () => {
  // Arrange
  const spawnProcess = async () => {
    throw new Error("spawn npx ENOENT");
  };

  // Act and assert
  await assert.rejects(() => jestAdapter({ spawnProcess }).listSpecs!(jestRoot, {}), /spawn npx ENOENT/);
});

test("listSpecs says why Jest could not list, with the end of its stderr", async () => {
  // Arrange: a process that prints no list and complains on stderr, as Jest does for a bad config.
  const spawnProcess = async () => ({ stdout: "", stderr: "noise\nValidation Error: bad config" });

  // Act and assert
  await assert.rejects(() => jestAdapter({ spawnProcess }).listSpecs!(jestRoot, {}), /printed no file list: noise\nValidation Error: bad config/);
});

test("listSpecs reports a process that prints nothing as no file list, not a JSON error", async () => {
  // Arrange
  const spawnProcess = async () => "";

  // Act and assert
  await assert.rejects(() => jestAdapter({ spawnProcess }).listSpecs!(jestRoot, {}), { message: "jest --listTests printed no file list" });
});

// A repo whose jest-config is only reachable through jest's own dependencies, as under pnpm: the root has no jest-config.
test("the wrapper config finds jest-config through jest and jest-cli when the repo root has none", async () => {
  // Arrange: root/node_modules/jest/node_modules/jest-cli/node_modules/jest-config, which answers with a marker.
  const repo = mkdtempSync(join(tmpdir(), "testorch-pnpm-"));
  const pkg = (dir: string, main?: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: basename(dir), version: "1.0.0", main, exports: { ".": "./index.js", "./package.json": "./package.json" } }));
    writeFileSync(join(dir, "index.js"), "exports.readInitialOptions = async () => ({ config: { reachedThrough: 'jest-cli' } });");
  };
  const jest = join(repo, "node_modules", "jest");
  const cli = join(jest, "node_modules", "jest-cli");
  pkg(jest);
  pkg(cli);
  pkg(join(cli, "node_modules", "jest-config"));
  let config = "";
  const spawnProcess = async (args: string[]) => {
    const file = args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length);
    config = readFileSync(file, "utf8");
    // Evaluate the wrapper as Jest would: load the file and call its exported function.
    const wrapper = (await import(pathToFileURL(file).href)) as { default: () => Promise<{ reachedThrough: string }> };
    reached = (await wrapper.default()).reachedThrough;
    return "[]";
  };
  let reached = "";
  try {
    // Act
    await jestAdapter({ spawnProcess }).listSpecs!(repo, {});

    // Assert
    assert.ok(config.length > 0);
    assert.equal(reached, "jest-cli");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the wrapper config turns object and string projects into objects that carry our setup file and have a rootDir", async () => {
  // Arrange: a stub jest-config that reads `projects.json` from a folder if present, else answers with a config named after the match.
  const repo = mkdtempSync(join(tmpdir(), "testorch-projects-"));
  const stub = [
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `exports.readInitialOptions = async (_, { packageRootOrConfig: p }) => {`,
    `  const isDir = fs.statSync(p).isDirectory();`,
    `  const list = isDir && path.join(p, "projects.json");`,
    `  if (list && fs.existsSync(list)) return { config: JSON.parse(fs.readFileSync(list, "utf8")), configPath: path.join(p, "jest.config.js") };`,
    `  return { config: { displayName: path.basename(isDir ? p : path.dirname(p)) }, configPath: isDir ? path.join(p, "jest.config.js") : p };`,
    `};`,
  ].join("\n");
  const jest = join(repo, "node_modules", "jest");
  const jestConfig = join(repo, "node_modules", "jest-config");
  for (const [dir, index] of [[jest, ""], [jestConfig, stub]] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: basename(dir), version: "1.0.0", main: "index.js" }));
    writeFileSync(join(dir, "index.js"), index);
  }
  for (const dir of ["packages/dir", "x", "globbed/one", "globbed/two"]) mkdirSync(join(repo, dir), { recursive: true });
  writeFileSync(join(repo, "x", "jest.config.js"), "module.exports = {};");
  writeFileSync(
    join(repo, "projects.json"),
    JSON.stringify({ projects: [{ displayName: "obj", setupFilesAfterEnv: ["./own.js"] }, "packages/dir", "<rootDir>/x/jest.config.js", "globbed/*", "typo/*"] }),
  );
  let projects: { displayName?: string; rootDir?: string; setupFilesAfterEnv: string[] }[] = [];
  const spawnProcess = async (args: string[]) => {
    const file = args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length);
    const wrapper = (await import(pathToFileURL(file).href)) as { default: () => Promise<{ projects: typeof projects }> };
    projects = (await wrapper.default()).projects;
    return "[]";
  };
  try {
    // Act
    await assert.rejects(jestAdapter({ spawnProcess }).run({ ...request, root: repo }), { message: /jest produced no usable report/ });

    // Assert: four entries become five objects (the glob has two matches); each ends with ours; string ones are rooted at their folder.
    const norm = (path: unknown) => String(path).replaceAll("\\", "/");
    assert.deepEqual(projects.map((p) => p.displayName), ["obj", "dir", "x", "one", "two", undefined]);
    // A glob matching nothing stays as the string, so Jest reports it.
    assert.equal(projects.at(-1) as unknown, "typo/*");
    projects = projects.slice(0, -1);
    for (const project of projects) assert.equal(typeof project, "object");
    assert.equal(projects[0].rootDir, undefined);
    assert.equal(projects[0].setupFilesAfterEnv[0], "./own.js");
    for (const project of projects) {
      assert.match(norm(project.setupFilesAfterEnv.at(-1)), /test-orchestrator\/jest-setup\.cjs$/);
      assert.equal(project.setupFilesAfterEnv.length, project === projects[0] ? 2 : 1);
    }
    assert.match(norm(projects[1].rootDir), /\/packages\/dir$/);
    assert.match(norm(projects[2].rootDir), /\/x$/);
    assert.match(norm(projects[3].rootDir), /\/globbed\/one$/);
    assert.match(norm(projects[4].rootDir), /\/globbed\/two$/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
