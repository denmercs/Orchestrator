import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES, PIPELINE_LABEL, type PipelineConfig } from "../shared/pipeline";
import type { AlertEvent } from "./alerts";
import { GuardrailRefusal } from "./guardrail-calls";
import { advancePipeline, startStory } from "./pipeline-advance";

type PaseoApi = PluginHandlerContext["paseo"];

const config: PipelineConfig = { enabled: true, phases: DEFAULT_PHASES, reviewRounds: 3, maxFixes: 3, closeOnMerge: true, sources: [] };
const readConfig = async () => config;
const readAgentConfig = async () => FALLBACK_AGENT_CONFIG;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const status = (cwd: string) => readFileSync(join(cwd, ".harness", "state.md"), "utf8").split("## Status\n")[1]!.split("\n## ")[0]!.trim();

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A story worktree on a branch off `origin/main`, with `marker` in its state file, and a policy home that bars what `rule` says.
function story(marker: string, rule: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "pipeline-guardrail-"));
  dirs.push(root);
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
  git(cwd, "push", "-q", "origin", "HEAD:refs/heads/main");
  git(cwd, "fetch", "-q", "origin");
  writeFileSync(join(cwd, ".harness", "state.md"), `# ABC-1 — Demo\n\n## Status\n${marker}\n\n## Review findings\n`, "utf8");
  const home = mkdtempSync(join(tmpdir(), "pipeline-guardrail-home-"));
  dirs.push(home);
  mkdirSync(join(home, ".orchestrator"), { recursive: true });
  writeFileSync(join(home, ".orchestrator", "guardrails.json"), JSON.stringify({ repos: [{ match: [cwd.replace(/\\/g, "/").toLowerCase()], ...rule }] }), "utf8");
  const alerts: AlertEvent[] = [];
  const guardrails = { home, alert: async (event: AlertEvent) => void alerts.push(event) };
  const labels = { jira: "ABC-1", kind: "session", pipeline: PIPELINE_LABEL, "jira-title": "Demo", "jira-url": "", phase: "review", round: "1" };
  return { cwd, origin, guardrails, alerts, labels };
}

const commitLeak = (cwd: string) => {
  writeFileSync(join(cwd, "key.txt"), "-----BEGIN RSA PRIVATE KEY-----\n", "utf8");
  git(cwd, "add", "key.txt");
  git(cwd, "commit", "-q", "-m", "leak");
};

function fakePaseo(cwd: string, labels?: Record<string, string>) {
  const created: unknown[] = [];
  const live = labels ? [{ id: "r1", cwd, workspaceId: "ws1", labels }] : [];
  const api = {
    config: { get: async () => ({ daemon: { agentProfiles: [] } }) },
    agents: {
      ref: (id: string) => ({ refresh: async () => (live.find((agent) => agent.id === id) ? { agent: live.find((agent) => agent.id === id) } : null) }),
      list: async () => ({ entries: live.map((agent) => ({ agent })) }),
    },
    workspaces: {
      ref: () => ({
        directory: cwd,
        refresh: async () => ({ workspaceDirectory: cwd }),
        agents: {
          create: async (spec: unknown) => {
            created.push(spec);
            return { id: `n${created.length}` };
          },
        },
      }),
    },
  };
  return { api: api as unknown as PaseoApi, created };
}

const completed = { agent: { id: "r1", cwd: "", workspaceId: "ws1" }, outcome: { kind: "completed" } };

test("a disallowed provider stops the Plan agent: no agent, marker guardrail-blocked, one alert", async () => {
  // Arrange: a Claude-only rule and a Plan config on cursor
  const { cwd, guardrails, alerts } = story("", { providers: ["claude"] });
  const { api, created } = fakePaseo(cwd);
  // Act
  const started = startStory(api, config, { workspaceId: `ws-${randomUUID()}`, key: "ABC-1", title: "Demo", url: null }, { provider: "cursor/composer-2.5" }, guardrails);
  // Assert: the refusal surfaces to the caller, and the story is stopped with the reason
  await assert.rejects(started, GuardrailRefusal);
  assert.equal(created.length, 0);
  assert.match(status(cwd), /^guardrail-blocked\nGuardrail providers: .*\(by policy\)$/);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.ntfyBody, /ABC-1/);
});

