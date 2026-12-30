import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { SKIP_NO_SYMLINKS } from "../test-support/platform.mjs";

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "link-kit-"));
}

function withRoot(fn) {
  const root = tempRoot();
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function write(file, text = "") {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}

function runLinkKit(home, kit, ...extra) {
  return spawnSync(process.execPath, ["scripts/link-kit.mjs", "--home", home, "--kit", kit, ...extra], { encoding: "utf8" });
}

test("links every skill folder holding SKILL.md into <home>/.claude/skills, <home>/.agents/skills and <home>/.kiro/skills", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const kit = join(root, "kit");
    const home = join(root, "home");
    mkdirSync(home);
    write(join(kit, "skills/plan/a/SKILL.md"), "a");
    write(join(kit, "skills/review/b/SKILL.md"), "b");
    mkdirSync(join(kit, "skills/plan/no-skill-md"), { recursive: true });
    write(join(kit, "skills/stray.txt"), "x");

    const result = runLinkKit(home, kit);
    assert.equal(result.status, 0, result.stderr);

    const skills = join(home, ".claude/skills");
    for (const folder of [skills, join(home, ".agents/skills"), join(home, ".kiro/skills")]) {
      assert.deepEqual(readdirSync(folder).sort(), ["a", "b"]);
      for (const [name, phase] of [["a", "plan"], ["b", "review"]]) {
        const link = join(folder, name);
        assert.ok(lstatSync(link).isSymbolicLink());
        assert.equal(readlinkSync(link), join(kit, "skills", phase, name));
      }
    }
    assert.deepEqual(readdirSync(join(home, ".claude")), ["skills"]);
    assert.deepEqual(readdirSync(join(home, ".agents")), ["skills"]);
    assert.deepEqual(readdirSync(join(home, ".kiro")), ["skills"]);
    assert.match(result.stdout, new RegExp(`linked ${join(skills, "a")} -> ${join(kit, "skills/plan/a")}`));
  });
});

test("a second run changes nothing and reports only unchanged lines", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const kit = join(root, "kit");
    const home = join(root, "home");
    mkdirSync(home);
    write(join(kit, "skills/plan/a/SKILL.md"), "a");
    write(join(kit, "skills/review/b/SKILL.md"), "b");

    assert.equal(runLinkKit(home, kit).status, 0);
    const skills = join(home, ".claude/skills");
    const before = readdirSync(skills).map((name) => [name, readlinkSync(join(skills, name))]);

    const second = runLinkKit(home, kit);
    assert.equal(second.status, 0, second.stderr);
    const after = readdirSync(skills).map((name) => [name, readlinkSync(join(skills, name))]);
    assert.deepEqual(after, before);

    const lines = second.stdout.trim().split("\n").filter((line) => !line.startsWith("no rules/index.md"));
    assert.equal(lines.length, 6); // 2 skills × .claude, .agents, .kiro
    for (const line of lines) assert.match(line, /^unchanged /);
    assert.ok(!lines.some((line) => line.startsWith("linked ")));
  });
});

