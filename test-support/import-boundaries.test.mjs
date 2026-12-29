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

// [name, file, import specifier, violates a boundary]
const CASES = [
  ["shared/ never imports server/", "shared/a.ts", "../server/other", true],
  ["shared/ never imports client/", "shared/a.ts", "../client/other", true],
  ["client/ never imports server/", "client/a.tsx", "../server/other", true],
  ["server/ never imports client/", "server/a.ts", "../client/other", true],
  ["web/ never imports server/", "web/a.js", "../server/other", true],
  ["web/ never imports shared/", "web/a.js", "../shared/other", true],
  ["test-orchestrator/ never imports shared/", "test-orchestrator/a.ts", "../shared/other", true],
  ["a skill script never leaves its skill folder", "skills/plan/some-skill/scripts/run.mjs", "../../other-skill/scripts/run.mjs", true],
  ["a nested skill script never leaves its skill folder", "skills/plan/some-skill/scripts/lib/run.mjs", "../../../other-skill/x.mjs", true],
  ["client/ may import shared/", "client/a.tsx", "../shared/other", false],
  ["server/ may import shared/", "server/a.ts", "../shared/other", false],
  ["a skill script may import inside its skill folder", "skills/plan/some-skill/scripts/run.mjs", "../lib/other.mjs", false],
  ["a nested skill script may import a sibling script", "skills/plan/some-skill/scripts/lib/run.mjs", "../other.mjs", false],
  ["test files may reach across folders", "shared/a.test.ts", "../server/other", false],
];

for (const [name, path, specifier, banned] of CASES) {
  test(name, () => {
    const rules = lint(path, importing(specifier));
    assert.equal(rules.includes(RULE), banned, `${path} importing ${specifier}: ${JSON.stringify(rules)}`);
  });
}
