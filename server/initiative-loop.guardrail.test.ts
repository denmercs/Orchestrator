import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import type { VerifyJob } from "../shared/verify";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { adviseOnce } from "./advisor";
import { createAlerts, type Toast } from "./alerts";
import { storyDecisions } from "./decision-log";
import { guardrailsFile } from "./guardrails";
import { ntfyAllowed } from "./guardrail-calls";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { createContext } from "./initiative-loop/context";
import { openPr, finishFix } from "./initiative-loop/pr";
import { runVerifyNode } from "./initiative-loop/verify-node";
import { readyStories } from "./initiative-loop/registry";
import { startStep } from "./initiative-loop/steps";

const profiles = [{ id: "p-opus", name: "Business - Opus", provider: "cursor", model: "claude-opus-5-5", thinkingOptionId: "high" }];

// A repo with one story in review, a temp home holding a policy that allows only `providers`, and a fake host.
function fixture(providers: string[], agentConfig = FALLBACK_AGENT_CONFIG) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-guardrail-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  const dir = join(root, ".harness", "initiatives", "demo");
  const phaseDir = join(dir, "phases", "1-meter");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(dir, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(
    join(phaseDir, "stories", "01-story.md"),
    `---\nid: S1\ntitle: Add search\nstatus: implementing\nstep: implement\nround: 2\nworkspace: ws1\nworktree: ${root.replaceAll("\\", "/")}\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  const home = realpathSync(mkdtempSync(join(tmpdir(), "loop-guardrail-home-")));
  mkdirSync(dirname(guardrailsFile(home)), { recursive: true });
  writeFileSync(guardrailsFile(home), JSON.stringify({ repos: [{ match: [root.replaceAll("\\", "/")], providers }] }), "utf8");
  const fake = fakeLoopHost([]);
  fake.host.readRunnerProfiles = async () => ({ requestId: "fake", config: { daemon: { agentProfiles: profiles } } }) as never;
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => agentConfig,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => "dm",
    readAdopted: () => new Set<string>(),
    readFactoryRoot: async () => null,
    registryFile: join(home, ".orchestrator", "initiative-loops.json"),
  });
  ctx.host = fake.host;
  const init = { root, slug: "demo", dir };
  const story = () => readStoryFiles(phaseDir)[0]!;
  const meta = () => frontmatter(readFileSync(story().path, "utf8"));
  const blocks = () => storyDecisions(dir, "S1").filter((entry) => entry.kind === "block");
  return { fake, ctx, init, phaseDir, story, meta, blocks };
}

const provider = FALLBACK_AGENT_CONFIG.provider.split("/")[0]!;

function assertGuardrailBlock(f: ReturnType<typeof fixture>, model: string) {
  assert.equal(f.fake.created.length, 0, "no agent was started");
  assert.equal(f.meta().status, "blocked");
  assert.equal(f.meta().block_cause, "guardrail");
  const blocks = f.blocks();
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.by, "policy");
  assert.match(blocks[0]!.why ?? "", new RegExp(`model ${model}`));
}

test("a step whose provider the policy excludes is not started: the story blocks as a guardrail", async () => {
  // Arrange: the policy allows a provider other than the step's
  const f = fixture([`not-${provider}`]);

  // Act
  const started = await startStep(f.ctx, f.fake.host, DEFAULT_LOOP_CONFIG, f.init, f.phaseDir, f.story(), "implement", 1);

  // Assert
  assert.equal(started, null);
  assertGuardrailBlock(f, "(claude|cursor)");
});

test("a second Review on a profile the policy excludes is not started", async () => {
  // Arrange: the step's own provider is allowed, but the second Review's profile (cursor) is not
  const f = fixture([provider]);

  // Act
  const started = await startStep(f.ctx, f.fake.host, DEFAULT_LOOP_CONFIG, f.init, f.phaseDir, f.story(), "review", 1, {
    second: { profile: "p-opus", paths: ["server/loop.ts"] },
  });

  // Assert
  assert.equal(started, null);
  assertGuardrailBlock(f, "cursor");
});

test("a step on an allowed provider still starts", async () => {
  // Arrange
  const f = fixture([provider]);

  // Act
  const started = await startStep(f.ctx, f.fake.host, DEFAULT_LOOP_CONFIG, f.init, f.phaseDir, f.story(), "implement", 1);

  // Assert
  assert.ok(started);
  assert.equal(f.fake.created.length, 1);
  assert.equal(f.blocks().length, 0);
});

test("the advisor is refused when the policy excludes its provider, and the story blocks as a guardrail", async () => {
  // Arrange
  const f = fixture([`not-${provider}`]);
  const failure = { reason: "Same tests failing", kind: "stuck" as const, loop: { init: f.init, phaseDir: f.phaseDir } };

  // Act
  const handled = await adviseOnce(f.ctx, f.story(), failure, async () => ({ cycle: "c", failing: [], group: "", logTails: [], diff: "" }));

  // Assert: handled (true) so the caller doesn't give up again, with no advisor agent
  assert.equal(handled, true);
  assertGuardrailBlock(f, "(claude|cursor)");
});

// A story whose branch holds a committed-later change that adds a secret, with a bare origin that has no branch yet.
function pushFixture(opts: { prOpen?: boolean } = {}) {
  const f = fixture([provider]);
  const root = f.init.root;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const origin = realpathSync(mkdtempSync(join(tmpdir(), "loop-guardrail-origin-")));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: origin });
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "demo\n", "utf8");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  git("fetch", "-q", "origin");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(root, "config.ts"), `export const key = "${"AKIA" + "IOSFODNN7EXAMPLE"}";\n`, "utf8");
  mkdirSync(join(root, ".harness"), { recursive: true });
  const marker = opts.prOpen ? "fix-done" : "review-done";
  writeFileSync(join(root, ".harness", "state.md"), `## Status\n${marker}\n`, "utf8");
  // The policy turns the default secret patterns on for this repo.
  writeFileSync(guardrailsFile(dirname(dirname(f.ctx.registryFile))), JSON.stringify({ repos: [{ match: [root.replaceAll("\\", "/")], secrets: "default" }] }), "utf8");
  writeFrontmatter(f.story().path, { status: opts.prOpen ? "pr-open" : "reviewing", branch: "feature", base: "origin/main", pr: opts.prOpen ? "7" : null });
  const originBranches = () => execFileSync("git", ["branch", "--list"], { cwd: origin, encoding: "utf8" }).trim();
  return { ...f, originBranches };
}

function assertPushBlock(f: ReturnType<typeof pushFixture>) {
  assert.equal(f.originBranches().includes("feature"), false, "nothing was pushed");
  assert.equal(f.meta().status, "blocked");
  assert.equal(f.meta().block_cause, "guardrail");
  const blocks = f.blocks();
  assert.equal(blocks.length, 1, "only the guardrail block, no ci block over it");
  assert.equal(blocks[0]!.by, "policy");
  assert.match(blocks[0]!.why ?? "", /Guardrail secrets: push/);
}

test("openPr does not push a diff that adds a secret: the story blocks as a guardrail naming push", async () => {
  // Arrange
  const f = pushFixture();

  // Act
  await openPr(f.ctx, f.init, f.phaseDir, f.story());

  // Assert
  assertPushBlock(f);
});

test("finishFix does not push a Fix CI change that adds a secret: the story blocks as a guardrail naming push", async () => {
  // Arrange
  const f = pushFixture({ prOpen: true });

  // Act
  await finishFix(f.ctx, f.story(), f.init);

  // Assert
  assertPushBlock(f);
});

// A story in review in a repo whose verify block runs `command`, under a policy that denies commands matching `npm publish*`.
function verifyFixture(command: string, lint?: string, proof?: string) {
  const f = fixture([provider]);
  const root = f.init.root;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  mkdirSync(join(root, ".orchestrator"), { recursive: true });
  writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: [command] }, ...(lint ? { lint } : {}) }), "utf8");
  writeFileSync(join(root, ".harness", "state.md"), `# S1\n\n## Status\nreview-done\n${proof ? `\n## Proof\n**Run:** \`${proof}\`\n**Expect:** ok\n` : ""}`, "utf8");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  writeFileSync(guardrailsFile(dirname(dirname(f.ctx.registryFile))), JSON.stringify({ repos: [{ match: [root.replaceAll("\\", "/")], deniedCommands: ["npm publish*"] }] }), "utf8");
  const started: VerifyJob[] = [];
  f.ctx.verify = {
    start: async (job) => {
      started.push(job);
      return { jobId: "job-1" };
    },
    read: () => ({ state: "running" }),
    finish: async () => {},
    snapshot: async () => null,
  };
  return { ...f, started };
}

