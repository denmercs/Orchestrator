import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const biome = join(repo, "node_modules", ".bin", process.platform === "win32" ? "biome.cmd" : "biome");

// A scratch folder with the repo's biome.json, so a violating file never lands in the repo.
let scratch;
before(() => {
  scratch = mkdtempSync(join(tmpdir(), "import-boundaries-"));
  const config = readFileSync(join(repo, "biome.json"), "utf8").replace('"enabled": true, "clientKind"', '"enabled": false, "clientKind"');
  writeFileSync(join(scratch, "biome.json"), config);
});
after(() => rmSync(scratch, { recursive: true, force: true }));

// Rule names Biome reports for the file, after writing `source` at `path` inside the scratch folder.
function lint(path, source) {
  const file = join(scratch, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  const run = spawnSync(biome, ["lint", "--colors=off", "--reporter=json", path], { cwd: scratch, encoding: "utf8" });
  const json = run.stdout.slice(run.stdout.indexOf("{"));
  return JSON.parse(json).diagnostics.map((d) => d.category);
}

const RULE = "lint/style/noRestrictedImports";
const importing = (specifier) => `import { x } from "${specifier}";\nexport const y = x;\n`;

const BANNED = [
  ["shared/ never imports server/", "shared/a.ts", "../server/other"],
  ["shared/ never imports client/", "shared/a.ts", "../client/other"],
  ["client/ never imports server/", "client/a.tsx", "../server/other"],
  ["server/ never imports client/", "server/a.ts", "../client/other"],
  ["web/ never imports server/", "web/a.js", "../server/other"],
  ["web/ never imports shared/", "web/a.js", "../shared/other"],
  ["test-orchestrator/ never imports shared/", "test-orchestrator/a.ts", "../shared/other"],
  ["a skill script never leaves its skill folder", "skills/plan/some-skill/scripts/run.mjs", "../../other-skill/scripts/run.mjs"],
  ["a nested skill script never leaves its skill folder", "skills/plan/some-skill/scripts/lib/run.mjs", "../../../other-skill/x.mjs"],
];

for (const [name, path, specifier] of BANNED) {
  test(`${name}`, () => {
    // Arrange and act: lint a file that crosses the boundary.
    const rules = lint(path, importing(specifier));
    // Assert: Biome rejects the import, so a violation fails `npm run lint`.
    assert.ok(rules.includes(RULE), `expected ${RULE} for ${path} importing ${specifier}, got ${JSON.stringify(rules)}`);
  });
}

const ALLOWED = [
  ["client/ may import shared/", "client/a.tsx", "../shared/other"],
  ["server/ may import shared/", "server/a.ts", "../shared/other"],
  ["shared/ may import its own folder", "shared/a.ts", "./other"],
  ["a skill script may import inside its skill folder", "skills/plan/some-skill/scripts/run.mjs", "../lib/other.mjs"],
  ["a nested skill script may import a sibling script", "skills/plan/some-skill/scripts/lib/run.mjs", "../other.mjs"],
];

for (const [name, path, specifier] of ALLOWED) {
  test(name, () => {
    const rules = lint(path, importing(specifier));
    assert.ok(!rules.includes(RULE), `unexpected ${RULE} for ${path} importing ${specifier}`);
  });
}

test("test files may reach across folders", () => {
  // Tests legitimately import from other layers, so the boundaries skip them.
  const rules = lint("shared/a.test.ts", importing("../server/other"));
  assert.ok(!rules.includes(RULE));
});
