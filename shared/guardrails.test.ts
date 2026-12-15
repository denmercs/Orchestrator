import assert from "node:assert/strict";
import { test } from "node:test";
import { checkGuardrail, type GuardrailPolicy, type RepoId } from "./guardrails";

const repo: RepoId = { origin: "https://github.com/example-org/app.git", path: "C:\\work\\app" };
const model = (provider: string) => ({ kind: "model", provider }) as const;
const push = (...addedLines: string[]) => ({ kind: "push", addedLines }) as const;
const policyOf = (rule: Record<string, unknown>, match = ["github.com/example-org/*"]): GuardrailPolicy => ({ repos: [{ match, ...rule }] });

// Built at run time so no literal credential sits in the repo for a scanner to flag.
const awsKey = "AKIA" + "ABCDEFGHIJKLMNOP";
const ghToken = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const keyHeader = "-----BEGIN RSA PRIVATE " + "KEY-----";

test("a model action on a provider outside providers breaks the providers rule; an allowed provider passes", () => {
  // Arrange
  const policy = policyOf({ providers: ["claude"] });
  // Act, Assert
  assert.equal(checkGuardrail(policy, repo, model("codex"))?.rule, "providers");
  assert.match(checkGuardrail(policy, repo, model("codex"))?.reason ?? "", /codex/);
  assert.equal(checkGuardrail(policy, repo, model("Claude")), null);
});

test("an entry without providers allows any provider", () => {
  assert.equal(checkGuardrail(policyOf({ phonePush: false }), repo, model("codex")), null);
});

test("a repo no entry matches has no rules, for all four action kinds", () => {
  // Arrange: a strict entry for another org
  const policy = policyOf({ providers: ["claude"], secrets: "default", deniedCommands: ["*"], phonePush: false }, ["github.com/other-org/*"]);
  // Act, Assert
  assert.equal(checkGuardrail(policy, repo, model("codex")), null);
  assert.equal(checkGuardrail(policy, repo, push(keyHeader)), null);
  assert.equal(checkGuardrail(policy, repo, { kind: "command", command: "rm -rf x" }), null);
  assert.equal(checkGuardrail(policy, repo, { kind: "outbound", target: "ntfy" }), null);
});

test("the first matching entry wins, even when a later one is stricter", () => {
  // Arrange
  const policy: GuardrailPolicy = { repos: [{ match: ["github.com/example-org/*"], providers: ["codex"] }, { match: ["**"], providers: ["claude"] }] };
  // Act, Assert
  assert.equal(checkGuardrail(policy, repo, model("codex")), null);
  assert.equal(checkGuardrail(policy, repo, model("claude"))?.rule, "providers");
});

test("https, ssh and path forms of a repo all match", () => {
  const policy = policyOf({ providers: ["claude"] });
  const ssh: RepoId = { origin: "git@github.com:Example-Org/app.git", path: "/x" };
  assert.equal(checkGuardrail(policy, ssh, model("codex"))?.rule, "providers");
  const byPath = policyOf({ providers: ["claude"] }, ["c:/work/**"]);
  assert.equal(checkGuardrail(byPath, { origin: "", path: "C:\\work\\app" }, model("codex"))?.rule, "providers");
  assert.equal(checkGuardrail(byPath, { origin: "", path: "D:\\other\\app" }, model("codex")), null);
});

test("ssh://, port, credential and trailing-slash origin forms all match the same glob", () => {
  // Arrange
  const policy = policyOf({ providers: ["claude"] });
  const forms = ["ssh://git@github.com/example-org/app.git", "https://github.com:443/example-org/app", "https://user:tok@github.com/example-org/app", "https://github.com/example-org/app/"];
  for (const origin of forms) {
    // Act, Assert
    assert.equal(checkGuardrail(policy, { origin, path: "/x" }, model("codex"))?.rule, "providers", origin);
  }
});

test("a command matching a deniedCommands glob breaks the rule, with or without a slash in it", () => {
  // Arrange
  const policy = policyOf({ deniedCommands: ["*--deep*", "curl *"] });
  // Act, Assert
  assert.equal(checkGuardrail(policy, repo, { kind: "command", command: "npm run scan --deep" })?.rule, "deniedCommands");
  assert.equal(checkGuardrail(policy, repo, { kind: "command", command: "curl https://x.test/a/b" })?.rule, "deniedCommands");
  assert.equal(checkGuardrail(policy, repo, { kind: "command", command: "npm test" }), null);
});

test("phone push is blocked only when phonePush is false", () => {
  const ntfy = { kind: "outbound", target: "ntfy" } as const;
  assert.equal(checkGuardrail(policyOf({ phonePush: false }), repo, ntfy)?.rule, "phonePush");
  assert.equal(checkGuardrail(policyOf({ phonePush: true }), repo, ntfy), null);
  assert.equal(checkGuardrail(policyOf({}), repo, ntfy), null);
  assert.equal(checkGuardrail(policyOf({ phonePush: false }), repo, { kind: "outbound", target: "host" }), null);
});

test("secrets default catches a private key header, a cloud key and a token, naming the line but never its text", () => {
  // Arrange
  const policy = policyOf({ secrets: "default" });
  // Act
  const hits = [keyHeader, `key = ${awsKey}`, `token: ${ghToken}`].map((line) => checkGuardrail(policy, repo, push("const a = 1", line)));
  // Assert
  for (const hit of hits) {
    assert.equal(hit?.rule, "secrets");
    assert.match(hit?.reason ?? "", /line 2/);
  }
  assert.ok(hits.every((hit) => !hit?.reason.includes(awsKey) && !hit?.reason.includes(ghToken)));
  assert.equal(checkGuardrail(policy, repo, push("const a = 1", "// no secrets here")), null);
});

test("secrets false and an absent secrets field scan nothing", () => {
  assert.equal(checkGuardrail(policyOf({ secrets: false }), repo, push(awsKey)), null);
  assert.equal(checkGuardrail(policyOf({}), repo, push(awsKey)), null);
});

test("secrets extras add a pattern and keep the defaults", () => {
  // Arrange
  const policy = policyOf({ secrets: ["corp-[0-9]{4}"] });
  // Act, Assert
  assert.equal(checkGuardrail(policy, repo, push("id corp-1234"))?.rule, "secrets");
  assert.equal(checkGuardrail(policy, repo, push(awsKey))?.rule, "secrets");
  assert.equal(checkGuardrail(policy, repo, push("id corp-12")), null);
});

test("an unreadable policy fails every action, for a matched and an unmatched repo", () => {
  // Arrange
  const policy: GuardrailPolicy = { repos: [{ match: ["github.com/other-org/*"] }], error: "bad JSON" };
  const actions = [model("claude"), push("x"), { kind: "command", command: "npm test" }, { kind: "outbound", target: "host" }] as const;
  // Act, Assert
  for (const action of actions) {
    for (const where of [repo, { origin: "https://github.com/other-org/x", path: "/y" }]) {
      const hit = checkGuardrail(policy, where, action);
      assert.equal(hit?.rule, "policy-unreadable");
      assert.match(hit?.reason ?? "", /bad JSON/);
    }
  }
});