test("an allowed provider starts the Plan agent as before", async () => {
  // Arrange: the product repo's Plan runs on cursor, which this rule allows
  const { cwd, guardrails, alerts } = story("", { providers: ["cursor"] });
  const { api, created } = fakePaseo(cwd);
  // Act
  await startStory(api, config, { workspaceId: `ws-${randomUUID()}`, key: "ABC-1", title: "Demo", url: null }, { provider: "cursor/composer-2.5" }, guardrails);
  // Assert
  assert.equal(created.length, 1);
  assert.equal(alerts.length, 0);
});

test("a secret on an added line stops the PR open: marker guardrail-blocked, one alert, nothing pushed, and the next turn end does not advance", async () => {
  // Arrange: Review passed with no open findings, and the story's commit adds a private key
  const { cwd, origin, guardrails, alerts, labels } = story("review-done", { secrets: "default" });
  commitLeak(cwd);
  const { api, created } = fakePaseo(cwd, labels);
  const event = { ...completed, agent: { ...completed.agent, cwd } };
  // Act
  await advancePipeline(api, event as never, readConfig, readAgentConfig, guardrails);
  // Assert
  assert.match(status(cwd), /^guardrail-blocked\nGuardrail secrets: push: .*\(by policy\)$/);
  assert.equal(alerts.length, 1);
  assert.equal(git(origin, "log", "-1", "--format=%s", "feature/abc-1"), "start");
  // Act again: the marker is no longer review-done, so nothing moves and nothing alerts twice
  await advancePipeline(api, event as never, readConfig, readAgentConfig, guardrails);
  assert.equal(alerts.length, 1);
  assert.deepEqual(created, []);
});

test("a secret in a Fix CI change stops its push", async () => {
  // Arrange: a Fix CI agent is done and left a key in the tree; the push helper commits it, then asks the guard
  const { cwd, origin, guardrails, alerts, labels } = story("fix-done", { secrets: "default" });
  writeFileSync(join(cwd, "key.txt"), "-----BEGIN RSA PRIVATE KEY-----\n", "utf8");
  const { api } = fakePaseo(cwd, { ...labels, phase: "fix" });
  // Act
  await advancePipeline(api, { ...completed, agent: { ...completed.agent, cwd } } as never, readConfig, readAgentConfig, guardrails);
  // Assert
  assert.match(status(cwd), /^guardrail-blocked\nGuardrail secrets: push: /);
  assert.equal(alerts.length, 1);
  assert.equal(git(origin, "log", "-1", "--format=%s", "feature/abc-1"), "start");
});

test("with a policy in force and a workspace that has no folder, the Plan start is refused, not skipped", async () => {
  // Arrange: a workspace that reports no directory, and a policy home that has rules
  const { cwd, guardrails, alerts } = story("", { providers: ["claude"] });
  const { api, created } = fakePaseo(cwd);
  const workspaces = { ref: () => ({ directory: undefined, refresh: async () => null, agents: { create: async (spec: unknown) => { created.push(spec); return { id: "n1" }; } } }) };
  const noFolder = { ...api, workspaces } as unknown as PaseoApi;
  // Act
  const started = startStory(noFolder, config, { workspaceId: `ws-${randomUUID()}`, key: "ABC-1", title: "Demo", url: null }, { provider: "claude/sonnet" }, guardrails);
  // Assert: no agent is created, and one alert says why
  await assert.rejects(started, GuardrailRefusal);
  assert.equal(created.length, 0);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.ntfyBody, /policy-unreadable/);
});

test("without guardrails the pipeline guards nothing", async () => {
  // Arrange
  const { cwd } = story("", { providers: ["claude"] });
  const { api, created } = fakePaseo(cwd);
  // Act
  await startStory(api, config, { workspaceId: `ws-${randomUUID()}`, key: "ABC-1", title: "Demo", url: null }, { provider: "cursor/composer-2.5" });
  // Assert
  assert.equal(created.length, 1);
});
