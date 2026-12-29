import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { frontmatter, readStoryFiles } from "./harness-layout";
import { guardrailsFile, violationAt } from "./guardrails";
import { commandViolation, guardCommands, guardHome, guardPush, hasRules, ntfyAllowed, providerViolation, storyAddedLines } from "./guardrail-calls";
import type { LoopContext } from "./initiative-loop/context";

const freshHome = () => mkdtempSync(join(tmpdir(), "guardrail-calls-home-"));
const policyFile = (home: string, text: string) => {
  mkdirSync(dirname(guardrailsFile(home)), { recursive: true });
  writeFileSync(guardrailsFile(home), text, "utf8");
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const ctxFor = (home: string) => ({ registryFile: join(home, ".orchestrator", "initiative-loops.json") }) as LoopContext;

function repoWithStory() {
  const root = mkdtempSync(join(tmpdir(), "guardrail-calls-repo-"));
  git(root, "init", "-q");
  git(root, "remote", "add", "origin", "git@github.com:example-org/app.git");
  const dir = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(dir, "stories"), { recursive: true });
  writeFileSync(join(dir, "stories", "01-story.md"), "---\nid: S1\ntitle: Demo\nstatus: implementing\nstep: implement\n---\n\n## Goal\n\nShip it.\n", "utf8");
  const story = () => readStoryFiles(dir)[0]!;
  return { root, story, meta: () => frontmatter(readFileSync(story().path, "utf8")) };
}

test("hasRules is false with no policy file, true with rules, and true for a broken file", () => {
  // Arrange
  const none = freshHome();
  const rules = freshHome();
  policyFile(rules, JSON.stringify({ repos: [{ match: ["a"], providers: ["claude"] }] }));
  const broken = freshHome();
  policyFile(broken, "{ not json");
  // Act, Assert: a broken file must still count, so it fails closed
  assert.equal(hasRules(none), false);
  assert.equal(hasRules(rules), true);
  assert.equal(hasRules(broken), true);
});

test("guardHome is the home above the registry file", () => {
  const home = freshHome();
  assert.equal(guardHome(ctxFor(home)), home);
});

test("storyAddedLines returns only the added lines since the base", async () => {
  // Arrange: a base commit, then a commit that removes one line and adds two
  const { root } = repoWithStory();
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  writeFileSync(join(root, "a.txt"), "keep\ndrop\n", "utf8");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  const base = git(root, "rev-parse", "HEAD").trim();
  writeFileSync(join(root, "a.txt"), "keep\nnew one\n", "utf8");
  writeFileSync(join(root, "b.txt"), "other\n", "utf8");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "work");
  // Act
  const lines = await storyAddedLines(root, base);
  // Assert: no removed line, no +++ header
  assert.deepEqual([...lines].sort(), ["new one", "other"]);
});

test("guardPush blocks on a secret line and allows a clean push", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], secrets: "default" }] }));
  const { root, story, meta } = repoWithStory();
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  const base = git(root, "rev-parse", "HEAD").trim();
  writeFileSync(join(root, "ok.txt"), "fine\n", "utf8");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "clean");
  // Act, Assert: clean
  assert.equal(await guardPush(home, story(), root, base), true);
  writeFileSync(join(root, "key.txt"), "-----BEGIN RSA PRIVATE KEY-----\n", "utf8");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "leak");
  assert.equal(await guardPush(home, story(), root, base), false);
  assert.equal(meta().block_cause, "guardrail");
});

test("guardCommands stops at the first denied command", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], deniedCommands: ["rm *", "curl *"] }] }));
  const { story, meta } = repoWithStory();
  // Act
  const allowed = await guardCommands(home, story(), ["npm test", "rm -rf x", "curl y"]);
  // Assert: the block names rm, and curl was never reached
  assert.equal(allowed, false);
  assert.match(meta().blocked_reason ?? "", /command rm -rf x/);
  assert.doesNotMatch(meta().blocked_reason ?? "", /curl/);
});

test("with no policy file every guard helper allows straight away", async () => {
  // Arrange: a path that is not a git repo, so any git call would fail closed
  const { story, meta } = repoWithStory();
  const ctx = freshHome();
  // Act, Assert
  assert.equal(await guardCommands(ctx, story(), ["rm -rf /"]), true);
  assert.equal(await guardPush(ctx, story(), tmpdir(), "nope"), true);
  assert.equal(meta().status, "implementing");
});

test("ntfyAllowed is false for a phonePush:false repo, by story path and by repo path", async () => {
  // Arrange
  const home = freshHome();
  const repo = join(tmpdir(), "quiet-repo");
  policyFile(home, JSON.stringify({ repos: [{ match: [repo.replace(/\\/g, "/").toLowerCase()], phonePush: false }] }));
  const storyPath = join(repo, ".harness", "initiatives", "demo", "phases", "1-meter", "stories", "01-story.md");
  // Act, Assert
  assert.equal(await ntfyAllowed(repo, home), false);
  assert.equal(await ntfyAllowed(storyPath, home), false);
  assert.equal(await ntfyAllowed(join(tmpdir(), "other-repo"), home), true);
  assert.equal(await ntfyAllowed(repo, freshHome()), true);
});

test("ntfyAllowed matches a repo named only by its origin URL, as guard does", async () => {
  // Arrange: a policy whose match is the origin, not the path
  const home = freshHome();
  const { root } = repoWithStory();
  const other = mkdtempSync(join(tmpdir(), "guardrail-calls-other-"));
  git(other, "init", "-q");
  git(other, "remote", "add", "origin", "git@github.com:someone-else/tool.git");
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], phonePush: false }] }));
  // Act, Assert: the matching origin is barred, another origin is not
  assert.equal(await ntfyAllowed(root, home), false);
  assert.equal(await ntfyAllowed(other, home), true);
});

test("violationAt finds the repo's rule from a worktree's story file and from its state file", async () => {
  // Arrange: a worktree-style repo whose story file is .harness/story.md, not under initiatives/
  const home = freshHome();
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], providers: ["claude"] }] }));
  const { root } = repoWithStory();
  // Act
  const fromStory = await violationAt(join(root, ".harness", "story.md"), { kind: "model", provider: "cursor" }, home);
  const fromState = await violationAt(join(root, ".harness", "state.md"), { kind: "model", provider: "cursor" }, home);
  const allowed = await violationAt(join(root, ".harness", "story.md"), { kind: "model", provider: "claude" }, home);
  // Assert: the rule is found by cutting at /.harness/, and the reason names the action
  assert.equal(fromStory?.rule, "providers");
  assert.match(fromStory?.reason ?? "", /^model cursor: /);
  assert.deepEqual(fromState, fromStory);
  assert.equal(allowed, null);
});

test("providerViolation and commandViolation take the home string and name the first violation", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], providers: ["claude"], deniedCommands: ["rm *"] }] }));
  const { root } = repoWithStory();
  const path = join(root, ".harness", "story.md");
  // Act, Assert
  assert.match((await providerViolation(home, path, "cursor/grok-4.7"))?.reason ?? "", /model cursor/);
  assert.equal(await providerViolation(home, path, "claude/opus"), null);
  assert.match((await commandViolation(home, path, ["npm test", "rm -rf x"]))?.reason ?? "", /command rm -rf x/);
  assert.equal(await providerViolation(freshHome(), path, "cursor"), null);
});
