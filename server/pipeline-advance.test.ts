import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { nodeStub } from "../test-support/platform.mjs";
import { DEFAULT_PHASES, PIPELINE_LABEL, type PipelineConfig } from "../shared/pipeline";

// gh answers every call with whatever ghPr() last set, so `pr view` reads it and `run view` gets no log.
const home = mkdtempSync(join(tmpdir(), "pipeline-home-"));
const ghReply = join(home, "gh-reply.json");
process.env.GH_BIN = nodeStub(
  home,
  "gh.mjs",
  `import fs from "node:fs";
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`,
);
const failedCheck = {
  __typename: "CheckRun",
  name: "test",
  workflowName: "CI",
  status: "COMPLETED",
  conclusion: "FAILURE",
  detailsUrl: "https://gh/actions/runs/9/job/1",
  completedAt: "2026-10-08T12:00:00Z",
};
const ghPr = (state: string, headRefOid = "abc", statusCheckRollup: unknown[] = [], mergeable = "MERGEABLE") =>
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state, headRefOid, statusCheckRollup, mergeable }), "utf8");
const { advancePipeline, startStory, watchPipelinePrs } = await import("./pipeline-advance");
const { setTuning } = await import("./tuning");

type PaseoApi = PluginHandlerContext["paseo"];
type Agent = { id: string; cwd: string; workspaceId: string; labels: Record<string, string> };

const config: PipelineConfig = {
  enabled: true,
  phases: DEFAULT_PHASES,
  reviewRounds: 3,
  maxFixes: 3,
  closeOnMerge: true,
  sources: [],
};
const readConfig = async () => config;
const readAgentConfig = async () => FALLBACK_AGENT_CONFIG;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// A worktree whose Review passed and whose PR #45 is open, on a branch that pushes to a bare origin.
function fixture(ci: Record<string, unknown> = { pr: 45, url: "https://pr/45", fixedSha: null, attempts: 0 }) {
  const root = mkdtempSync(join(tmpdir(), "pipeline-repo-"));
  const cwd = join(root, "wt");
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  mkdirSync(join(cwd, ".harness"), { recursive: true });
  git(cwd, "init", "-q", "-b", "feature/abc-1");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  writeFileSync(join(cwd, ".gitignore"), ".harness/\n", "utf8");
  git(cwd, "add", ".gitignore");
  git(cwd, "commit", "-q", "-m", "start");
  git(cwd, "remote", "add", "origin", origin);
  git(cwd, "push", "-q", "-u", "origin", "feature/abc-1");
  writeFileSync(join(cwd, ".harness", "state.md"), "# ABC-1 — Demo\n\n## Status\npr-done\nhttps://pr/45\n", "utf8");
  writeFileSync(join(cwd, ".harness", "ci.json"), JSON.stringify(ci), "utf8");
  const labels = {
    jira: "ABC-1",
    kind: "session",
    pipeline: PIPELINE_LABEL,
    "jira-title": "Demo",
    "jira-url": "",
    phase: "review",
    round: "1",
  };
  return { cwd, origin, labels };
}

function fakePaseo(
  live: Agent[],
  options: { cwd?: string; profiles?: { id: string; name: string; provider: string; model?: string | null; modeId?: string | null }[] } = {},
) {
  const created: { title: string; config?: unknown; labels: Record<string, string>; prompt?: string }[] = [];
  const defaultCwd = options.cwd ?? live[0]?.cwd ?? "";
  const api = {
    config: {
      get: async () => ({ daemon: { agentProfiles: options.profiles ?? [] } }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const found = live.find((agent) => agent.id === id);
          return found ? { agent: found } : null;
        },
      }),
      list: async () => ({ entries: live.map((agent) => ({ agent })) }),
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        directory: defaultCwd || null,
        refresh: async () => (defaultCwd ? { workspaceDirectory: defaultCwd } : null),
        agents: {
          create: async (spec: { title: string; config?: unknown; labels: Record<string, string>; prompt?: string }) => {
            const id = `n${created.length + 1}`;
            created.push(spec);
            live.push({ id, cwd: defaultCwd, workspaceId, labels: spec.labels });
            return { id };
          },
        },
      }),
    },
  };
  return { api: api as unknown as PaseoApi, created };
}

