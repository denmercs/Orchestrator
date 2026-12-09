import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { fitsCommandLine } from "./shell-args.ts";
import { replay, root } from "./fixtures/replay.ts";
import type { RunRequest } from "./types.ts";
import { setupFileFor, vitestAdapter } from "./vitest.ts";

const cartTest = "cart.spec.js > cart applies a ten percent discount";

test("a replayed run with coverage on returns each test's functions, and the filters reach the spawn as file:line", async () => {
  // Arrange: record what the adapter asks the spawn for, then replay the recorded run.
  const requests: RunRequest[] = [];
  const spawn = async (request: RunRequest) => {
    requests.push(request);
    return replay(request);
  };

  // Act: ask for one test by its file:line, with coverage.
  const outcome = await vitestAdapter({ spawn }).run({ root, tests: ["cart.spec.js:13"], env: {}, controls: defaultControls, coverage: true });

  // Assert: the spawn saw the filter and the flag untouched; the outcome carries one entry per recorded test.
  assert.deepEqual(requests[0].tests, ["cart.spec.js:13"]);
  assert.equal(requests[0].coverage, true);
  assert.equal(outcome.coverage?.length, 6);
  const covering = (fn: string) => outcome.coverage?.filter((test) => test.functions.includes(fn)).map((test) => test.id);
  assert.deepEqual(covering("cart.js#applyDiscount"), [cartTest]);
  assert.deepEqual(covering("cart.js#shippingFee"), []);
  // The coverage ids are the ids of the report's tests, so a map can join them.
  const reported = outcome.results.map((result) => `${result.file} > ${result.name}`).sort();
  assert.deepEqual(outcome.coverage?.map((test) => test.id).sort(), reported);
});

test("a run without coverage returns no coverage", async () => {
  // Act
  const outcome = await vitestAdapter({ spawn: replay }).run({ root, tests: [], env: {}, controls: defaultControls });

  // Assert: the report still parses, and nothing is invented.
  assert.equal(outcome.results.length, 6);
  assert.equal(outcome.coverage, undefined);
});

// Captures the args the adapter hands to the spawn, instead of starting Vitest; the missing report makes the run fail after the spawn.
const spawnedArgs = async (flake: Pick<RunRequest, "testNamePattern" | "shuffleSeed"> = {}) => {
  const seen: string[][] = [];
  const adapter = vitestAdapter({ spawnProcess: async (args) => void seen.push(args) });
  await assert.rejects(adapter.run({ root, tests: ["a.test.ts"], env: {}, controls: defaultControls, ...flake }), { message: /vitest produced no usable report/ });
  // The report and config paths sit in a fresh temp dir per run, so leave them out of the comparison.
  return seen[0].filter((arg) => !arg.startsWith("--outputFile=") && !arg.startsWith("--config="));
};

test("a test name pattern is passed as one -t argument", async () => {
  // Arrange: a pattern with spaces and regex characters, which must stay one argv element.
  const testNamePattern = "adds (two) numbers";

  // Act
  const args = await spawnedArgs({ testNamePattern });

  // Assert: -t and the untouched pattern come last, after the plain args.
  assert.deepEqual(args, [...(await spawnedArgs()), "-t", "adds (two) numbers"]);
});

test("a shuffle seed turns on seeded shuffling in place of the pinned seed", async () => {
  // Act
  const args = await spawnedArgs({ shuffleSeed: 42 });

  // Assert: shuffling on with that seed, so a flake check can repeat an order.
  const expected = (await spawnedArgs()).flatMap((arg) => (arg.startsWith("--sequence.seed=") ? ["--sequence.shuffle", "--sequence.seed=42"] : [arg]));
  assert.deepEqual(args, expected);
});

test("a plain request adds neither control", async () => {
  // Act
  const args = await spawnedArgs();

  // Assert: ordinary runs keep file order, run every test and use the pinned seed.
  assert.ok(args.includes("a.test.ts"));
  assert.ok(!args.includes("-t"));
  assert.ok(!args.includes("--sequence.shuffle"));
  assert.ok(args.includes(`--sequence.seed=${defaultControls.seed}`));
});

