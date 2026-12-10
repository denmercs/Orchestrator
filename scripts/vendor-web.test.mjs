import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root));
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

test("the vendored page library is byte for byte the pinned htm build", () => {
  // Arrange and act: hash the served copy and the package it came from.
  const vendored = sha256(read("web/vendor/htm-preact-standalone.module.js"));
  const source = sha256(read("node_modules/htm/preact/standalone.module.js"));
  // Assert: a hand edit or a version drift changes the hash.
  assert.equal(vendored, source);
});

test("git never converts the vendored files, so a Windows checkout stays byte-exact", () => {
  // Arrange and act: ask git how it treats the two vendored files.
  const files = ["web/vendor/htm-preact-standalone.module.js", "web/vendor/LICENSES.txt"];
  const out = execFileSync("git", ["check-attr", "text", "--", ...files], {
    cwd: new URL(root),
    encoding: "utf8",
  });
  // Assert: text is unset (-text), so core.autocrlf cannot rewrite line endings.
  const lines = out.trim().split(/\r?\n/);
  assert.equal(lines.length, files.length);
  for (const [i, line] of lines.entries()) assert.equal(line, `${files[i]}: text: unset`);
});

test("the licence file credits Preact and htm", () => {
  const text = read("web/vendor/LICENSES.txt").toString("utf8");
  assert.match(text, /Preact/);
  assert.match(text, /htm/);
  assert.match(text, /MIT License/); // Preact
  assert.match(text, /Apache License/); // htm
});

test("package.json publishes web/ and pins htm to an exact version", () => {
  const pkg = JSON.parse(read("package.json").toString("utf8"));
  assert.ok(pkg.files.includes("web/"));
  assert.match(pkg.devDependencies.htm, /^\d+\.\d+\.\d+$/);
});