test("prunes stale links, repoints skillsync links, and skips real and foreign things", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const kit = join(root, "kit");
    const home = join(root, "home");
    const skills = join(home, ".claude/skills");
    const commands = join(home, ".claude/commands");
    for (const name of ["a", "b", "c", "d"]) write(join(kit, "skills/plan", name, "SKILL.md"), name);
    mkdirSync(skills, { recursive: true });
    const oldSkillsync = join(root, "elsewhere/skillsync/skills/x/old");
    const staleKit = join(kit, "skills/plan/removed");
    const foreign = join(root, "other/foreign");
    symlinkSync(oldSkillsync, join(skills, "old"));
    symlinkSync(staleKit, join(skills, "gone"));
    symlinkSync(join(root, "elsewhere/skillsync/skills/plan/a"), join(skills, "a"));
    mkdirSync(join(skills, "b"));
    symlinkSync(foreign, join(skills, "c"));
    write(join(skills, "d"), "mine");
    write(join(skills, "notes.txt"), "mine");
    symlinkSync(foreign, join(skills, "foreign"));
    symlinkSync(join(root, "elsewhere/skillsync/commands"), commands);

    const result = runLinkKit(home, kit);
    assert.equal(result.status, 0, result.stderr);

    for (const name of ["old", "gone"]) assert.equal(lstatSync(join(skills, name), { throwIfNoEntry: false }), undefined);
    assert.equal(readlinkSync(join(skills, "a")), join(kit, "skills/plan/a"));
    assert.ok(lstatSync(join(skills, "b")).isDirectory());
    assert.equal(readlinkSync(join(skills, "c")), foreign);
    assert.equal(readFileSync(join(skills, "d"), "utf8"), "mine");
    assert.equal(readFileSync(join(skills, "notes.txt"), "utf8"), "mine");
    assert.equal(readlinkSync(join(skills, "foreign")), foreign);
    assert.equal(readlinkSync(commands), join(root, "elsewhere/skillsync/commands"));

    const out = result.stdout;
    assert.match(out, new RegExp(`removed stale ${join(skills, "old")}`));
    assert.match(out, new RegExp(`removed stale ${join(skills, "gone")}`));
    assert.match(out, new RegExp(`skipped real folder ${join(skills, "b")}`));
    assert.match(out, new RegExp(`skipped real file ${join(skills, "d")}`));
    assert.match(out, new RegExp(`skipped foreign link ${join(skills, "c")}`));
    assert.match(out, new RegExp(`skipped foreign link ${join(skills, "foreign")}`));
    assert.ok(!out.includes(commands));
  });
});

test("a duplicate skill name exits 1 naming both folders and writes nothing", () => {
  withRoot((root) => {
    const kit = join(root, "kit");
    const home = join(root, "home");
    mkdirSync(home);
    write(join(kit, "skills/plan/dup/SKILL.md"), "p");
    write(join(kit, "skills/review/dup/SKILL.md"), "r");
    write(join(kit, "skills/plan/ok/SKILL.md"), "ok");

    const result = runLinkKit(home, kit);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(join(kit, "skills/plan/dup")), result.stderr);
    assert.ok(result.stderr.includes(join(kit, "skills/review/dup")), result.stderr);
    assert.deepEqual(readdirSync(home), []);
  });
});

function rulesKit(root, indexLines = ["- @~/.claude/rules/x.mdc", "- @~/.claude/rules/y.mdc"]) {
  const kit = join(root, "kit");
  write(join(kit, "rules/index.md"), `# Rules\n\n${indexLines.join("\n")}\n`);
  write(join(kit, "rules/x.mdc"), "x");
  write(join(kit, "rules/y.mdc"), "y");
  write(join(kit, "skills/plan/a/SKILL.md"), "a");
  return kit;
}

test("links rules into .claude/rules and .kiro/steering, and prunes stale rule links", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const kit = rulesKit(root);
    const home = join(root, "home");
    const claude = join(home, ".claude/rules");
    const kiro = join(home, ".kiro/steering");
    mkdirSync(claude, { recursive: true });
    mkdirSync(kiro, { recursive: true });
    const foreign = join(root, "other/foreign");
    symlinkSync(join(root, "elsewhere/skillsync/rules/old.mdc"), join(claude, "old.mdc"));
    symlinkSync(join(root, "elsewhere/skillsync/rules/old.mdc"), join(kiro, "old.md"));
    symlinkSync(foreign, join(claude, "foreign.mdc"));
    symlinkSync(foreign, join(kiro, "foreign.md"));
    write(join(claude, "mine.mdc"), "mine");
    write(join(kiro, "mine.md"), "mine");

    const result = runLinkKit(home, kit);
    assert.equal(result.status, 0, result.stderr);

    for (const name of ["index.md", "x.mdc", "y.mdc"]) {
      assert.ok(lstatSync(join(claude, name)).isSymbolicLink());
      assert.equal(readlinkSync(join(claude, name)), join(kit, "rules", name));
    }
    for (const [name, source] of [["x.md", "x.mdc"], ["y.md", "y.mdc"]]) {
      assert.ok(lstatSync(join(kiro, name)).isSymbolicLink());
      assert.equal(readlinkSync(join(kiro, name)), join(kit, "rules", source));
    }
    assert.equal(lstatSync(join(kiro, "index.md"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(claude, "old.mdc"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(kiro, "old.md"), { throwIfNoEntry: false }), undefined);
    assert.equal(readlinkSync(join(claude, "foreign.mdc")), foreign);
    assert.equal(readlinkSync(join(kiro, "foreign.md")), foreign);
    assert.equal(readFileSync(join(claude, "mine.mdc"), "utf8"), "mine");
    assert.equal(readFileSync(join(kiro, "mine.md"), "utf8"), "mine");

    const out = result.stdout;
    assert.match(out, new RegExp(`removed stale ${join(claude, "old.mdc")}`));
    assert.match(out, new RegExp(`removed stale ${join(kiro, "old.md")}`));
    assert.match(out, new RegExp(`skipped foreign link ${join(claude, "foreign.mdc")}`));
    assert.match(out, new RegExp(`skipped foreign link ${join(kiro, "foreign.md")}`));
    assert.match(out, new RegExp(`skipped real file ${join(claude, "mine.mdc")}`));
    assert.match(out, new RegExp(`skipped real file ${join(kiro, "mine.md")}`));
  });
});