test("a Verify command the policy denies starts no job: the story blocks as a guardrail naming the command", async () => {
  // Arrange
  const f = verifyFixture("npm publish --tag latest");

  // Act
  const outcome = await runVerifyNode(f.ctx, f.init, f.phaseDir, f.story(), { id: "verify" } as never);

  // Assert: the node stays put (the story is already blocked), no job, one policy block naming the command
  assert.equal(outcome.kind, "stay");
  assert.equal(f.started.length, 0, "no Verify job started");
  assert.equal(f.meta().status, "blocked");
  assert.equal(f.meta().block_cause, "guardrail");
  assert.equal(f.blocks().length, 1);
  assert.equal(f.blocks()[0]!.by, "policy");
  assert.match(f.blocks()[0]!.why ?? "", /command npm publish --tag latest/);
});

test("a lint command the policy denies starts no job: the story blocks as a guardrail naming the lint command", async () => {
  // Arrange: the verify commands are fine, only the lint command matches a denied glob
  const f = verifyFixture("npm test", "npm publish --dry-run");

  // Act
  const outcome = await runVerifyNode(f.ctx, f.init, f.phaseDir, f.story(), { id: "verify" } as never);

  // Assert
  assert.equal(outcome.kind, "stay");
  assert.equal(f.started.length, 0, "no Verify job started");
  assert.equal(f.meta().block_cause, "guardrail");
  assert.match(f.blocks()[0]!.why ?? "", /command npm publish --dry-run/);
});

