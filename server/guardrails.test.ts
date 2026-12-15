import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkGuardrail } from "../shared/guardrails";
import { storyDecisions } from "./decision-log";
import { frontmatter, readStoryFiles } from "./harness-layout";
import { guard, guardrailsFile, readGuardrails } from "./guardrails";

const policyFile = (home: string, text: string) => {
  mkdirSync(dirname(guardrailsFile(home)), { recursive: true });
  writeFileSync(guardrailsFile(home), text, "utf8");
};
const freshHome = () => mkdtempSync(join(tmpdir(), "guardrails-home-"));
const claudeOnly = JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], providers: ["claude"] }] });
const codex = { kind: "model", provider: "codex" } as const;
const claude = { kind: "model", provider: "claude" } as const;
const repoOf = { origin: "https://github.com/example-org/app", path: "/x" };

// A repo whose origin is the example org, holding one implementing story.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "guardrails-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:example-org/app.git"], { cwd: root });
  const stories = join(root, ".harness", "initiatives", "demo", "phases", "1-meter", "stories");
  mkdirSync(stories, { recursive: true });
  writeFileSync(join(stories, "01-story.md"), "---\nid: S1\ntitle: Demo\nstatus: implementing\nstep: implement\n---\n\n## Goal\n\nShip it.\n", "utf8");
  const read = () => readStoryFiles(join(root, ".harness", "initiatives", "demo", "phases", "1-meter"))[0]!;
  return { read, meta: () => frontmatter(readFileSync(read().path, "utf8")) };
}

test("a missing policy file means no rules", () => {
  // Arrange, Act
  const policy = readGuardrails(freshHome());
  // Assert
  assert.equal(checkGuardrail(policy, repoOf, codex), null);
});

test("bad JSON, a wrong shape, an unknown key and a bad regex each make the policy unreadable", () => {
  // Arrange: a typo like phonepush must fail closed, not switch a rule off
  const broken = [
    "{ not json",
    JSON.stringify([]),
    JSON.stringify({ repos: "x" }),
    JSON.stringify({ repos: [{ providers: ["claude"] }] }),
    JSON.stringify({ repos: [{ match: ["a"], phonepush: false }] }),
    JSON.stringify({ repos: [{ match: ["a"], secrets: ["("] }] }),
    JSON.stringify({ repos: [], extra: 1 }),
  ];
  for (const text of broken) {
    const home = freshHome();
    policyFile(home, text);
    // Act
    const hit = checkGuardrail(readGuardrails(home), repoOf, claude);
    // Assert
    assert.equal(hit?.rule, "policy-unreadable", text);
  }
});

test("a valid file is read and applied, and an edit shows on the next read", () => {
  // Arrange
  const home = freshHome();
  policyFile(home, claudeOnly);
  // Act, Assert
  assert.equal(checkGuardrail(readGuardrails(home), repoOf, codex)?.rule, "providers");
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], providers: ["codex"] }] }));
  assert.equal(checkGuardrail(readGuardrails(home), repoOf, codex), null);
});

test("guard blocks the story on a violation with a guardrail alert and a reason naming rule and action, and returns false", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, claudeOnly);
  const { read, meta } = fixture();
  // Act
  const allowed = await guard(read(), codex, home);
  // Assert
  assert.equal(allowed, false);
  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "guardrail");
  assert.equal(meta().alert, "guardrail");
  assert.match(meta().blocked_reason ?? "", /^Guardrail providers: model codex: /);
});

test("a violating guard leaves one block decision made by policy that names the rule and the action", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, claudeOnly);
  const { read } = fixture();
  const story = read();
  // Act
  await guard(story, codex, home);
  // Assert: the decision says the policy blocked it, not the plugin
  const blocks = storyDecisions(dirname(dirname(dirname(dirname(story.path)))), story.id).filter((d) => d.kind === "block");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.by, "policy");
  assert.match(blocks[0]!.why ?? "", /Guardrail providers: model codex/);
});

test("a guardrails.json that cannot be read (a directory) fails closed", () => {
  // Arrange: EISDIR, not ENOENT
  const home = freshHome();
  mkdirSync(guardrailsFile(home), { recursive: true });
  // Act, Assert
  assert.equal(checkGuardrail(readGuardrails(home), repoOf, claude)?.rule, "policy-unreadable");
});

test("when the check itself throws, guard returns false and blocks with policy-unreadable", async () => {
  // Arrange: a push with no addedLines makes the secret scan throw
  const home = freshHome();
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], secrets: "default" }] }));
  const { read, meta } = fixture();
  const bad = { kind: "push" } as unknown as Parameters<typeof guard>[1];
  // Act
  const allowed = await guard(read(), bad, home);
  // Assert
  assert.equal(allowed, false);
  assert.match(meta().blocked_reason ?? "", /^Guardrail policy-unreadable: push: /);
});

test("guard returns true and leaves the story alone when the action is allowed", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, claudeOnly);
  const { read, meta } = fixture();
  // Act
  const allowed = await guard(read(), claude, home);
  // Assert
  assert.equal(allowed, true);
  assert.equal(meta().status, "implementing");
  assert.equal(meta().block_cause, undefined);
});

test("an edit to the policy between two guard calls changes the second answer", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, claudeOnly);
  const { read } = fixture();
  // Act
  const first = await guard(read(), claude, home);
  policyFile(home, JSON.stringify({ repos: [{ match: ["github.com/example-org/*"], providers: ["codex"] }] }));
  const second = await guard(read(), claude, home);
  // Assert
  assert.deepEqual([first, second], [true, false]);
});

test("guard blocks with policy-unreadable on a broken file, and never throws on a story it cannot write", async () => {
  // Arrange
  const home = freshHome();
  policyFile(home, "{ nope");
  const { read, meta } = fixture();
  // Act
  const allowed = await guard(read(), claude, home);
  // Assert
  assert.equal(allowed, false);
  assert.match(meta().blocked_reason ?? "", /policy-unreadable/);
  const missing = { ...read(), path: join(tmpdir(), "nowhere", "a", "b", "c", "d", "e", "f", "g.md") };
  assert.equal(await guard(missing, claude, home), false);
});