const readCi = (cwd: string) => JSON.parse(readFileSync(join(cwd, ".harness", "ci.json"), "utf8"));
const status = (cwd: string) =>
  readFileSync(join(cwd, ".harness", "state.md"), "utf8").split("## Status\n")[1].split("\n## ")[0].trim();

test("a failing PR head gets one Fix CI agent with the failing checks; the same head on the next tick gets none", async () => {
  const { cwd, labels } = fixture();
  const { api, created } = fakePaseo([{ id: "a1", cwd, workspaceId: "ws1", labels }]);
  ghPr("OPEN", "abc", [failedCheck]);

  await watchPipelinePrs(api, readConfig, readAgentConfig);
  await watchPipelinePrs(api, readConfig, readAgentConfig);

  assert.equal(created.length, 1);
  assert.deepEqual([created[0].labels.phase, created[0].labels.round, created[0].labels.jira], ["fix", "1", "ABC-1"]);
  assert.match(created[0].title, /Fix CI/);
  assert.match(created[0].prompt ?? "", /fix the failing CI checks \(attempt 1\)/);
  assert.match(created[0].prompt ?? "", /CI \/ test/);
  assert.deepEqual([readCi(cwd).fixedSha, readCi(cwd).attempts], ["abc", 1]);
});

test("a Fix CI agent's fix-done commits and pushes its change and puts the PR back under watch", async () => {
  const { cwd, origin, labels } = fixture({ pr: 45, url: "https://pr/45", fixedSha: "abc", attempts: 1 });
  const fixLabels = { ...labels, phase: "fix", round: "1" };
  const { api } = fakePaseo([{ id: "f1", cwd, workspaceId: "ws1", labels: fixLabels }]);
  writeFileSync(join(cwd, "meter.ts"), "export const meter = 2;\n", "utf8");
  writeFileSync(join(cwd, ".harness", "state.md"), "# ABC-1 — Demo\n\n## Status\nfix-done\nFix the meter rounding\n", "utf8");

  await advancePipeline(
    api,
    { agent: { id: "f1", cwd, workspaceId: "ws1" }, outcome: { kind: "completed" } } as never,
    readConfig,
    readAgentConfig,
  );

  assert.equal(git(origin, "log", "-1", "--format=%s", "feature/abc-1"), "Fix the meter rounding");
  assert.equal(status(cwd), "pr-done\nhttps://pr/45");
});

test("a fix-done with conflict markers in the worktree is marked fix-failed and pushes nothing", async () => {
  const { cwd, origin, labels } = fixture({ pr: 45, url: "https://pr/45", fixedSha: "abc", attempts: 1 });
  const { api } = fakePaseo([{ id: "f1", cwd, workspaceId: "ws1", labels: { ...labels, phase: "fix", round: "1" } }]);
  const before = git(origin, "rev-parse", "feature/abc-1");
  writeFileSync(join(cwd, "meter.ts"), `${"<".repeat(7)} HEAD\nexport const meter = 2;\n`, "utf8");
  writeFileSync(join(cwd, ".harness", "state.md"), "# ABC-1 — Demo\n\n## Status\nfix-done\nFix the meter rounding\n", "utf8");
  const warn = mock.method(console, "warn", () => {});

  try {
    await advancePipeline(api, { agent: { id: "f1", cwd, workspaceId: "ws1" }, outcome: { kind: "completed" } } as never, readConfig, readAgentConfig);
  } finally {
    warn.mock.restore();
  }

  assert.match(status(cwd), /^fix-failed\nUnresolved merge: conflict markers in meter\.ts/);
  assert.equal(git(origin, "rev-parse", "feature/abc-1"), before);
});

test("a new failing head after maxFixes attempts stops the watch with ci-failed and starts no agent", async () => {
  const { cwd, labels } = fixture({ pr: 45, url: "https://pr/45", fixedSha: "def", attempts: 3 });
  const { api, created } = fakePaseo([{ id: "a1", cwd, workspaceId: "ws1", labels }]);
  ghPr("OPEN", "ghi", [failedCheck]);

  await watchPipelinePrs(api, readConfig, readAgentConfig);

  assert.deepEqual(created, []);
  assert.equal(readCi(cwd).done, "gave-up");
  assert.equal(status(cwd), "ci-failed\nCI still failing after 3 fix attempts: CI / test");
});

