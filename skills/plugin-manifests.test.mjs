// Checks the Claude Code and Cursor plugin manifests. Schemas (read 2026-12-14):
//   https://code.claude.com/docs/en/plugins-reference
//   https://code.claude.com/docs/en/plugin-marketplaces
//   https://github.com/cursor/plugins/blob/main/schemas/plugin.schema.json
//   https://github.com/cursor/plugins/blob/main/schemas/marketplace.schema.json
// Cursor decisions (read 2026-12-14, https://cursor.com/docs/plugins redirects to docs.grok.com):
//   https://docs.grok.com/build/agents-window/reference/plugins ('MCP servers', 'component discovery', 'multi-plugin repositories')
//   https://docs.grok.com/build/agents-window/plugins ('Installing plugins', 'Test plugins locally')
//   - MCP: Cursor expands ${CURSOR_PLUGIN_ROOT} (and ${CLAUDE_PLUGIN_ROOT}) in command, args, env and cwd, so the Cursor
//     manifest passes --kit ${CURSOR_PLUGIN_ROOT}; the launcher needs no change.
//   - Skills: default discovery scans only skills/<name>/SKILL.md (one level), so the Cursor manifest lists the four phase
//     folders (parents of <name>/SKILL.md folders), the documented form; the Claude manifest lists each skill folder.
//     checkPlugin expands either form to skill folders before comparing with skills/*/*/SKILL.md.
//   - Marketplace: owner is required by the docs page (optional in the schema); a source is a path relative to the repo root.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { NEEDLES } from "./kit-needles.mjs";

const CURSOR_KEYS = ["name", "version", "description", "author", "homepage", "repository", "license", "keywords", "logo", "skills", "agents", "commands", "rules", "mcpServers", "hooks"];

function skillDirs(root) {
  const out = [];
  const skills = join(root, "skills");
  if (!existsSync(skills)) return out;
  for (const phase of readdirSync(skills, { withFileTypes: true })) {
    if (!phase.isDirectory()) continue;
    for (const s of readdirSync(join(skills, phase.name), { withFileTypes: true })) {
      if (s.isDirectory() && existsSync(join(skills, phase.name, s.name, "SKILL.md"))) out.push(`./skills/${phase.name}/${s.name}`);
    }
  }
  return out.sort();
}

// A skills entry names a skill folder (holds SKILL.md) or a parent folder of skill folders.
function expandSkillEntry(root, entry) {
  const rel = String(entry).replace(/^\.\//, "").replace(/\/+$/, "");
  const dir = join(root, rel);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  if (existsSync(join(dir, "SKILL.md"))) return [`./${rel}`];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "SKILL.md")))
    .map((e) => `./${rel}/${e.name}`);
}

function load(root, rel, problems) {
  const full = join(root, rel);
  if (!existsSync(full)) return void problems.push(`${rel}: missing`);
  try {
    return JSON.parse(readFileSync(full, "utf8"));
  } catch {
    problems.push(`${rel}: not valid JSON`);
  }
}

// Both hosts expand their own and the other's plugin-root variable in MCP args.
const ROOT_VARS = [`\${CLAUDE_PLUGIN_ROOT}`, `\${CURSOR_PLUGIN_ROOT}`];
const withRootVar = (arg, root) => ROOT_VARS.reduce((a, v) => a.replaceAll(v, root), String(arg));

function checkPaths(rel, value, root, problems) {
  const list = Array.isArray(value) ? value : [value];
  for (const p of list) {
    if (typeof p !== "string" || !p.startsWith("./")) problems.push(`${rel}: path ${JSON.stringify(p)} must start with ./`);
    else if (p.includes("*")) {
      if (expandPath(root, p).length === 0) problems.push(`${rel}: path ${p} matches no files`);
    } else if (!existsSync(join(root, p))) problems.push(`${rel}: path ${p} does not exist`);
  }
}

