import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    // The stub stands in for Vitest: it imports the wrapper from the --config= arg while the adapter's temp dir still exists.
    let loaded: { test: { include?: string[]; setupFiles: string[]; workspace?: unknown; projects?: { extends?: boolean | string; root?: string; test: { name?: string; setupFiles?: string | string[] } }[] } } | undefined;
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

test("inline projects get our setup file after their own, and an extends: true project keeps the root's copy only", { skip }, async () => {
  // Arrange: three inline projects: own string setupFiles, own array setupFiles, and one that extends the root config.
  const config = await loadWrapper({
    "vitest.config.mjs": `export default { test: { projects: [
      { test: { name: "a", setupFiles: "./a-setup.ts" } },
      { test: { name: "b", setupFiles: ["./b1.ts", "./b2.ts"] } },
      { extends: true, test: { name: "c" } },
      { extends: "./vitest.shared.ts", test: { name: "d" } },
    ] } };`,
  });

  // Assert: each project's own setup files run first, ours after; the extends project is untouched (the root list reaches it once).
  const ours = /test-orchestrator\/vitest-setup\.ts$/;
  assert.equal(config.test.projects?.length, 4);
  const [a, b, c, d] = config.test.projects ?? [];
  const aFiles = a.test.setupFiles as string[];
  assert.equal(aFiles.length, 2);
  assert.equal(aFiles[0], "./a-setup.ts");
  assert.match(aFiles[1], ours);
  const bFiles = b.test.setupFiles as string[];
  assert.equal(bFiles.length, 3);
  assert.deepEqual(bFiles.slice(0, 2), ["./b1.ts", "./b2.ts"]);
  assert.match(bFiles[2], ours);
  assert.equal(c.extends, true);
  assert.equal(c.test.setupFiles, undefined);
  // A string extends does not inherit the root config, so it needs ours (Vitest merges its setupFiles after the extended file's).
  assert.equal(d.extends, "./vitest.shared.ts");
  assert.match((d.test.setupFiles as string[]).at(-1) ?? "", ours);
  // The root list still carries ours, as for a repo with no projects.
  assert.equal(config.test.setupFiles.length, 1);
  assert.match(config.test.setupFiles[0], ours);
});

test("string and glob project entries become inline projects that extend their config, set their root and carry our setup file", { skip }, async () => {
  // Arrange: a glob that matches one folder with a config and one without, plus a direct config file path.
  const config = await loadWrapper({
    "vitest.config.mjs": `export default { test: { projects: ["packages/*", "!packages/legacy", "*/*/vitest.config.mjs", "vendor/*/*/vitest.config.mjs", "tools/vitest.config.ts"] } };`,
    "packages/legacy/vitest.config.mjs": `export default { test: { name: "legacy" } };`,
    "vendor/node_modules/dep/vitest.config.mjs": `export default { test: { name: "dep" } };`,
    "packages/with-config/vitest.config.mjs": `export default { test: { name: "with-config" } };`,
    "packages/bare/index.ts": "export {};",
    "tools/vitest.config.ts": `export default { test: { name: "tools" } };`,
  });

  // Assert: one inline project per match, in glob order, each rooted at its folder and carrying only our setup file.
  const ours = /test-orchestrator\/vitest-setup\.ts$/;
  const norm = (path: unknown) => String(path).replaceAll("\\", "/");
  const projects = config.test.projects ?? [];
  // "!packages/legacy" and node_modules are excluded, so legacy and dep never appear (the */*/ pattern would find their configs).
  // Overlapping entries ("packages/*" and "*/*/vitest.config.mjs" both reach with-config) give each project once: bare, with-config, tools.
  assert.equal(projects.length, 3);
  assert.ok(projects.every((project) => !/legacy|node_modules/.test(String(project.root))));
  const [bare, withConfig] = projects;
  const tools = projects.at(-1)!;
  assert.match(norm(bare.root), /\/packages\/bare$/);
  assert.equal(bare.extends, undefined);
  assert.equal((bare.test.setupFiles as string[]).length, 1);
  assert.match((bare.test.setupFiles as string[])[0], ours);
  assert.match(norm(withConfig.root), /\/packages\/with-config$/);
  assert.match(norm(withConfig.extends), /\/packages\/with-config\/vitest\.config\.mjs$/);
  assert.match((withConfig.test.setupFiles as string[])[0], ours);
  assert.match(norm(tools.root), /\/tools$/);
  assert.match(norm(tools.extends), /\/tools\/vitest\.config\.ts$/);
  assert.match((tools.test.setupFiles as string[])[0], ours);
});

test("a test.workspace array and a root workspace file both become test.projects with our setup file and no test.workspace", { skip }, async () => {
  // Arrange: four repos, each declaring the same two projects (one inline, one folder) through a different workspace route.
  const entries = `[{ test: { name: "inline", setupFiles: "./own.ts" } }, "packages/lib"]`;
  const files = { "packages/lib/index.ts": "export {};" };
  const viaArray = await loadWrapper({ ...files, "vitest.config.mjs": `export default { test: { workspace: ${entries} } };`});
  const viaRootFile = await loadWrapper({ ...files, "vitest.workspace.mjs": `export default ${entries};`});
  const viaJsonFile = await loadWrapper({ ...files, "vitest.workspace.json": JSON.stringify([{ test: { name: "inline", setupFiles: "./own.ts" } }, "packages/lib"]) });
  const viaPath = await loadWrapper({ ...files, "ws/list.mjs": `export default ${entries};`, "vitest.config.mjs": `export default { test: { workspace: "./ws/list.mjs" } };`});

  // Assert: every route ends as test.projects (inline project: own file then ours; folder: rooted, ours only) and test.workspace is gone.
  for (const config of [viaArray, viaRootFile, viaJsonFile, viaPath]) {
    assert.equal(config.test.workspace, undefined);
    assert.equal(config.test.projects?.length, 2);
    const [inline, lib] = config.test.projects ?? [];
    assert.equal((inline.test.setupFiles as string[])[0], "./own.ts");
    assert.match((inline.test.setupFiles as string[])[1], /test-orchestrator\/vitest-setup\.ts$/);
    assert.match(String(lib.root).replaceAll("\\", "/"), /\/packages\/lib$/);
    assert.match((lib.test.setupFiles as string[])[0], /test-orchestrator\/vitest-setup\.ts$/);
  }
});

test("inline entries from a workspace file in a subfolder keep resolving their root and extends against that folder", { skip }, async () => {
  // Arrange: the workspace file lives in ws/, so "./lib" there means ws/lib.
  const config = await loadWrapper({
    "vitest.config.mjs": `export default { test: { workspace: "./ws/list.mjs" } };`,
    "ws/list.mjs": `export default [{ root: "./lib", test: { name: "a" } }, { extends: "./shared.mjs", test: { name: "b" } }];`,
  });

  // Assert: both are anchored at ws/, not at the repo root.
  const norm = (path: unknown) => String(path).replaceAll("\\", "/");
  const [a, b] = config.test.projects ?? [];
  assert.match(norm(a.root), /\/ws\/lib$/);
  assert.match(norm(b.extends), /\/ws\/shared\.mjs$/);
});
