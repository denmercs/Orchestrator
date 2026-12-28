import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { factoryDir } from "./factory-layout";
import { factoryRepos, factoryReposFile } from "./factory-repos";

const repoWithFactory = () => {
  const root = mkdtempSync(join(tmpdir(), "factory-repos-"));
  mkdirSync(factoryDir(root), { recursive: true });
  return root;
};

test("with no repos.json the harness repo ticks alone", () => {
  const home = repoWithFactory();
  assert.deepEqual(factoryRepos(home), [home]);
});

test("a listed repo with its own factory ticks after the harness repo", () => {
  const home = repoWithFactory();
  const other = repoWithFactory();
  writeFileSync(factoryReposFile(home), JSON.stringify([other, home]));
  assert.deepEqual(factoryRepos(home), [home, other]);
});

test("a listed repo without a factory folder, a non-string and broken JSON are skipped", () => {
  const home = repoWithFactory();
  const bare = mkdtempSync(join(tmpdir(), "factory-repos-bare-"));
  writeFileSync(factoryReposFile(home), JSON.stringify([bare, 7, ""]));
  assert.deepEqual(factoryRepos(home), [home]);
  writeFileSync(factoryReposFile(home), "{not json");
  assert.deepEqual(factoryRepos(home), [home]);
});