test("a run-it proof command the policy denies starts no job: the story blocks as a guardrail naming the proof command", async () => {
  // Arrange: the verify commands are fine, only the plan's proof command matches a denied glob
  const f = verifyFixture("npm test", undefined, "npm publish --dry-run");

  // Act
  const outcome = await runVerifyNode(f.ctx, f.init, f.phaseDir, f.story(), { id: "verify" } as never);

  // Assert
  assert.equal(outcome.kind, "stay");
  assert.equal(f.started.length, 0, "no Verify job started");
  assert.equal(f.meta().block_cause, "guardrail");
  assert.match(f.blocks()[0]!.why ?? "", /command npm publish --dry-run/);
});

test("a Verify command the policy allows still starts its job", async () => {
  // Arrange
  const f = verifyFixture("npm test");

  // Act
  await runVerifyNode(f.ctx, f.init, f.phaseDir, f.story(), { id: "verify" } as never);

  // Assert
  assert.equal(f.started.length, 1);
  assert.equal(f.blocks().length, 0);
});
// The loop's alerts wired to a fake host notify, the way the tick's pass builds its targets. The first pass seeds the record.
async function alertRig(f: ReturnType<typeof fixture>) {
  const toasts: Toast[] = [];
  const alerts = createAlerts({ file: join(dirname(f.ctx.registryFile), "alerts.json"), ntfy: () => "", host: () => true, notify: (toast) => toasts.push(toast) });
  f.ctx.alerts = { alerts, link: (_root, slug, id) => `http://127.0.0.1/story/${id}?initiative=${slug}` };
  const pass = async () => {
    await alerts.schedule([{ slug: f.init.slug, stories: [f.story()], link: (story) => `link/${story.id}` }]);
    await alerts.settled();
  };
  await pass();
  return { toasts, pass };
}