test("a repo pipeline maxFixes of 0 starts no Fix CI agent and keeps watching for the merge", async () => {
  const { cwd, labels } = fixture();
  mkdirSync(join(cwd, ".orchestrator"), { recursive: true });
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: 0 }));
  const { api, created } = fakePaseo([{ id: "a1", cwd, workspaceId: "ws1", labels }]);
  ghPr("OPEN", "abc", [failedCheck]);

  await watchPipelinePrs(api, readConfig, readAgentConfig);
  await watchPipelinePrs(api, readConfig, readAgentConfig);

  assert.deepEqual(created, []);
  assert.deepEqual([readCi(cwd).fixedSha, readCi(cwd).attempts, readCi(cwd).done], ["abc", 0, undefined]);
  ghPr("MERGED");
  await watchPipelinePrs(api, readConfig, readAgentConfig);
  assert.equal(readCi(cwd).done, "merged");
});

test("a conflicting open PR is marked pr-conflict and keeps the watch, starting no Fix CI agent even with a failing check", async () => {
  const { cwd, labels } = fixture();
  const { api, created } = fakePaseo([{ id: "a1", cwd, workspaceId: "ws1", labels }]);
  ghPr("OPEN", "abc", [failedCheck], "CONFLICTING");

  await watchPipelinePrs(api, readConfig, readAgentConfig);
  await watchPipelinePrs(api, readConfig, readAgentConfig);

  assert.deepEqual(created, []);
  assert.equal(readCi(cwd).done, undefined);
  assert.equal(status(cwd), "pr-conflict\nPR #45 conflicts with its base: GitHub can't merge it until the branch is updated.");
});

test("a conflicting PR leaves a running Fix CI marker alone, and so does the conflict clearing", async () => {
  const { cwd, labels } = fixture();
  const { api, created } = fakePaseo([{ id: "a1", cwd, workspaceId: "ws1", labels }]);
  writeFileSync(join(cwd, ".harness", "state.md"), "# ABC-1 — Demo\n\n## Status\nfix-ci-running\n", "utf8");
  ghPr("OPEN", "abc", [failedCheck], "CONFLICTING");

  await watchPipelinePrs(api, readConfig, readAgentConfig);
  assert.equal(status(cwd), "fix-ci-running");

  ghPr("OPEN", "abc", []);
  await watchPipelinePrs(api, readConfig, readAgentConfig);
  assert.equal(status(cwd), "fix-ci-running");
  assert.deepEqual(created, []);
});

test("once the conflict clears the marker goes back to pr-done and the watch carries on", async () => {
  const { cwd, labels } = fixture();
  const { api, created } = fakePaseo([{ id: "a1", cwd, workspaceId: "ws1", labels }]);
  ghPr("OPEN", "abc", [failedCheck], "CONFLICTING");
  await watchPipelinePrs(api, readConfig, readAgentConfig);
  assert.match(status(cwd), /^pr-conflict\n/);

  ghPr("OPEN", "abc", []);
  await watchPipelinePrs(api, readConfig, readAgentConfig);

  assert.equal(status(cwd), "pr-done\nhttps://pr/45");
  assert.equal(readCi(cwd).done, undefined);
  ghPr("MERGED");
  await watchPipelinePrs(api, readConfig, readAgentConfig);
  assert.equal(readCi(cwd).done, "merged");
  assert.deepEqual(created, []);
});

test("a merged PR ends the watch; green and pending CI leave it running without an agent", async () => {
  const { cwd, labels } = fixture();
  const { api, created } = fakePaseo([{ id: "a1", cwd, workspaceId: "ws1", labels }]);

  ghPr("OPEN", "abc", []);
  await watchPipelinePrs(api, readConfig, readAgentConfig);
  assert.equal(readCi(cwd).done, undefined);

  ghPr("MERGED");
  await watchPipelinePrs(api, readConfig, readAgentConfig);
  assert.equal(readCi(cwd).done, "merged");
  assert.deepEqual(created, []);
});

const reviewed = (cwd: string, body: string) =>
  writeFileSync(join(cwd, ".harness", "state.md"), `# ABC-1 — Demo\n\n## Status\nreview-done\n\n## Review findings\n${body}\n`, "utf8");

