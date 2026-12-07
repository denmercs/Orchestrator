import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareRules } from "./kit-rules";

const CLAUDE = join(".claude", "rules", "orchestrator");
const KIRO = join(".kiro", "steering", "orchestrator");

// A throwaway git repo, optionally with `.orchestrator/pipeline.json`, and a temp kit rules folder.
function setup(pipeline?: string | object, rules: Record<string, string> = { "frontend-engineering": "---\nglobs:\n  - \"**/*.ts\"\n---\n# Frontend\n" }) {
  const dir = mkdtempSync(join(tmpdir(), "kit-rules-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  if (pipeline !== undefined) {
    mkdirSync(join(dir, ".orchestrator"), { recursive: true });
    writeFileSync(join(dir, ".orchestrator", "pipeline.json"), typeof pipeline === "string" ? pipeline : JSON.stringify(pipeline));
  }
  const kit = mkdtempSync(join(tmpdir(), "kit-rules-src-"));
  for (const [name, text] of Object.entries(rules)) writeFileSync(join(kit, `${name}.mdc`), text);
  return { dir, kit, done: () => (rmSync(dir, { recursive: true, force: true }), rmSync(kit, { recursive: true, force: true })) };
}

// What git would stage, apart from the repo's own pipeline.json the test wrote.
const porcelain = (dir: string) => execFileSync("git", ["status", "--porcelain", "--", ".", ":!.orchestrator"], { cwd: dir, encoding: "utf8" });
const exclude = (dir: string) => readFileSync(join(dir, ".git", "info", "exclude"), "utf8");

test("a named rule is copied byte for byte as .md into both orchestrator folders and stays out of git", async () => {
  const { dir, kit, done } = setup({ rules: ["frontend-engineering"] });
  try {
    const result = await prepareRules(dir, kit);
    assert.deepEqual(result, { written: ["frontend-engineering"], warnings: [] });
    const source = readFileSync(join(kit, "frontend-engineering.mdc"));
    for (const folder of [CLAUDE, KIRO]) {
      assert.deepEqual(readFileSync(join(dir, folder, "frontend-engineering.md")), source);
    }
    assert.match(exclude(dir), /^\/\.claude\/rules\/orchestrator\/$/m);
    assert.match(exclude(dir), /^\/\.kiro\/steering\/orchestrator\/$/m);
    assert.match(exclude(dir), /# Orchestrator rules \(copied per story\)/);
    assert.equal(porcelain(dir), "");
  } finally {
    done();
  }
});

test("a repo that lists no rules is left untouched: no pipeline.json, no rules key, or a broken file", async () => {
  for (const pipeline of [undefined, { reviewRounds: 2 }, "{ not json", { rules: ["../x"] }]) {
    const { dir, kit, done } = setup(pipeline);
    try {
      assert.deepEqual(await prepareRules(dir, kit), { written: [], warnings: [] });
      assert.equal(existsSync(join(dir, ".claude")), false, JSON.stringify(pipeline));
      assert.equal(existsSync(join(dir, ".kiro")), false, JSON.stringify(pipeline));
      assert.doesNotMatch(existsSync(join(dir, ".git", "info", "exclude")) ? exclude(dir) : "", /orchestrator/);
    } finally {
      done();
    }
  }
});

test("preparing again follows the list: a changed list leaves only the new names, an emptied one removes both folders", async () => {
  const { dir, kit, done } = setup({ rules: ["frontend-engineering"] }, { "frontend-engineering": "# F\n", "react-patterns": "# R\n" });
  try {
    await prepareRules(dir, kit);
    writeFileSync(join(dir, ".orchestrator", "pipeline.json"), JSON.stringify({ rules: ["react-patterns"] }));
    assert.deepEqual(await prepareRules(dir, kit), { written: ["react-patterns"], warnings: [] });
    for (const folder of [CLAUDE, KIRO]) {
      assert.deepEqual(readdirSync(join(dir, folder)), ["react-patterns.md"]);
    }
    writeFileSync(join(dir, ".orchestrator", "pipeline.json"), JSON.stringify({ rules: [] }));
    assert.deepEqual(await prepareRules(dir, kit), { written: [], warnings: [] });
    for (const folder of [CLAUDE, KIRO]) assert.equal(existsSync(join(dir, folder)), false);
    assert.equal(porcelain(dir), "");
  } finally {
    done();
  }
});

test("an unknown rule name is a warning naming it, and the other names are still copied", async () => {
  const { dir, kit, done } = setup({ rules: ["nope", "frontend-engineering"] });
  try {
    const result = await prepareRules(dir, kit);
    assert.deepEqual(result.written, ["frontend-engineering"]);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? "", /nope/);
    assert.equal(existsSync(join(dir, CLAUDE, "frontend-engineering.md")), true);
    assert.equal(existsSync(join(dir, CLAUDE, "nope.md")), false);
  } finally {
    done();
  }
});

test("a missing kit folder is one warning and nothing is written", async () => {
  const { dir, done } = setup({ rules: ["frontend-engineering"] });
  const saved = process.env.PASEO_HOME;
  const home = mkdtempSync(join(tmpdir(), "kit-rules-home-"));
  process.env.PASEO_HOME = home;
  try {
    const result = await prepareRules(dir);
    assert.deepEqual(result.written, []);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? "", /kit/i);
    assert.equal(existsSync(join(dir, ".claude")), false);
    assert.equal(existsSync(join(dir, ".kiro")), false);
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    rmSync(home, { recursive: true, force: true });
    done();
  }
});

test("committed files in an orchestrator folder are left alone with a warning, even when the list is empty", async () => {
  for (const pipeline of [{ rules: ["frontend-engineering"] }, { rules: [] }]) {
    const { dir, kit, done } = setup(pipeline);
    try {
      mkdirSync(join(dir, CLAUDE), { recursive: true });
      writeFileSync(join(dir, CLAUDE, "ours.md"), "# ours\n");
      execFileSync("git", ["add", CLAUDE], { cwd: dir });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "ours"], { cwd: dir });
      const result = await prepareRules(dir, kit);
      assert.equal(result.warnings.length, 1, JSON.stringify(pipeline));
      assert.match(result.warnings[0] ?? "", /\.claude\/rules\/orchestrator.*committed/);
      assert.equal(readFileSync(join(dir, CLAUDE, "ours.md"), "utf8"), "# ours\n");
      assert.equal(existsSync(join(dir, CLAUDE, "frontend-engineering.md")), false);
      assert.equal(existsSync(join(dir, KIRO, "frontend-engineering.md")), pipeline.rules.length > 0);
      assert.equal(porcelain(dir), "");
    } finally {
      done();
    }
  }
});
