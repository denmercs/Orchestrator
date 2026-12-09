import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findPluginDir, pluginWebDir } from "./plugin-dir";

function tree() {
  const root = mkdtempSync(join(tmpdir(), "plugin-dir-"));
  writeFileSync(join(root, "paseo-plugin.json"), "{}", "utf8");
  mkdirSync(join(root, "dist", "server"), { recursive: true });
  return { root, deep: join(root, "dist", "server"), done: () => rmSync(root, { recursive: true, force: true }) };
}

test("findPluginDir walks up from a nested folder to the one holding paseo-plugin.json, and web is beside it", () => {
  // Arrange: a plugin folder with the manifest at its root and the code two levels down.
  const { root, deep, done } = tree();
  try {
    // Act + Assert: from the root itself and from the nested folder, both find the root.
    assert.equal(findPluginDir(deep), root);
    assert.equal(findPluginDir(root), root);
    assert.equal(pluginWebDir(deep), join(root, "web"));
  } finally {
    done();
  }
});

test("findPluginDir answers null when no folder above holds the manifest, and pluginWebDir falls back to web beside the start", () => {
  // Arrange: a folder tree with no manifest (the temp dir's own parents hold none).
  const root = mkdtempSync(join(tmpdir(), "plugin-dir-none-"));
  try {
    // Act + Assert
    assert.equal(findPluginDir(root), null);
    assert.equal(pluginWebDir(root), join(root, "web"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