test("pipeline review-done with an open non-blocking finding starts Implement round 2; at the limit a blocking one writes review-blocked", async () => {
  const { cwd, labels } = fixture();
  const { api, created } = fakePaseo([{ id: "r1", cwd, workspaceId: "ws1", labels }]);
  reviewed(cwd, "- [ ] non-blocking: b.ts:2 — unclear name — rename");

  await advancePipeline(api, { agent: { id: "r1", cwd, workspaceId: "ws1" }, outcome: { kind: "completed" } } as never, readConfig, readAgentConfig);

  assert.deepEqual(created.map((agent) => [agent.labels.phase, agent.labels.round]), [["implement", "2"]]);
  assert.match(created[0].prompt ?? "", /fix the review findings/);

  // Only the newest pipeline agent in a worktree moves the story on: here, the n1 the round above started.
  const last = { ...labels, round: String(config.reviewRounds) };
  const { api: later } = fakePaseo([{ id: "n1", cwd, workspaceId: "ws1", labels: last }]);
  reviewed(cwd, "- [ ] blocking: a.ts:1 — off by one — use <=");
  await advancePipeline(later, { agent: { id: "n1", cwd, workspaceId: "ws1" }, outcome: { kind: "completed" } } as never, readConfig, readAgentConfig);

  assert.equal(status(cwd), `review-blocked\nReview still has 1 blocking finding after ${config.reviewRounds} rounds; see ## Review findings in the worktree.`);
});

test("reviewRounds: 1 in the loop repo's tuning file blocks a pipeline review after round 1", async () => {
  // Arrange: a loop repo root (package.json marks it) whose tuning file lowers the limit below the host's 3.
  const { cwd, labels } = fixture();
  const repo = mkdtempSync(join(tmpdir(), "pipeline-tuned-repo-"));
  writeFileSync(join(repo, "package.json"), "{}", "utf8");
  setTuning(repo, "reviewRounds", 1, "test", "2026-12-29T00:00:00Z");
  const tuned = { ...labels, "loop-repo": repo };
  const { api, created } = fakePaseo([{ id: "r1", cwd, workspaceId: "ws1", labels: tuned }]);
  reviewed(cwd, "- [ ] blocking: a.ts:1 — off by one — use <=");

  // Act
  await advancePipeline(api, { agent: { id: "r1", cwd, workspaceId: "ws1" }, outcome: { kind: "completed" } } as never, readConfig, readAgentConfig);

  // Assert: blocked at round 1, and no fix round started.
  assert.equal(status(cwd), "review-blocked\nReview still has 1 blocking finding after 1 rounds; see ## Review findings in the worktree.");
  assert.deepEqual(created, []);
});

test("a Story pipeline phase start copies the repo's kit rules into the worktree", async () => {
  const { cwd, labels } = fixture();
  // startPhase remembers what it started per workspace, so a workspace id no other test uses keeps this one alone.
  const workspaceId = `ws-${randomUUID()}`;
  const kit = mkdtempSync(join(tmpdir(), "pipeline-kit-"));
  mkdirSync(join(kit, "skills"), { recursive: true });
  mkdirSync(join(kit, "rules"), { recursive: true });
  writeFileSync(join(kit, "rules", "react-patterns.mdc"), "---\nglobs: []\n---\n# React\n", "utf8");
  const pluginHome = mkdtempSync(join(tmpdir(), "pipeline-plugin-home-"));
  writeFileSync(join(pluginHome, "config.json"), JSON.stringify({ plugins: { orchestrator: { path: kit } } }), "utf8");
  mkdirSync(join(cwd, ".orchestrator"), { recursive: true });
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ rules: ["react-patterns"] }), "utf8");
  const { api, created } = fakePaseo([{ id: "r1", cwd, workspaceId, labels }]);
  reviewed(cwd, "- [ ] non-blocking: b.ts:2 — unclear name — rename");
  const saved = process.env.PASEO_HOME;
  process.env.PASEO_HOME = pluginHome;
  try {
    await advancePipeline(api, { agent: { id: "r1", cwd, workspaceId }, outcome: { kind: "completed" } } as never, readConfig, readAgentConfig);
    assert.equal(created.length, 1);
    assert.equal(existsSync(join(cwd, ".claude", "rules", "orchestrator", "react-patterns.md")), true);
    assert.equal(existsSync(join(cwd, ".kiro", "steering", "orchestrator", "react-patterns.md")), true);
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    for (const folder of [kit, pluginHome, dirname(cwd)]) rmSync(folder, { recursive: true, force: true });
  }
});

