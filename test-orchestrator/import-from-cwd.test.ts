import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importFromCwd } from "./import-from-cwd.ts";

function withPackage(packageJson: object, run: (cwd: string) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "testorch-import-"));
  const dir = join(cwd, "node_modules", "pkg");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pkg", ...packageJson }));
  writeFileSync(join(dir, "index.mjs"), "export const value = 42;\n");
  return run(cwd).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

test("imports the ES module entry of an installed package", () =>
  withPackage({ exports: { ".": { import: "./index.mjs" }, "./package.json": "./package.json" } }, async (cwd) => {
    assert.equal((await importFromCwd("pkg", cwd))?.value, 42);
  }));

test("returns undefined for a package that is not installed", async () => {
  assert.equal(await importFromCwd("nope-not-here", tmpdir(), false), undefined);
});

test("an installed package without an ES module entry throws when required", () =>
  withPackage({ main: "index.mjs" }, async (cwd) => {
    await assert.rejects(importFromCwd("pkg", cwd), /ES module entry of pkg/);
  }));

test("an installed package without an ES module entry is skipped when optional", () =>
  withPackage({ main: "index.mjs" }, async (cwd) => {
    assert.equal(await importFromCwd("pkg", cwd, false), undefined);
  }));