function checkPlugin(rel, plugin, root, problems, { cursor }) {
  if (!plugin) return;
  if (typeof plugin.name !== "string" || !plugin.name) problems.push(`${rel}: name is required`);
  if (cursor) for (const k of Object.keys(plugin)) if (!CURSOR_KEYS.includes(k)) problems.push(`${rel}: unknown key ${k}`);
  if (plugin.skills !== undefined) {
    checkPaths(rel, plugin.skills, root, problems);
    const listed = (Array.isArray(plugin.skills) ? plugin.skills : [plugin.skills]).flatMap((e) => expandSkillEntry(root, e)).sort();
    if (JSON.stringify(listed) !== JSON.stringify(skillDirs(root))) problems.push(`${rel}: skills differ from skills/*/*/SKILL.md`);
  }
  if (plugin.rules !== undefined) checkPaths(rel, plugin.rules, root, problems);
  if (plugin.mcpServers && typeof plugin.mcpServers === "object" && !Array.isArray(plugin.mcpServers)) {
    for (const [name, srv] of Object.entries(plugin.mcpServers)) {
      for (const arg of srv.args ?? []) {
        const text = String(arg);
        if (!ROOT_VARS.some((v) => text.includes(v)) && !text.startsWith("./")) continue;
        const path = text.startsWith("./") ? join(root, text) : withRootVar(text, root);
        if (!existsSync(path)) problems.push(`${rel}: mcpServers.${name} path ${arg} does not exist`);
      }
    }
  }
}

function checkMarketplace(rel, market, root, problems, { cursor }) {
  if (!market) return;
  if (typeof market.name !== "string" || !market.name) problems.push(`${rel}: name is required`);
  if (!cursor && (typeof market.owner?.name !== "string" || !market.owner.name)) problems.push(`${rel}: owner.name is required`);
  if (!Array.isArray(market.plugins) || market.plugins.length === 0) return void problems.push(`${rel}: plugins[] is required`);
  for (const p of market.plugins) {
    if (typeof p.name !== "string" || !p.name) problems.push(`${rel}: plugins[].name is required`);
    if (typeof p.source !== "string" || !p.source) problems.push(`${rel}: plugins[].source is required`);
    else checkPaths(rel, p.source, root, problems);
  }
}

// Returns a list of problems; empty means the manifests are fine.
export function checkManifests(root) {
  const problems = [];
  for (const [dir, cursor] of [[".claude-plugin", false], [".cursor-plugin", true]]) {
    checkPlugin(`${dir}/plugin.json`, load(root, `${dir}/plugin.json`, problems), root, problems, { cursor });
    checkMarketplace(`${dir}/marketplace.json`, load(root, `${dir}/marketplace.json`, problems), root, problems, { cursor });
  }
  return problems;
}

const asList = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const posix = (p) => p.split("\\").join("/");

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  if (statSync(dir).isFile()) return [dir];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() || (e.isSymbolicLink() && existsSync(join(e.parentPath, e.name)) && statSync(join(e.parentPath, e.name)).isFile()))
    .map((e) => join(e.parentPath, e.name));
}