test("a kit without rules/index.md skips rules with a message and exits 0", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const kit = join(root, "kit");
    const home = join(root, "home");
    mkdirSync(home);
    write(join(kit, "skills/plan/a/SKILL.md"), "a");

    const result = runLinkKit(home, kit);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no rules\/index\.md, rules skipped/);
    assert.deepEqual(readdirSync(join(home, ".claude")), ["skills"]);
  });
});

test("a listed rule missing from rules/ exits 1 naming it and writes nothing", () => {
  withRoot((root) => {
    const kit = rulesKit(root, ["- @~/.claude/rules/x.mdc", "- @~/.claude/rules/missing.mdc"]);
    const home = join(root, "home");
    mkdirSync(home);

    const result = runLinkKit(home, kit);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("missing.mdc"), result.stderr);
    assert.deepEqual(readdirSync(home), []);
  });
});

// Every path under `dir` with its type, symlink target or file content.
function snapshot(dir, base = dir) {
  const entries = {};
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    const key = path.slice(base.length) || "/";
    if (stat.isSymbolicLink()) entries[key] = `link -> ${readlinkSync(path)}`;
    else if (stat.isDirectory()) Object.assign(entries, { [key]: "dir" }, snapshot(path, base));
    else entries[key] = `file: ${readFileSync(path, "utf8")}`;
  }
  return entries;
}

test("--dry-run changes nothing in the home folder and prints the would-be actions", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const kit = rulesKit(root);
    const home = join(root, "home");
    const skills = join(home, ".claude/skills");
    mkdirSync(skills, { recursive: true });
    symlinkSync(join(root, "elsewhere/skillsync/skills/old"), join(skills, "old"));
    write(join(home, ".claude/rules/mine.mdc"), "mine");
    const before = snapshot(home);

    const result = runLinkKit(home, kit, "--dry-run");
    assert.equal(result.status, 0, result.stderr);

    assert.deepEqual(snapshot(home), before);
    assert.equal(lstatSync(join(home, ".kiro"), { throwIfNoEntry: false }), undefined);
    assert.match(result.stdout, new RegExp(`removed stale ${join(skills, "old")}`));
    assert.match(result.stdout, new RegExp(`linked ${join(skills, "a")} -> ${join(kit, "skills/plan/a")}`));
    assert.match(result.stdout, new RegExp(`linked ${join(home, ".claude/rules/x.mdc")}`));
    assert.match(result.stdout, new RegExp(`linked ${join(home, ".kiro/steering/x.md")}`));
  });
});

test("an unknown flag exits 1 and writes nothing, so a typo never runs against the real home", () => {
  withRoot((root) => {
    const kit = join(root, "kit");
    const home = join(root, "home");
    mkdirSync(home);
    write(join(kit, "skills/plan/a/SKILL.md"), "a");

    for (const flag of ["--dryrun", `--home=${home}`]) {
      const result = runLinkKit(home, kit, flag);
      assert.equal(result.status, 1, flag);
      assert.ok(result.stderr.includes(flag.split("=")[0]), result.stderr);
    }
    assert.deepEqual(readdirSync(home), []);
  });
});