test("a pattern and a shuffle seed together both reach the Vitest args", async () => {
  // Act
  const args = await spawnedArgs({ testNamePattern: "^cart$", shuffleSeed: 3 });

  // Assert
  assert.ok(args.includes("--sequence.shuffle"));
  assert.ok(args.includes("--sequence.seed=3"));
  assert.deepEqual(args.slice(-2), ["-t", "^cart$"]);
});

test("listSpecs asks Vitest to list the spec files and returns each relative to the root", async () => {
  // Arrange: a fake process that records the command and writes the list the way `vitest list --json` would.
  const posixRoot = root.replaceAll("\\", "/");
  const seen: { args: string[]; cwd: string; config: string }[] = [];
  const spawnProcess = async (args: string[], { cwd }: { cwd: string }) => {
    const configArg = args.find((arg) => arg.startsWith("--config="))!.slice("--config=".length);
    seen.push({ args, cwd, config: readFileSync(configArg, "utf8") });
    const jsonPath = args.find((arg) => arg.startsWith("--json="))!.slice("--json=".length);
    writeFileSync(jsonPath, JSON.stringify([{ file: `${posixRoot}/cart.spec.js` }, { file: `${posixRoot}/cart.spec.js`, name: "second test" }, { file: `${posixRoot}/price.spec.js` }]));
  };

  // Act
  const specs = await vitestAdapter({ spawnProcess }).listSpecs!(root, {});

  // Assert: the files-only list command with the wrapper config (which loads the repo's config), and one relative path per file.
  assert.deepEqual(seen[0].args.map((arg) => arg.replace(/=.*/, "=")), ["vitest", "list", "--filesOnly", "--json=", "--config="]);
  assert.match(seen[0].config, /vitest\.config\.js/);
  assert.equal(seen[0].cwd, root);
  assert.deepEqual(specs, ["cart.spec.js", "price.spec.js"]);
});

test("listSpecs rejects when Vitest cannot start", async () => {
  const spawnProcess = async () => {
    throw new Error("spawn npx ENOENT");
  };
  await assert.rejects(() => vitestAdapter({ spawnProcess }).listSpecs!(root, {}), /spawn npx ENOENT/);
});

// A report with one file that has no tests, as Vitest writes for a file that failed to load or was filtered out.
const reportOfEmptyFile = (file: Record<string, unknown>) => JSON.stringify({ testResults: [{ name: join(root, "broken.test.js"), assertionResults: [], ...file }] });

test("a file that fails to load, with the loader's message, is one failed result", async () => {
  // Arrange
  const report = reportOfEmptyFile({ status: "failed", message: "SyntaxError: Unexpected token" });

  // Act
  const outcome = await vitestAdapter({ spawn: async () => ({ report }) }).run({ root, tests: [], env: {}, controls: defaultControls });

  // Assert: never reads as a pass; named by its file.
  assert.deepEqual(outcome.results.map((result) => [result.file, result.status, result.message]), [["broken.test.js", "failed", "SyntaxError: Unexpected token"]]);
});

test("a failed file with no message and no tests (a filtered-out file) stays empty", async () => {
  // Arrange
  const report = reportOfEmptyFile({ status: "failed", message: "" });

  // Act
  const outcome = await vitestAdapter({ spawn: async () => ({ report }) }).run({ root, tests: [], env: {}, controls: defaultControls });

  // Assert
  assert.deepEqual(outcome.results, []);
});

// --- Long filter lists ride in an argv file replayed by the runner, not on the command line ---

const runnerPath = fileURLToPath(new URL("./argv-runner.mjs", import.meta.url));

// `count` specs under long directory names, one with brackets (a positional filter is not a glob, so it must pass through as given).
const longListFiles = (count: number) =>
  Array.from({ length: count }, (_, i) => `packages/a-rather-long-package-name-${i}/src/features/some-deeply-nested-feature-folder/spec-${i}${i === 7 ? "[x]" : ""}.test.js`);

