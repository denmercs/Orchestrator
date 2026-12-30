import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engineeringPrinciples, prepareRules } from "./kit-rules";
import { SKIP_NO_SYMLINKS } from "../test-support/platform.mjs";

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
  return { dir, kit, done: () => {
    rmSync(dir, { recursive: true, force: true });
    return rmSync(kit, { recursive: true, force: true });
  } };
}

// Commit `path` (a file, folder or symlink) in the throwaway repo.
function commit(dir: string, path: string) {
  execFileSync("git", ["add", "-f", path], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add"], { cwd: dir });
}

// Every file under `dir` with its content, to prove a folder was not touched.
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .sort()
      .map((entry) => [entry, lstatSync(join(dir, entry)).isFile() ? readFileSync(join(dir, entry), "utf8") : "<dir>"]),
  );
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

test("a repo with no rules key is left untouched: no pipeline.json, or one without the key", async () => {
  for (const pipeline of [undefined, { reviewRounds: 2 }]) {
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

test("a repo with no rules key and no orchestrator folders makes no git call and no change on disk", async () => {
  const { dir, kit, done } = setup({ reviewRounds: 2 });
  const bin = mkdtempSync(join(tmpdir(), "kit-rules-bin-"));
  const called = join(bin, "git-was-called");
  writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch "${called}"\nexit 1\n`);
  chmodSync(join(bin, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    assert.deepEqual(await prepareRules(dir, kit), { written: [], warnings: [] });
    assert.equal(existsSync(called), false);
    assert.deepEqual(readdirSync(dir).sort(), [".git", ".orchestrator"]);
  } finally {
    process.env.PATH = savedPath;
    rmSync(bin, { recursive: true, force: true });
    done();
  }
});

test("dropping the rules key cleans up the folders an earlier list left, and leaves committed ones", async () => {
  const { dir, kit, done } = setup({ rules: ["frontend-engineering"] });
  try {
    await prepareRules(dir, kit);
    assert.equal(existsSync(join(dir, CLAUDE, "frontend-engineering.md")), true);
    writeFileSync(join(dir, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 2 }));
    assert.deepEqual(await prepareRules(dir, kit), { written: [], warnings: [] });
    for (const folder of [CLAUDE, KIRO]) assert.equal(existsSync(join(dir, folder)), false);
    // A folder with committed files is the repo's own: no key does not delete it.
    mkdirSync(join(dir, CLAUDE), { recursive: true });
    writeFileSync(join(dir, CLAUDE, "ours.md"), "# ours\n");
    commit(dir, CLAUDE);
    assert.deepEqual(await prepareRules(dir, kit), { written: [], warnings: [] });
    assert.equal(readFileSync(join(dir, CLAUDE, "ours.md"), "utf8"), "# ours\n");
  } finally {
    done();
  }
});

test("a broken pipeline.json is one warning and the copies already there stay", async () => {
  for (const broken of ["{ not json", JSON.stringify({ rules: ["../x"] })]) {
    const { dir, kit, done } = setup({ rules: ["frontend-engineering"] });
    try {
      await prepareRules(dir, kit);
      writeFileSync(join(dir, ".orchestrator", "pipeline.json"), broken);
      const result = await prepareRules(dir, kit);
      assert.deepEqual(result.written, []);
      assert.equal(result.warnings.length, 1, broken);
      assert.match(result.warnings[0] ?? "", /^Could not read \.orchestrator\/pipeline\.json: .+; rules left as they were\.$/, broken);
      for (const folder of [CLAUDE, KIRO]) assert.equal(existsSync(join(dir, folder, "frontend-engineering.md")), true, broken);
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

test("a missing kit folder keeps the copies an earlier step wrote", async () => {
  const { dir, kit, done } = setup({ rules: ["frontend-engineering"] });
  const saved = process.env.PASEO_HOME;
  const home = mkdtempSync(join(tmpdir(), "kit-rules-home-"));
  try {
    await prepareRules(dir, kit);
    process.env.PASEO_HOME = home;
    const result = await prepareRules(dir);
    assert.equal(result.warnings.length, 1);
    for (const folder of [CLAUDE, KIRO]) assert.equal(existsSync(join(dir, folder, "frontend-engineering.md")), true);
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    rmSync(home, { recursive: true, force: true });
    done();
  }
});

// A committed symlink at each place the repo controls, pointing at a folder outside the worktree.
const LINKS = [
  { at: ".claude", blocks: CLAUDE, other: KIRO },
  { at: join(".kiro", "steering"), blocks: KIRO, other: CLAUDE },
  { at: CLAUDE, blocks: CLAUDE, other: KIRO },
];

test("a committed symlink in the path leaves the folder it points at untouched, with or without a rules key", { skip: SKIP_NO_SYMLINKS }, async () => {
  for (const link of LINKS) {
    for (const pipeline of [{ rules: ["frontend-engineering"] }, { reviewRounds: 2 }, { rules: [] }]) {
      const label = `${link.at} ${JSON.stringify(pipeline)}`;
      const { dir, kit, done } = setup(pipeline);
      const outside = mkdtempSync(join(tmpdir(), "kit-rules-outside-"));
      try {
        // The outside folder looks like a populated rules folder, so a stray rm or copy would show.
        mkdirSync(join(outside, "rules", "orchestrator"), { recursive: true });
        mkdirSync(join(outside, "steering", "orchestrator"), { recursive: true });
        for (const sub of ["rules/orchestrator", "steering/orchestrator"]) writeFileSync(join(outside, sub, "keep.md"), "# outside\n");
        writeFileSync(join(outside, "keep.md"), "# outside\n");
        mkdirSync(join(dir, link.at, ".."), { recursive: true });
        symlinkSync(outside, join(dir, link.at));
        commit(dir, link.at.split("/")[0] ?? link.at);
        const before = snapshot(outside);
        const result = await prepareRules(dir, kit);
        assert.deepEqual(snapshot(outside), before, label);
        if (pipeline.rules !== undefined) {
          const named = pipeline.rules.length > 0;
          assert.equal(result.warnings.length, 1, label);
          assert.match(result.warnings[0] ?? "", new RegExp(`${link.blocks.replaceAll(".", "\\.")} goes through a symlink; left it alone\\.`), label);
          assert.equal(existsSync(join(dir, link.other, "frontend-engineering.md")), named, label);
        } else {
          assert.deepEqual(result, { written: [], warnings: [] }, label);
        }
      } finally {
        rmSync(outside, { recursive: true, force: true });
        done();
      }
    }
  }
});

test("a path component that is a file, not a folder, is left alone with a warning", async () => {
  const { dir, kit, done } = setup({ rules: ["frontend-engineering"] });
  try {
    writeFileSync(join(dir, ".claude"), "not a folder\n");
    const result = await prepareRules(dir, kit);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? "", /\.claude\/rules\/orchestrator .*not a folder.*left it alone/);
    assert.equal(readFileSync(join(dir, ".claude"), "utf8"), "not a folder\n");
    assert.equal(existsSync(join(dir, KIRO, "frontend-engineering.md")), true);
  } finally {
    done();
  }
});

test("the kit's engineering.md names all six principles in under 40 lines, and a folder without it gives an empty string", () => {
  const text = engineeringPrinciples(join(import.meta.dirname, "..", "rules"));
  for (const name of ["smallest diff", "delete or reuse first", "speculative abstraction", "unmeasured subsystem", "unproven", "check over comment"]) {
    assert.match(text, new RegExp(`^#+ ${name}$`, "m"), name);
  }
  assert.ok(text.trimEnd().split("\n").length < 40);
  const empty = mkdtempSync(join(tmpdir(), "kit-rules-empty-"));
  try {
    assert.equal(engineeringPrinciples(empty), "");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