// A path, a directory, or a glob ("*" within a name, "**" across folders) under root.
function expandPath(root, p) {
  const rel = String(p).replace(/^\.\//, "");
  if (!rel.includes("*")) return filesUnder(join(root, rel));
  const base = rel.slice(0, rel.indexOf("*")).replace(/[^/]*$/, "");
  const re = new RegExp(`^${rel.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, "(?:.*/)?")}$`);
  return filesUnder(join(root, base)).filter((f) => re.test(posix(relative(root, f))));
}

// Every file the manifests ship, as root-relative paths: manifests, skill dirs, rules and MCP launcher files.
// With source "./" the hosts copy the whole repo, so this covers the components the manifests declare, not every file in
// the installed copy (README.md and test-orchestrator/ are installed but not scanned).
export function shippedFiles(root) {
  const out = new Set();
  const add = (full) => out.add(posix(relative(root, full)));
  for (const dir of [".claude-plugin", ".cursor-plugin"]) {
    for (const name of ["plugin.json", "marketplace.json"]) {
      const full = join(root, dir, name);
      if (!existsSync(full)) continue;
      add(full);
      if (name !== "plugin.json") continue;
      let plugin;
      try {
        plugin = JSON.parse(readFileSync(full, "utf8"));
      } catch {
        continue;
      }
      for (const p of [...asList(plugin?.skills), ...asList(plugin?.rules)]) {
        if (typeof p === "string") expandPath(root, p).forEach(add);
      }
      const servers = plugin?.mcpServers;
      if (servers && typeof servers === "object" && !Array.isArray(servers)) {
        for (const srv of Object.values(servers)) {
          for (const arg of srv?.args ?? []) {
            const path = withRootVar(arg, root);
            const full = path.startsWith("./") ? join(root, path) : path;
            if (existsSync(full) && statSync(full).isFile() && !relative(root, full).startsWith("..")) add(full);
          }
        }
      }
    }
  }
  return [...out].sort();
}

// Finds forbidden strings (NEEDLES) in every shipped file; same line-by-line match as the kit scan.
export function scanShipped(root) {
  const findings = [];
  for (const file of shippedFiles(root)) {
    const text = readFileSync(join(root, file), "utf8");
    if (text.includes("\0")) continue;
    text.split("\n").forEach((lineText, i) => {
      for (const { text: needle, ignoreCase } of NEEDLES) {
        const hit = ignoreCase ? lineText.toLowerCase().includes(needle.toLowerCase()) : lineText.includes(needle);
        if (hit) findings.push({ file, line: i + 1, needle });
      }
    });
  }
  return findings;
}

function tempRoot(files) {
  const root = mkdtempSync(join(tmpdir(), "plugin-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

function withRoot(files, fn) {
  const root = tempRoot(files);
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SKILLS = ["./skills/a/x", "./skills/b/y"];
const launcher = `\${CLAUDE_PLUGIN_ROOT}/skills/a/x/run.mjs`;
const valid = () => ({
  "skills/a/x/SKILL.md": "x",
  "skills/a/x/run.mjs": "",
  "skills/b/y/SKILL.md": "y",
  ".claude-plugin/plugin.json": { name: "demo", skills: SKILLS, mcpServers: { s: { command: "node", args: [launcher] } } },
  ".claude-plugin/marketplace.json": { name: "m", owner: { name: "Demo" }, plugins: [{ name: "demo", source: "./" }] },
  ".cursor-plugin/plugin.json": { name: "demo", version: "0.1.0", skills: SKILLS, rules: "./rules" },
  ".cursor-plugin/marketplace.json": { name: "m", plugins: [{ name: "demo", source: "./" }] },
  "rules/a.mdc": "",
});
const without = (files, ...keys) => Object.fromEntries(Object.entries(files).filter(([k]) => !keys.includes(k)));

test("valid Claude and Cursor manifests pass", () => {
  withRoot(valid(), (root) => assert.deepEqual(checkManifests(root), []));
});

test("bad JSON fails", () => {
  withRoot({ ...valid(), ".claude-plugin/plugin.json": "{nope" }, (root) => {
    assert.deepEqual(checkManifests(root), [".claude-plugin/plugin.json: not valid JSON"]);
  });
});

test("missing name fails in plugin and marketplace", () => {
  const f = valid();
  f[".claude-plugin/plugin.json"] = { skills: SKILLS };
  f[".cursor-plugin/marketplace.json"] = { plugins: [{ name: "demo", source: "./" }] };
  withRoot(f, (root) => {
    assert.deepEqual(checkManifests(root), [".claude-plugin/plugin.json: name is required", ".cursor-plugin/marketplace.json: name is required"]);
  });
});

test("missing Claude owner.name fails", () => {
  withRoot({ ...valid(), ".claude-plugin/marketplace.json": { name: "m", plugins: [{ name: "demo", source: "./" }] } }, (root) => {
    assert.deepEqual(checkManifests(root), [".claude-plugin/marketplace.json: owner.name is required"]);
  });
});

test("missing plugins[].source fails", () => {
  withRoot({ ...valid(), ".cursor-plugin/marketplace.json": { name: "m", plugins: [{ name: "demo" }] } }, (root) => {
    assert.deepEqual(checkManifests(root), [".cursor-plugin/marketplace.json: plugins[].source is required"]);
  });
});

test("unknown Cursor key fails", () => {
  withRoot({ ...valid(), ".cursor-plugin/plugin.json": { name: "demo", skills: SKILLS, bogus: 1 } }, (root) => {
    assert.deepEqual(checkManifests(root), [".cursor-plugin/plugin.json: unknown key bogus"]);
  });
});

test("a ./ path that does not exist fails", () => {
  withRoot({ ...valid(), ".cursor-plugin/plugin.json": { name: "demo", skills: SKILLS, rules: "./nowhere" } }, (root) => {
    assert.deepEqual(checkManifests(root), [".cursor-plugin/plugin.json: path ./nowhere does not exist"]);
  });
});

test("an MCP launcher path that does not exist fails", () => {
  withRoot(without(valid(), "skills/a/x/run.mjs"), (root) => {
    assert.deepEqual(checkManifests(root), [`.claude-plugin/plugin.json: mcpServers.s path ${launcher} does not exist`]);
  });
});

test("phase-folder skill entries match skills/*/*/SKILL.md, and a partial phase list fails", () => {
  const phases = ["./skills/a/", "./skills/b/"];
  withRoot({ ...valid(), ...cursorPlugin({ skills: phases }) }, (root) => {
    assert.deepEqual(checkManifests(root), []);
  });
  withRoot({ ...valid(), ...cursorPlugin({ skills: ["./skills/a/"] }) }, (root) => {
    assert.deepEqual(checkManifests(root), [".cursor-plugin/plugin.json: skills differ from skills/*/*/SKILL.md"]);
  });
});

test("a .js MCP launcher that does not exist fails, and one that exists is shipped", () => {
  const js = { mcpServers: { s: { command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/bin/run.js`] } } };
  const f = { ...valid(), ".claude-plugin/plugin.json": { name: "demo", skills: SKILLS, ...js } };
  withRoot(f, (root) => {
    assert.deepEqual(checkManifests(root), [`.claude-plugin/plugin.json: mcpServers.s path \${CLAUDE_PLUGIN_ROOT}/bin/run.js does not exist`]);
  });
  withRoot({ ...f, "bin/run.js": planted() }, (root) => {
    assert.deepEqual(checkManifests(root), []);
    assert.deepEqual(scanShipped(root).map((h) => h.file), ["bin/run.js"]);
  });
});

test("a skill list unequal to skills/*/*/SKILL.md fails", () => {
  withRoot({ ...valid(), "skills/c/z/SKILL.md": "z" }, (root) => {
    assert.deepEqual(checkManifests(root), [
      ".claude-plugin/plugin.json: skills differ from skills/*/*/SKILL.md",
      ".cursor-plugin/plugin.json: skills differ from skills/*/*/SKILL.md",
    ]);
  });
});

const planted = (i = 0) => `see ${NEEDLES[i].text} here\n`;

test("shippedFiles lists manifests, skill files, rules and launcher args, and nothing else", () => {
  withRoot({ ...valid(), "docs/notes.md": "", "rules/extra.txt": "" }, (root) => {
    assert.deepEqual(shippedFiles(root), [
      ".claude-plugin/marketplace.json",
      ".claude-plugin/plugin.json",
      ".cursor-plugin/marketplace.json",
      ".cursor-plugin/plugin.json",
      "rules/a.mdc",
      "rules/extra.txt",
      "skills/a/x/SKILL.md",
      "skills/a/x/run.mjs",
      "skills/b/y/SKILL.md",
    ]);
  });
});

test("shippedFiles expands a rule glob", () => {
  const f = { ...valid(), ".cursor-plugin/plugin.json": { name: "demo", skills: SKILLS, rules: "./rules/*.mdc" }, "rules/extra.txt": "" };
  withRoot(f, (root) => {
    const files = shippedFiles(root);
    assert.ok(files.includes("rules/a.mdc"));
    assert.ok(!files.includes("rules/extra.txt"));
  });
});

test("a clean shipped tree has no findings", () => {
  withRoot(valid(), (root) => assert.deepEqual(scanShipped(root), []));
});

for (const [where, rel] of [
  ["a shipped skill file", "skills/a/x/SKILL.md"],
  ["a shipped skill script", "skills/a/x/run.mjs"],
  ["a shipped rule", "rules/a.mdc"],
]) {
  NEEDLES.forEach(({ text }, i) => {
    test(`needle ${i} planted in ${where} fails`, () => {
      withRoot({ ...valid(), [rel]: planted(i) }, (root) => {
        const hits = scanShipped(root);
        assert.equal(hits.length, 1);
        assert.equal(hits[0].file, rel);
        assert.equal(hits[0].needle, text);
      });
    });
  });
}

test("a needle in a manifest fails", () => {
  const f = valid();
  f[".claude-plugin/plugin.json"] = { name: "demo", description: NEEDLES[0].text, skills: SKILLS, mcpServers: { s: { command: "node", args: [launcher] } } };
  withRoot(f, (root) => {
    assert.deepEqual(scanShipped(root).map((h) => h.file), [".claude-plugin/plugin.json"]);
  });
});

test("a needle in the MCP launcher fails even outside skills/", () => {
  const f = valid();
  f[".claude-plugin/plugin.json"] = { name: "demo", skills: SKILLS, mcpServers: { s: { command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/bin/launch.mjs`] } } };
  f["bin/launch.mjs"] = planted();
  withRoot(f, (root) => assert.deepEqual(scanShipped(root).map((h) => h.file), ["bin/launch.mjs"]));
});

test("an ignoreCase needle matches other casing", () => {
  const ci = NEEDLES.findIndex((n) => n.ignoreCase);
  withRoot({ ...valid(), "rules/a.mdc": NEEDLES[ci].text.toUpperCase() }, (root) => assert.equal(scanShipped(root).length, 1));
});

test("a case-sensitive needle does not match other casing", () => {
  const cs = NEEDLES.findIndex((n) => !n.ignoreCase && n.text.toUpperCase() !== n.text);
  assert.ok(cs >= 0);
  withRoot({ ...valid(), "rules/a.mdc": NEEDLES[cs].text.toUpperCase() }, (root) => assert.deepEqual(scanShipped(root), []));
});

test("a file the manifests do not ship is ignored", () => {
  withRoot({ ...valid(), "README.md": planted(), "docs/x.md": planted(), "test-orchestrator/package.json": planted() }, (root) => {
    assert.deepEqual(scanShipped(root), []);
  });
});

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

test("the real repo's .claude-plugin passes checkManifests and scanShipped", () => {
  // Arrange: the claude manifests must exist and list every skill (checkManifests enforces the list matches skills/*/*/SKILL.md).
  const plugin = JSON.parse(readFileSync(join(REPO, ".claude-plugin/plugin.json"), "utf8"));
  assert.equal(plugin.name, "orchestrator");
  assert.deepEqual([...plugin.skills].sort(), skillDirs(REPO));
  assert.deepEqual(plugin.mcpServers["test-orchestrator"].args.slice(1), ["--kit", `\${CLAUDE_PLUGIN_ROOT}`]);
  // Act + Assert: no Claude problems, and nothing shipped carries a forbidden string.
  assert.deepEqual(checkManifests(REPO).filter((p) => p.startsWith(".claude-plugin/")), []);
  assert.deepEqual(scanShipped(REPO), []);
});

const cursorPlugin = (extra) => ({ ".cursor-plugin/plugin.json": { name: "demo", skills: SKILLS, ...extra } });

test("a rule glob that matches nothing fails", () => {
  withRoot({ ...without(valid(), "rules/a.mdc"), ...cursorPlugin({ rules: "./rules/*.mdc" }), "rules/a.txt": "" }, (root) => {
    assert.deepEqual(checkManifests(root), [".cursor-plugin/plugin.json: path ./rules/*.mdc matches no files"]);
  });
});

test("a rule glob that matches a file passes", () => {
  withRoot({ ...valid(), ...cursorPlugin({ rules: "./rules/*.mdc" }) }, (root) => assert.deepEqual(checkManifests(root), []));
});

test("a Cursor MCP launcher path that does not exist fails, and one that exists is shipped", () => {
  const cursorMcp = { mcpServers: { s: { command: "node", args: [`\${CURSOR_PLUGIN_ROOT}/skills/a/x/run.mjs`] } } };
  withRoot({ ...without(valid(), "skills/a/x/run.mjs"), ...cursorPlugin(cursorMcp) }, (root) => {
    assert.deepEqual(checkManifests(root), [
      `.claude-plugin/plugin.json: mcpServers.s path ${launcher} does not exist`,
      `.cursor-plugin/plugin.json: mcpServers.s path \${CURSOR_PLUGIN_ROOT}/skills/a/x/run.mjs does not exist`,
    ]);
  });
  withRoot({ ...valid(), ...cursorPlugin(cursorMcp), "skills/a/x/run.mjs": planted() }, (root) => {
    assert.deepEqual(checkManifests(root), []);
    assert.deepEqual(scanShipped(root).map((h) => h.file), ["skills/a/x/run.mjs"]);
  });
});

test("the real repo's .cursor-plugin passes checkManifests and scanShipped", () => {
  // Arrange: the cursor manifests must exist, list every skill, ship the rules glob and start the MCP launcher on the plugin root.
  const plugin = JSON.parse(readFileSync(join(REPO, ".cursor-plugin/plugin.json"), "utf8"));
  const market = JSON.parse(readFileSync(join(REPO, ".cursor-plugin/marketplace.json"), "utf8"));
  assert.equal(plugin.name, "orchestrator");
  assert.equal(plugin.version, "0.1.0");
  assert.deepEqual(plugin.skills, ["./skills/done/", "./skills/implement/", "./skills/plan/", "./skills/review/"]);
  assert.equal(plugin.rules, "./rules/*.mdc");
  assert.deepEqual(plugin.mcpServers["test-orchestrator"].args.slice(1), ["--kit", `\${CURSOR_PLUGIN_ROOT}`]);
  assert.equal(market.name, "orchestrator-kit");
  assert.deepEqual(market.plugins.map((p) => p.name), ["orchestrator"]);
  // Act + Assert: no Cursor problems, the rules are shipped and scanned, and nothing carries a forbidden string.
  assert.deepEqual(checkManifests(REPO).filter((p) => p.startsWith(".cursor-plugin/")), []);
  assert.ok(shippedFiles(REPO).some((f) => f.startsWith("rules/") && f.endsWith(".mdc")));
  assert.deepEqual(scanShipped(REPO), []);
});