test("pipeline review at the limit with an extra-rounds label of 1 starts Implement one round later and carries the label", async () => {
  // Arrange: a round-limit review with a blocking finding, on a pipeline that was granted one more round.
  const { cwd, labels } = fixture();
  const granted = { ...labels, round: String(config.reviewRounds), "extra-rounds": "1" };
  const { api, created } = fakePaseo([{ id: "r1", cwd, workspaceId: "ws1", labels: granted }]);
  reviewed(cwd, "- [ ] blocking: a.ts:1 — off by one — use <=");

  // Act
  await advancePipeline(api, { agent: { id: "r1", cwd, workspaceId: "ws1" }, outcome: { kind: "completed" } } as never, readConfig, readAgentConfig);

  // Assert: Implement starts at the next round (not review-blocked), and the grant is kept for the phases after it.
  assert.deepEqual(created.map((agent) => [agent.labels.phase, agent.labels.round, agent.labels["extra-rounds"]]), [
    ["implement", String(config.reviewRounds + 1), "1"],
  ]);
  assert.doesNotMatch(status(cwd), /review-blocked/);
});

test("a Story pipeline Implement round for a plan with a Feature card tells the agent to update its feature map row", async () => {
  // Arrange: review-done with an open finding and a Plan holding one Feature card
  const { cwd, labels } = fixture();
  // startPhase remembers what it started per workspace, so use a workspace id no other test uses.
  const workspaceId = `ws-${randomUUID()}`;
  const { api, created } = fakePaseo([{ id: "r1", cwd, workspaceId, labels }]);
  writeFileSync(
    join(cwd, ".harness", "state.md"),
    "# ABC-1 — Demo\n\n## Status\nreview-done\n\n## Plan\nDo it.\n\n**Feature:** `login`\n\n## Review findings\n- [ ] non-blocking: b.ts:2 — unclear name — rename\n",
    "utf8",
  );
  // Act
  await advancePipeline(api, { agent: { id: "r1", cwd, workspaceId }, outcome: { kind: "completed" } } as never, readConfig, readAgentConfig);
  // Assert
  assert.match(created[0].prompt ?? "", /Feature map: add or update rows in `docs\/feature-map\.md` for `login`/);
});

const pipelineProfiles = [
  { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon", modeId: "auto" },
  { id: "p_c_opus", name: "Opus", provider: "cursor", model: "claude-opus-5-5" },
  { id: "p_grok", name: "Grok", provider: "cursor", model: "grok-4.7" },
  { id: "p_comp", name: "Composer", provider: "cursor", model: "composer-2.5" },
];

test("startStory respects explicit Antigravity phase profile from host settings or repo pipeline, and falls back when unset", async () => {
  // 1. Explicit host profile on product repo wins over Cursor Opus product default.
  const prod = fixture();
  writeFileSync(join(prod.cwd, "package.json"), JSON.stringify({ name: "demo-product" }), "utf8");
  const prodPaseo = fakePaseo([], { cwd: prod.cwd, profiles: pipelineProfiles });
  const hostWithAgy: PipelineConfig = {
    ...config,
    phases: DEFAULT_PHASES.map((phase) => (phase.id === "plan" ? { ...phase, profile: "p_agy" } : phase)),
  };
  await startStory(
    prodPaseo.api,
    hostWithAgy,
    { workspaceId: `ws-prod-${randomUUID()}`, key: "ABC-10", title: "Explicit host", url: null },
    FALLBACK_AGENT_CONFIG,
  );
  assert.deepEqual(prodPaseo.created[0].config, { provider: "antigravity/gemini-4-neon", modeId: "auto" });

  // 2. Explicit .orchestrator/pipeline.json profile on Orchestrator repo wins over orchestratorStepConfig.
  const orch = fixture();
  writeFileSync(join(orch.cwd, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }), "utf8");
  mkdirSync(join(orch.cwd, ".orchestrator"), { recursive: true });
  writeFileSync(
    join(orch.cwd, ".orchestrator", "pipeline.json"),
    JSON.stringify({ phases: { plan: { profile: "Antigravity Neon" } } }),
    "utf8",
  );
  const orchPaseo = fakePaseo([], { cwd: orch.cwd, profiles: pipelineProfiles });
  await startStory(
    orchPaseo.api,
    config,
    { workspaceId: `ws-orch-${randomUUID()}`, key: "ABC-11", title: "Explicit repo", url: null },
    FALLBACK_AGENT_CONFIG,
  );
  assert.deepEqual(orchPaseo.created[0].config, { provider: "antigravity/gemini-4-neon", modeId: "auto" });

  // 3. Unset phase profile on product repo falls back to Cursor Opus default.
  const prodDefault = fixture();
  writeFileSync(join(prodDefault.cwd, "package.json"), JSON.stringify({ name: "demo-product" }), "utf8");
  const prodDefaultPaseo = fakePaseo([], { cwd: prodDefault.cwd, profiles: pipelineProfiles });
  await startStory(
    prodDefaultPaseo.api,
    config,
    { workspaceId: `ws-prod-def-${randomUUID()}`, key: "ABC-12", title: "Default fallback", url: null },
    FALLBACK_AGENT_CONFIG,
  );
  assert.deepEqual(prodDefaultPaseo.created[0].config, { provider: "cursor/claude-opus-5-5" });
});

