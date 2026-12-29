import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { alertEvents, createAlerts, type AlertEvent } from "./alerts";
import { storyDecisions } from "./decision-log";
import { readFactory, sliceDir } from "./factory-layout";
import { blockSliceOnGuardrail } from "./factory-phases";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { PushRefused } from "./story-git";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const VIOLATION = { rule: "providers", reason: "model cursor is not in the allowed providers (claude)" };

// A factory with one slice in `build`. With `initiativeStory` the slice names a story file under an initiative; without, none.
function factory(initiativeStory: boolean) {
  const root = mkdtempSync(join(tmpdir(), "factory-guardrail-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "manager.md"), "---\nmodel: cursor/composer-2.5\n---\n");
  put(join(home, "missions", "m1", "mission.md"), "Outcome: one slice lands.\n");
  const story = join(root, ".harness", "initiatives", "demo", "phases", "1-meter", "stories", "01-story.md");
  put(story, "---\nid: S1\ntitle: Demo\nstatus: implementing\nstep: implement\n---\n\n## Goal\n\nShip it.\n");
  const dir = sliceDir(root, "m1", "s1");
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nworktree: ${worktree}\n${initiativeStory ? `story: ${story}\n` : ""}---\n`);
  const slice = () => readFactory(root).missions[0]!.slices[0]!;
  return { root, story, stateFile: join(dir, "state.md"), slice };
}

const ports = () => {
  const alerts: AlertEvent[] = [];
  const steers: string[] = [];
  return { alerts, steers, ports: { steer: async (line: string) => void steers.push(line), guardrails: { home: "/unused", alert: async (event: AlertEvent) => void alerts.push(event) } } };
};

describe("a slice guardrail block", () => {
  test("marks the slice blocked, blocks its initiative story with a policy decision, and sends one alert", async () => {
    // Arrange
    const { root, story, stateFile, slice } = factory(true);
    const fake = ports();
    // Act
    const result = await blockSliceOnGuardrail(root, slice(), fake.ports, VIOLATION);
    // Assert: the slice leaves the runnable set, with no failed round counted
    assert.equal(result.kind, "waiting");
    const state = frontmatter(readFileSync(stateFile, "utf8"));
    assert.equal(state.ready, "blocked");
    assert.equal(state.restarts, undefined);
    assert.equal(state.failed_rounds, undefined);
    // The story carries the loop's own guardrail block
    const meta = frontmatter(readFileSync(story, "utf8"));
    assert.equal(meta.status, "blocked");
    assert.equal(meta.block_cause, "guardrail");
    assert.equal(meta.alert, "guardrail");
    assert.match(meta.blocked_reason ?? "", /^Guardrail providers: /);
    const decision = storyDecisions(join(root, ".harness", "initiatives", "demo"), "S1").find((line) => line.kind === "block");
    assert.equal(decision?.by, "policy");
    // One alert goes out, keyed like the loop's own, and the manager hears once
    assert.equal(fake.alerts.length, 1);
    assert.equal(fake.alerts[0]!.key, `${story}:guardrail:${meta.blocked_at}`);
    assert.equal(fake.steers.length, 1);
    assert.match(fake.steers[0]!, /by policy/);
  });

  test("a slice with no initiative story is blocked and alerts once, keyed by its worktree state file", async () => {
    // Arrange
    const { root, stateFile, slice } = factory(false);
    const fake = ports();
    // Act
    await blockSliceOnGuardrail(root, slice(), fake.ports, VIOLATION);
    // Assert
    assert.equal(frontmatter(readFileSync(stateFile, "utf8")).ready, "blocked");
    assert.equal(fake.alerts.length, 1);
    assert.match(fake.alerts[0]!.key, /\/\.harness\/state\.md:guardrail:/);
    assert.match(fake.alerts[0]!.ntfyBody, /Guardrail providers/);
  });

  test("the loop's own sweep of the blocked initiative story sends nothing more through the real alert record", async () => {
    // Arrange: the real alerts send, with a recording host notification and its own record file
    const { root, story, slice } = factory(true);
    const dir = mkdtempSync(join(tmpdir(), "factory-guardrail-alerts-"));
    roots.push(dir);
    const toasts: unknown[] = [];
    const alerts = createAlerts({ file: join(dir, "alerts.json"), ntfy: () => "", host: () => true, notify: (toast) => void toasts.push(toast) });
    await blockSliceOnGuardrail(root, slice(), { steer: async () => {}, guardrails: { home: "/unused", alert: alerts.send } }, VIOLATION);
    // Act: the sweep builds its events from the story file the block wrote
    const sweep = alertEvents("demo", { id: "S1", path: story, meta: frontmatter(readFileSync(story, "utf8")) }, "");
    for (const event of sweep) await alerts.send(event);
    // Assert: the factory's alert already used the sweep's key
    assert.equal(sweep.length, 1);
    assert.equal(toasts.length, 1);
  });

  test("with no guardrails port the slice is still blocked", async () => {
    // Arrange
    const { root, stateFile, slice } = factory(false);
    // Act
    await blockSliceOnGuardrail(root, slice(), {}, VIOLATION);
    // Assert
    assert.equal(frontmatter(readFileSync(stateFile, "utf8")).ready, "blocked");
  });
});

// A policy that allows only Claude in the repo at `root` (a path rule, since the fixture has no git origin).
function claudeOnly(root: string) {
  const home = mkdtempSync(join(tmpdir(), "factory-guardrail-home-"));
  roots.push(home);
  put(join(home, ".orchestrator", "guardrails.json"), JSON.stringify({ repos: [{ match: [root, join(root, "*")].map((path) => path.replace(/\\/g, "/").toLowerCase()), providers: ["claude"] }] }));
  return home;
}

// The tick's ports with a recording agent create and a recording alert; `provider` is the seat's configured provider.
function tickPorts(home: string | null, provider: string) {
  const created: unknown[] = [];
  const alerts: AlertEvent[] = [];
  const { host } = fakeLoopHost([]);
  const config = { ...FALLBACK_AGENT_CONFIG, provider };
  const paseo: TickPaseo = {
    host,
    steps: { api: {} as NonNullable<TickPaseo["steps"]>["api"], readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }), readAgentConfig: async () => config },
    ...(home ? { guardrails: { home, alert: async (event: AlertEvent) => void alerts.push(event) } } : {}),
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (request) => {
        created.push(request);
        return { id: `new-${created.length}` };
      },
    },
  };
  return { paseo, created, alerts };
}

// A build slice with an initiative story and a worktree, ready for its first seat.
function buildSlice() {
  const fx = factory(true);
  const worktree = join(fx.root, "wt");
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Status\nimplement-running\n");
  writeFileSync(fx.stateFile, readFileSync(fx.stateFile, "utf8").replace("run: on", "run: on\nrun_seen: 1"));
  return fx;
}

describe("a seat start on a provider the policy bars", () => {
  test("launcher's step start creates no agent, blocks the slice and alerts once", async () => {
    // Arrange: a story-driven build slice whose step config is cursor, under a Claude-only rule
    const fx = buildSlice();
    const { paseo, created, alerts } = tickPorts(claudeOnly(fx.root), "cursor/composer-2.5");
    // Act
    const result = await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(result.kind, "waiting");
    assert.equal(created.length, 0);
    assert.equal(frontmatter(readFileSync(fx.stateFile, "utf8")).ready, "blocked");
    assert.equal(frontmatter(readFileSync(fx.story, "utf8")).block_cause, "guardrail");
    assert.equal(alerts.length, 1);
  });

  test("launcher starts the step as before when the provider is allowed", async () => {
    // Arrange
    const fx = buildSlice();
    const { paseo, created, alerts } = tickPorts(claudeOnly(fx.root), "claude/opus");
    // Act
    const result = await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(result.kind, "restarted");
    assert.equal(created.length, 1);
    assert.equal(alerts.length, 0);
  });

  test("the tick's own seat start stops at the first refusal: no agent, slice blocked, one alert", async () => {
    // Arrange: no story and no steps port, so the build seat starts through the tick's seat loop
    const fx = factory(false);
    const { paseo, created, alerts } = tickPorts(claudeOnly(fx.root), "cursor/composer-2.5");
    delete paseo.steps;
    // Act
    const result = await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(result.kind, "waiting");
    assert.equal(created.length, 0);
    assert.equal(frontmatter(readFileSync(fx.stateFile, "utf8")).ready, "blocked");
    assert.equal(alerts.length, 1);
  });

  test("without a guardrails port a cursor seat starts as before", async () => {
    // Arrange
    const fx = factory(false);
    const { paseo, created } = tickPorts(null, "cursor/composer-2.5");
    delete paseo.steps;
    // Act
    const result = await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(result.kind, "restarted");
    assert.equal(created.length, 1);
  });
});

// Writes the policy file for the repo at `root` (and its worktree) with `rule` beside the match, and returns its home.
function policy(root: string, rule: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), "factory-guardrail-home-"));
  roots.push(home);
  const match = [root, join(root, "*")].map((path) => path.replace(/\\/g, "/").toLowerCase());
  put(join(home, ".orchestrator", "guardrails.json"), JSON.stringify({ repos: [{ match, ...rule }] }));
  return home;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const CYCLES = "\n## Cycles\n- [x] Cycle 1 — part 1\n";

// A slice at `phase` with a plain story file, the worktree's state file at `marker`, and a worktree that is a git repo whose
// `origin/main` is its first commit (so `base...HEAD` is the slice's own work).
function sliceAt(phase: string, marker: string, extra = "") {
  const fx = factory(false);
  const worktree = join(fx.root, "wt");
  git(worktree, "init", "-q");
  git(worktree, "config", "user.email", "t@example.com");
  git(worktree, "config", "user.name", "t");
  writeFileSync(join(worktree, "a.txt"), "base\n");
  git(worktree, "add", "a.txt");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "update-ref", "refs/remotes/origin/main", "HEAD");
  const story = join(fx.root, "story.md");
  put(story, "---\ntitle: Widget\nstatus: reviewing\nstep: review\nround: 1\n---\n\nAdd the widget.\n");
  put(join(worktree, ".harness", "state.md"), `# S\n\n## Status\n${marker}\n${CYCLES}\n## Review findings\n- [x] blocking: server/x.ts:1 — wrong — fixed\n`);
  writeFileSync(fx.stateFile, readFileSync(fx.stateFile, "utf8").replace("phase: build", `phase: ${phase}`).replace("run: on", `run: on\nkind: ship\nstory: ${story}${extra}`));
  return { ...fx, worktree, story };
}

describe("a factory push the policy bars", () => {
  test("a secret on an added line stops the PR open: no PR, slice blocked, one alert", async () => {
    // Arrange: the slice's own commit adds a private key; the PR port pushes only if the guard lets it
    const fx = sliceAt("ship", "review-done");
    writeFileSync(join(fx.worktree, "key.txt"), "-----BEGIN RSA PRIVATE KEY-----\n");
    git(fx.worktree, "add", "key.txt");
    git(fx.worktree, "commit", "-q", "-m", "leak");
    const { paseo, alerts } = tickPorts(policy(fx.root, { secrets: "default" }), "claude/opus");
    const opened: unknown[] = [];
    paseo.openPr = async (_cwd, input, beforePush) => {
      if (beforePush && !(await beforePush())) throw new PushRefused();
      opened.push(input);
      return { number: 7, url: "https://example.test/pull/7" };
    };
    // Act
    const result = await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(result.kind, "waiting");
    assert.equal(opened.length, 0);
    const state = frontmatter(readFileSync(fx.stateFile, "utf8"));
    assert.equal(state.ready, "blocked");
    assert.equal(state.pr, undefined);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!.ntfyBody, /private key/i);
  });

  test("a clean diff opens the PR as before", async () => {
    // Arrange
    const fx = sliceAt("ship", "review-done");
    writeFileSync(join(fx.worktree, "ok.txt"), "fine\n");
    git(fx.worktree, "add", "ok.txt");
    git(fx.worktree, "commit", "-q", "-m", "work");
    const { paseo, alerts } = tickPorts(policy(fx.root, { secrets: "default" }), "claude/opus");
    paseo.openPr = async (_cwd, _input, beforePush) => {
      if (beforePush && !(await beforePush())) throw new PushRefused();
      return { number: 7, url: "https://example.test/pull/7" };
    };
    paseo.prStatus = async () => null;
    // Act
    await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(frontmatter(readFileSync(fx.stateFile, "utf8")).pr, "7");
    assert.equal(alerts.length, 0);
  });

  test("a secret in a CI fix stops its push: slice blocked, one alert", async () => {
    // Arrange: a PR is open and the Fix agent is done; its commit adds a token
    const fx = sliceAt("ship", "fix-done", "\npr: 7");
    writeFileSync(join(fx.worktree, "key.txt"), "-----BEGIN RSA PRIVATE KEY-----\n");
    git(fx.worktree, "add", "key.txt");
    git(fx.worktree, "commit", "-q", "-m", "leak");
    const { paseo, alerts } = tickPorts(policy(fx.root, { secrets: "default" }), "claude/opus");
    const pushed: string[] = [];
    paseo.push = async (_cwd, message, beforePush) => {
      if (beforePush && !(await beforePush())) throw new PushRefused();
      pushed.push(message);
    };
    // Act
    const result = await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(result.kind, "waiting");
    assert.equal(pushed.length, 0);
    assert.equal(frontmatter(readFileSync(fx.stateFile, "utf8")).ready, "blocked");
    assert.equal(alerts.length, 1);
  });
});

// The builder's turn has ended with implement-done: its agent is idle and the story names it.
function idleBuilder(fx: ReturnType<typeof sliceAt>, paseo: TickPaseo) {
  writeFrontmatter(fx.story, { step: "implement", status: "implementing", agent: "i-1" });
  writeFileSync(fx.stateFile, readFileSync(fx.stateFile, "utf8").replace("run: on", "run: on\nagent: i-1"));
  paseo.agents.ref = () => ({ refresh: async () => ({ agent: { status: "idle" } }) });
}

describe("a build gate command the policy denies", () => {
  test("is not run: the slice is blocked and one alert goes out", async () => {
    // Arrange: the mission's format check would create a marker file, but `touch *` is denied
    const fx = sliceAt("build", "implement-done");
    const ran = join(fx.root, "ran.txt");
    put(join(fx.root, ".harness", "factory", "missions", "m1", "mission.md"), `---\nformat_check: touch ${ran}\n---\nOutcome: one slice lands.\n`);
    const { paseo, alerts } = tickPorts(policy(fx.root, { deniedCommands: ["touch *"] }), "claude/opus");
    paseo.commit = async () => true;
    idleBuilder(fx, paseo);
    // Act
    const result = await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(result.kind, "waiting");
    assert.equal(existsSync(ran), false);
    assert.equal(frontmatter(readFileSync(fx.stateFile, "utf8")).ready, "blocked");
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!.ntfyBody, /command touch/);
  });

  test("runs as before when no rule denies it", async () => {
    // Arrange
    const fx = sliceAt("build", "implement-done");
    const ran = join(fx.root, "ran.txt");
    put(join(fx.root, ".harness", "factory", "missions", "m1", "mission.md"), `---\nformat_check: touch ${ran}\n---\nOutcome: one slice lands.\n`);
    const { paseo, alerts } = tickPorts(policy(fx.root, { deniedCommands: ["rm *"] }), "claude/opus");
    paseo.commit = async () => true;
    idleBuilder(fx, paseo);
    // Act
    await runFactoryTick(fx.root, paseo);
    // Assert
    assert.equal(existsSync(ran), true);
    assert.equal(alerts.length, 0);
  });
});
