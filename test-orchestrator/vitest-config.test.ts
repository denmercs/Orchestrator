import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { defaultControls } from "./controls.ts";
import { vitestAdapter } from "./vitest.ts";

// The wrapper is generated code that runs against the target repo's own Vitest, so these tests import it for real.
// They need Vitest installed in the determinism fixture (`npm install` there); without it they are skipped.
const fixtureModules = resolve(import.meta.dirname, "fixtures", "determinism-app", "node_modules");
const skip = existsSync(join(fixtureModules, "vitest")) ? false : "install Vitest in test-orchestrator/fixtures/determinism-app first";

// A throwaway repo root with the given files and the fixture's Vitest linked in; returns the wrapper's resolved config.
async function loadWrapper(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "testorch-wrapper-"));
  try {
    symlinkSync(fixtureModules, join(root, "node_modules"), "junction");
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
    // The stub stands in for Vitest: it imports the wrapper from the --config= arg while the adapter's temp dir still exists.
    let loaded: { test: { include?: string[]; setupFiles: string[] } } | undefined;
    const adapter = vitestAdapter({
      spawnProcess: async (args) => {
        const configArg = args.find((arg) => arg.startsWith("--config="));
        assert.ok(configArg);
        loaded = (await import(pathToFileURL(configArg.slice("--config=".length)).href)).default;
      },
    });
    // The stub writes no report, so the run then fails with a missing-report error.
    await assert.rejects(adapter.run({ root, tests: [], env: {}, controls: defaultControls }), { message: /vitest produced no usable report/ });
    assert.ok(loaded);
    return loaded;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a repo config that imports ./vite.config without an extension still loads, and its setupFiles are kept with ours appended", { skip }, async () => {
  // Arrange: the common vitest.config.ts that merges an extensionless vite.config import (plain Node cannot load this).
  const config = await loadWrapper({
    "vite.config.ts": `export default { test: { include: ["*.spec.ts"], setupFiles: ["./repo-setup.ts"] } };`,
    "vitest.config.ts": `import { mergeConfig } from "vitest/config";\nimport viteConfig from "./vite.config";\nexport default mergeConfig(viteConfig, { test: { globals: true } });`,
  });

  // Assert: the repo's own settings survive, and the orchestrator's setup file comes after the repo's.
  assert.deepEqual(config.test.include, ["*.spec.ts"]);
  assert.equal(config.test.setupFiles.length, 2);
  assert.equal(config.test.setupFiles[0], "./repo-setup.ts");
  assert.match(config.test.setupFiles[1], /test-orchestrator\/vitest-setup\.ts$/);
});

test("a repo config written as a function is resolved before the merge", { skip }, async () => {
  // Arrange: a config function, which Vitest calls with the command and mode.
  const config = await loadWrapper({
    "vitest.config.ts": `export default ({ mode }: { mode: string }) => ({ test: { include: [mode + ".spec.ts"] } });`,
  });

  // Assert: the function was called with mode "test" and the setup file was added.
  assert.deepEqual(config.test.include, ["test.spec.ts"]);
  assert.match(config.test.setupFiles[0], /vitest-setup\.ts$/);
});

test("with no repo config the wrapper still adds the setup file", { skip }, async () => {
  // Act
  const config = await loadWrapper({});

  // Assert
  assert.equal(config.test.setupFiles.length, 1);
  assert.match(config.test.setupFiles[0], /test-orchestrator\/vitest-setup\.ts$/);
});