test("advancePipeline respects explicit Antigravity profile for Review and falls back to Grok when unset", async () => {
  // Explicit review profile wins over product Grok default.
  const explicit = fixture();
  writeFileSync(join(explicit.cwd, "package.json"), JSON.stringify({ name: "demo-product" }), "utf8");
  writeFileSync(join(explicit.cwd, "a.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(explicit.cwd, ".harness", "state.md"), "# ABC-20 — Demo\n\n## Status\nimplement-done\nAdd a\n", "utf8");
  const ws1 = `ws-rev-${randomUUID()}`;
  const implLabels = { ...explicit.labels, jira: "ABC-20", phase: "implement", round: "1" };
  const explicitPaseo = fakePaseo([{ id: "i1", cwd: explicit.cwd, workspaceId: ws1, labels: implLabels }], {
    profiles: pipelineProfiles,
  });
  const revAgyConfig: PipelineConfig = {
    ...config,
    phases: DEFAULT_PHASES.map((phase) => (phase.id === "review" ? { ...phase, profile: "p_agy" } : phase)),
  };
  await advancePipeline(
    explicitPaseo.api,
    { agent: { id: "i1", cwd: explicit.cwd, workspaceId: ws1 }, outcome: { kind: "completed" } } as never,
    async () => revAgyConfig,
    readAgentConfig,
  );
  assert.equal(explicitPaseo.created.length, 1);
  assert.equal(explicitPaseo.created[0].labels.phase, "review");
  assert.deepEqual(explicitPaseo.created[0].config, { provider: "antigravity/gemini-4-neon", modeId: "auto" });

  // Unset review profile falls back to product Cursor Grok default.
  const fallback = fixture();
  writeFileSync(join(fallback.cwd, "package.json"), JSON.stringify({ name: "demo-product" }), "utf8");
  writeFileSync(join(fallback.cwd, "b.ts"), "export const b = 1;\n", "utf8");
  writeFileSync(join(fallback.cwd, ".harness", "state.md"), "# ABC-21 — Demo\n\n## Status\nimplement-done\nAdd b\n", "utf8");
  const ws2 = `ws-rev-${randomUUID()}`;
  const implLabels2 = { ...fallback.labels, jira: "ABC-21", phase: "implement", round: "1" };
  const fallbackPaseo = fakePaseo([{ id: "i2", cwd: fallback.cwd, workspaceId: ws2, labels: implLabels2 }], {
    profiles: pipelineProfiles,
  });
  await advancePipeline(
    fallbackPaseo.api,
    { agent: { id: "i2", cwd: fallback.cwd, workspaceId: ws2 }, outcome: { kind: "completed" } } as never,
    readConfig,
    readAgentConfig,
  );
  assert.equal(fallbackPaseo.created.length, 1);
  assert.equal(fallbackPaseo.created[0].labels.phase, "review");
  assert.deepEqual(fallbackPaseo.created[0].config, { provider: "cursor/grok-4.7" });
});
