import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const runner = resolve("test-orchestrator/argv-runner.mjs");
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// A temp repo root holding one fake package whose bin records how it was started.
const fakeRoot = (manifest: Record<string, unknown>) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "argv-runner-")));
  roots.push(root);
  const pkg = join(root, "node_modules", "fakebin");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fakebin", version: "1.0.0", ...manifest }));
  writeFileSync(
    join(pkg, "bin.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(root, "seen.json"))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n`,
  );
  return root;
};

const args = ["run", "src/a b.test.ts:12", `-t`, `it's "quoted" ^$ (x)`, "--flag=a b"];

for (const [label, bin] of [["a string bin", "bin.mjs"], ["a bin map keyed by the package name", { fakebin: "bin.mjs" }]] as const) {
  test(`replays the argv file into the package's bin, from the repo root, when bin is ${label}`, () => {
    // Arrange: args with spaces, quotes and shell metacharacters survive only if they never touch a shell.
    const root = fakeRoot({ bin });
    const argvFile = join(root, "argv.json");
    writeFileSync(argvFile, JSON.stringify(args));

    // Act
    const run = spawnSync(process.execPath, [runner, "fakebin", argvFile], { cwd: root, encoding: "utf8" });

    // Assert
    assert.equal(run.status, 0, run.stderr);
    const seen = JSON.parse(readFileSync(join(root, "seen.json"), "utf8"));
    assert.deepEqual(seen.argv, args);
    assert.equal(resolve(seen.cwd), resolve(root));
  });
}

test("a package that is not installed exits non-zero and names the package", () => {
  // Arrange: an empty root.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "argv-runner-")));
  roots.push(root);
  const argvFile = join(root, "argv.json");
  writeFileSync(argvFile, "[]");

  // Act
  const run = spawnSync(process.execPath, [runner, "nopkg", argvFile], { cwd: root, encoding: "utf8" });

  // Assert
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /nopkg/);
});

test("a package whose exports hide package.json still runs its bin", () => {
  // Arrange: `exports` without ./package.json makes require.resolve fail, so the runner must walk node_modules.
  const root = fakeRoot({ bin: "bin.mjs", exports: { ".": "./bin.mjs" } });
  const argvFile = join(root, "argv.json");
  writeFileSync(argvFile, JSON.stringify(args));

  // Act
  const run = spawnSync(process.execPath, [runner, "fakebin", argvFile], { cwd: root, encoding: "utf8" });

  // Assert
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "seen.json"), "utf8")).argv, args);
});

test("a package that declares no bin exits non-zero and names the package", () => {
  // Arrange
  const root = fakeRoot({});
  const argvFile = join(root, "argv.json");
  writeFileSync(argvFile, "[]");

  // Act
  const run = spawnSync(process.execPath, [runner, "fakebin", argvFile], { cwd: root, encoding: "utf8" });

  // Assert
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /fakebin.*no bin/);
});