test("a provider violation gives one host alert naming the rule and the model, and a further tick neither retries nor alerts again", async () => {
  // Arrange
  const f = fixture([`not-${provider}`]);
  const rig = await alertRig(f);

  // Act: the violating start, then the alerts pass
  await startStep(f.ctx, f.fake.host, DEFAULT_LOOP_CONFIG, f.init, f.phaseDir, f.story(), "implement", 1);
  await rig.pass();

  // Assert
  assert.equal(rig.toasts.length, 1);
  assert.match(rig.toasts[0]!.body, /Guardrail providers/);
  assert.match(rig.toasts[0]!.body, /model (claude|cursor)/);

  // Act: a further tick finds nothing ready and passes the alerts again
  const ready = readyStories(f.init, f.phaseDir);
  await rig.pass();

  // Assert: still blocked, nothing to start, no new agent, no second alert, no second block
  assert.equal(ready.length, 0);
  assert.equal(f.meta().status, "blocked");
  assert.equal(f.fake.created.length, 0);
  assert.equal(rig.toasts.length, 1);
  assert.equal(f.blocks().length, 1);
});

test("an unparsable policy file blocks the story as policy-unreadable with one alert, and a further tick changes nothing", async () => {
  // Arrange
  const f = fixture([provider]);
  const rig = await alertRig(f);
  writeFileSync(guardrailsFile(dirname(dirname(f.ctx.registryFile))), "{ not json", "utf8");

  // Act
  const started = await startStep(f.ctx, f.fake.host, DEFAULT_LOOP_CONFIG, f.init, f.phaseDir, f.story(), "implement", 1);
  await rig.pass();
  await rig.pass();

  // Assert
  assert.equal(started, null);
  assert.equal(f.fake.created.length, 0);
  assert.equal(f.meta().block_cause, "guardrail");
  assert.match(f.blocks()[0]!.why ?? "", /Guardrail policy-unreadable/);
  assert.equal(f.blocks().length, 1);
  assert.equal(rig.toasts.length, 1);
  assert.match(rig.toasts[0]!.body, /Guardrail policy-unreadable/);
});

test("a push violation gives one host alert naming the rule and push", async () => {
  // Arrange
  const f = pushFixture();
  const rig = await alertRig(f);

  // Act
  await openPr(f.ctx, f.init, f.phaseDir, f.story());
  await rig.pass();
  await rig.pass();

  // Assert
  assert.equal(rig.toasts.length, 1);
  assert.match(rig.toasts[0]!.body, /Guardrail secrets: push/);
});

test("a denied Verify command gives one host alert naming the rule and the command", async () => {
  // Arrange
  const f = verifyFixture("npm publish --tag latest");
  const rig = await alertRig(f);

  // Act
  await runVerifyNode(f.ctx, f.init, f.phaseDir, f.story(), { id: "verify" } as never);
  await rig.pass();
  await rig.pass();

  // Assert
  assert.equal(rig.toasts.length, 1);
  assert.match(rig.toasts[0]!.body, /Guardrail deniedCommands: command npm publish --tag latest/);
});

test("a repo with phonePush off gets the host alert but no ntfy POST, through the real policy file", async () => {
  // Arrange: a blocked story, ntfy configured, ntfyAllowed wired as index.server.ts does
  const f = fixture([`not-${provider}`]);
  const home = dirname(dirname(f.ctx.registryFile));
  writeFileSync(guardrailsFile(home), JSON.stringify({ repos: [{ match: [f.init.root.replaceAll("\\", "/")], providers: [`not-${provider}`], phonePush: false }] }), "utf8");
  const toasts: Toast[] = [];
  const posts: string[] = [];
  const alerts = createAlerts({
    file: join(home, ".orchestrator", "alerts.json"),
    ntfy: () => "http://ntfy.invalid/topic",
    host: () => true,
    notify: (toast) => toasts.push(toast),
    fetch: (async (url: string) => {
      posts.push(url);
      return { ok: true };
    }) as never,
    ntfyAllowed: (alert) => ntfyAllowed(alert.story, home),
  });
  const pass = async () => {
    await alerts.schedule([{ slug: f.init.slug, stories: [f.story()], link: (story) => `link/${story.id}` }]);
    await alerts.settled();
  };
  await pass(); // seeds the record before the violation

  // Act
  await startStep(f.ctx, f.fake.host, DEFAULT_LOOP_CONFIG, f.init, f.phaseDir, f.story(), "implement", 1);
  await pass();

  // Assert
  assert.equal(toasts.length, 1);
  assert.equal(posts.length, 0);
});