// Runs the adapter on a request with a fake process that reads the wrapper and the argv file before the adapter deletes them.
const spawnedWith = async (extra: Partial<RunRequest>) => {
  const seen: { args: string[]; node?: boolean; config: string; argvFile?: string[] }[] = [];
  const spawnProcess = async (args: string[], options: { node?: boolean }) => {
    const argvFile = options.node ? (JSON.parse(readFileSync(args[2]!, "utf8")) as string[]) : undefined;
    const configArg = (argvFile ?? args).find((arg) => arg.startsWith("--config="))!.slice("--config=".length);
    seen.push({ args, node: options.node, config: readFileSync(configArg, "utf8"), argvFile });
  };
  await assert.rejects(vitestAdapter({ spawnProcess }).run({ root, env: {}, controls: defaultControls, tests: [], ...extra }), { message: /vitest produced no usable report/ });
  return seen[0]!;
};

test("a long file:line list spawns the argv runner with an argv file holding every file:line, and the wrapper has no filters", async () => {
  // Arrange: ~500 long filters would overflow cmd.exe's command line if they rode in argv.
  const tests = longListFiles(500).map((file) => `${file}:1`);

  // Act
  const { args, node, argvFile, config } = await spawnedWith({ tests });

  // Assert: the runner starts through node with the vitest package and the argv file; nothing else rides on the command line.
  assert.equal(node, true);
  assert.deepEqual([args[0], args[1], args.length], [runnerPath, "vitest", 3]);
  assert.ok(fitsCommandLine(args));
  // Assert: the file holds the argv a short list uses (after the bin name), every file:line included.
  assert.equal(argvFile![0], "run");
  assert.deepEqual(argvFile!.filter((arg) => arg.endsWith(":1")), tests);
  assert.ok(argvFile!.includes("packages/a-rather-long-package-name-7/src/features/some-deeply-nested-feature-folder/spec-7[x].test.js:1"));
  assert.ok(!argvFile!.includes("-t"));
  // Assert: the wrapper carries only the setup files.
  assert.ok(!/^const filters/m.test(config));
});

test("a long list with a flake check's test name puts -t and the name in the argv file", async () => {
  // Arrange
  const tests = longListFiles(500).map((file) => `${file}:1`);

  // Act
  const { args, argvFile } = await spawnedWith({ tests, testNamePattern: "flake name" });

  // Assert: -t rides at the end of the file, and not on the command line.
  assert.deepEqual(argvFile!.slice(-2), ["-t", "flake name"]);
  assert.ok(!args.includes("-t"));
});

test("a short file:line list keeps file:line positional on the npx command and adds no filters to the wrapper", async () => {
  // Act
  const { args, node, config } = await spawnedWith({ tests: ["cart.spec.js:13"] });

  // Assert: exactly today's argv, no node runner, and the wrapper is unchanged.
  assert.ok(args.includes("cart.spec.js:13"));
  assert.equal(args[0], "vitest");
  assert.notEqual(node, true);
  assert.ok(!/^const filters/m.test(config));
});

// --- The setup file follows the build: .ts from source, .js from the compiled package ---

test("the setup file has the extension of the loaded vitest module, so the built package points at vitest-setup.js", async () => {
  // Arrange: where the module may load from, source or the compiled package.
  const fromSource = "file:///pkg/vitest.ts";
  const fromBuild = "file:///pkg/dist/vitest.js";

  // Act + Assert: the name follows the module's own extension.
  assert.equal(setupFileFor(fromSource), "file:///pkg/vitest-setup.ts");
  assert.equal(setupFileFor(fromBuild), "file:///pkg/dist/vitest-setup.js");

  // Assert: a real run points the wrapper at the setup file that sits next to this (source) module.
  const { config } = await spawnedWith({ tests: [] });
  const ours = JSON.parse(/^const ours = (.*);$/m.exec(config)![1]!) as string[];
  assert.deepEqual(ours.map((file) => file.split("/").pop()), ["vitest-setup.ts"]);
});
