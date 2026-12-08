import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { replay, root } from "./fixtures/replay.ts";
import type { RunRequest } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";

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