test("a target folder that is itself a symlink is skipped and nothing is written through it", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const kit = join(root, "kit");
    const home = join(root, "home");
    const elsewhere = join(root, "elsewhere/skillsync/skills");
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(elsewhere, join(home, ".claude/skills"));
    write(join(kit, "skills/plan/a/SKILL.md"), "a");

    const result = runLinkKit(home, kit);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.match(result.stdout, new RegExp(`skipped linked folder ${join(home, ".claude/skills")}`));
  });
});

const REPO = process.cwd();
const REPO_RULES = ["backend-engineering", "frontend-engineering", "frontend-testing", "opus-review-before-ship", "react-patterns", "typescript-ai-rules"];

test("the repo rules/ holds the index, engineering.md and six rules, and every @ line resolves", () => {
  const dir = join(REPO, "rules");
  assert.deepEqual(readdirSync(dir).sort(), ["index.md", "engineering.md", ...REPO_RULES.map((name) => `${name}.mdc`)].sort());

  const index = readFileSync(join(dir, "index.md"), "utf8");
  assert.ok(!/skillsync|yarn rules:link/i.test(index));
  assert.ok(index.includes("scripts/link-kit.mjs"));

  const refs = index.split("\n").filter((line) => /^-?\s*@/.test(line));
  const names = refs.map((line) => {
    const match = line.match(/^- @~\/\.claude\/rules\/([\w.-]+\.mdc)\s*$/);
    assert.ok(match, `@ line link-kit cannot parse: ${line}`);
    return match[1];
  });
  assert.deepEqual(names.sort(), REPO_RULES.map((name) => `${name}.mdc`));

  for (const name of readdirSync(dir)) {
    assert.ok(!/wordpress|wp-|wpcs/i.test(readFileSync(join(dir, name), "utf8")), `${name} mentions WordPress`);
  }
});

test("link-kit links the repo's real rules into a temp home", { skip: SKIP_NO_SYMLINKS }, () => {
  withRoot((root) => {
    const home = join(root, "home");
    mkdirSync(home);

    const result = runLinkKit(home, REPO);
    assert.equal(result.status, 0, result.stderr);

    const claude = join(home, ".claude/rules");
    const kiro = join(home, ".kiro/steering");
    assert.deepEqual(readdirSync(claude).sort(), ["index.md", ...REPO_RULES.map((name) => `${name}.mdc`)].sort());
    assert.deepEqual(readdirSync(kiro).sort(), REPO_RULES.map((name) => `${name}.md`));
    for (const name of REPO_RULES) {
      assert.equal(readlinkSync(join(claude, `${name}.mdc`)), join(REPO, "rules", `${name}.mdc`));
      assert.equal(readlinkSync(join(kiro, `${name}.md`)), join(REPO, "rules", `${name}.mdc`));
    }
    assert.equal(readlinkSync(join(claude, "index.md")), join(REPO, "rules/index.md"));
  });
});

test("the review rule names the deep profile, and Opus only appears as the secondReview reviewer", () => {
  // Arrange: read the rule text that every agent is told to follow.
  const text = readFileSync(join(REPO, "rules/opus-review-before-ship.mdc"), "utf8");
  // Assert: the rule names what picks the first reviewer and where the second is configured.
  assert.ok(text.includes("deep profile"), "rule does not name the deep profile");
  assert.ok(text.includes("profileForTier"), "rule does not name profileForTier");
  assert.ok(text.includes(".orchestrator/pipeline.json") && text.includes("secondReview.paths"), "rule does not name the pipeline.json paths");
  // Act: split into paragraphs and list items (a list item starts with "1." or "-").
  const items = text.split(/\n\s*\n/).flatMap((block) => block.split(/\n(?=\s*(?:\d+\.|-)\s)/));
  const opusItems = items.filter((item) => /\bOpus\b/.test(item));
  // Assert: Opus is named, but only beside secondReview, never as the general required reviewer.
  // Lowercase `opus` is left out of the first check on purpose: item 1 uses it as the tier word.
  assert.ok(opusItems.length > 0, "rule never names Opus as the secondReview profile");
  for (const item of opusItems) assert.ok(item.includes("secondReview"), `Opus outside secondReview: ${item.slice(0, 80)}`);
  for (const item of items.filter((i) => /opus reviewer/i.test(i))) assert.ok(item.includes("secondReview"), `opus reviewer outside secondReview: ${item.slice(0, 80)}`);
});
