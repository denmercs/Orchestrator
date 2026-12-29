import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { nodeStub } from "../test-support/platform.mjs";
import { AGENT_CLIS, AGENT_CLI_IDS, type AgentCli, type AgentCliId } from "./agent-clis";
import { APPROVE_MESSAGE } from "./gate-actions";
import { frontmatter } from "./harness-layout";
import type { HeadlessOptions } from "./headless-runner";
import { cliLoopHost } from "./loop-host-cli";

// A home folder of this run's own: the runner's sessions, its loop registry and the fake gh live here.
const home = realpathSync(mkdtempSync(join(tmpdir(), "headless-home-")));
process.env.HOME = home;
// The fake gh opens a PR on `pr create`, answers `pr view` once one is open, and logs every call.
const ghCalls = join(home, "gh-calls.txt");
const ghPrOpen = join(home, "gh-pr-open");
process.env.GH_BIN = nodeStub(
  home,
  "gh.mjs",
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(ghCalls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv.includes("create")) { fs.writeFileSync(${JSON.stringify(ghPrOpen)}, "1"); process.exit(0); }
if (process.argv.includes("view") && fs.existsSync(${JSON.stringify(ghPrOpen)})) {
  process.stdout.write(JSON.stringify({ number: 7, url: "https://pr/7", state: "OPEN", headRefOid: "abc", statusCheckRollup: [], mergeable: "MERGEABLE" }));
  process.exit(0);
}
process.exit(1);
`,
);
const { LOOP_USAGE, cliRoles, parseLoopArgs, runHeadless } = await import("./headless-runner");
const { createInitiativeLoop } = await import("./initiative-loop");

const fakeCli = join(dirname(fileURLToPath(import.meta.url)), "..", "test-support", "fake-agent-cli.mjs");
// Every row of the table runs the fake CLI, which acts as the agent for each step.
const row: AgentCli = { command: process.execPath, args: [fakeCli], mode: [], modelFlag: "--model", resume: { first: "--session-id", next: "--resume" } };
const clis = Object.fromEntries(AGENT_CLI_IDS.map((id) => [id, row])) as Record<AgentCliId, AgentCli>;

// A repo with an origin and one todo story, so a story can branch, push and open a PR.
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "headless-run-")));
  const repo = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(root, "origin.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("remote", "add", "origin", join(root, "origin.git"));
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("push", "-q", "-u", "origin", "main");
  const init = join(repo, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(story, "---\nid: S1\ntitle: Add search\nstatus: todo\n---\n\n## Goal\n\nShip it.\n", "utf8");
  return { root, repo, story };
}

// The fields the story shares with any host; ids and paths differ by host.
const shape = (story: string) => {
  const meta = frontmatter(readFileSync(story, "utf8"));
  return { status: meta.status, step: meta.step, round: meta.round, cycle: meta.cycle };
};
const sameAsLast = (list: object[], next: object) => JSON.stringify(list.at(-1)) === JSON.stringify(next);

// One headless run to idle; `shapes` collects the story's shape after the start, the approval and each turn end.
async function headless(repo: string, story: string, shapes: object[], extra: Pick<HeadlessOptions, "approve" | "seedMemory"> = {}) {
  const lines: string[] = [];
  await runHeadless({
    repo,
    initiative: "demo",
    agent: "claude",
    every: 0.05,
    untilIdle: true,
    help: false,
    home,
    clis,
    worktrees: join(dirname(repo), "worktrees"),
    // The real seed would start the repo analyzer (a paid agent run), so a run seeds nothing unless a test says so.
    seedMemory: async () => {},
    log: (line) => lines.push(line),
    signal: AbortSignal.timeout(90_000),
    observe: () => {
      const now = shape(story);
      if (!sameAsLast(shapes, now)) shapes.push(now);
    },
    ...extra,
  });
  return lines;
}

// The same story on fakeLoopHost, each step run by the same fake CLI in the story's worktree.
async function viaFakeHost(repo: string, story: string) {
  const fake = fakeLoopHost([]);
  const real = cliLoopHost({ roles: {}, sessionsFile: join(dirname(repo), "fake-sessions.json"), worktreesDir: join(dirname(repo), "fake-worktrees") }).host;
  // Real worktrees, as the CLI host makes them; the agents stay fake.
  const host = { ...fake.host, createStoryWorkspace: real.createStoryWorkspace, refreshStoryWorkspace: real.refreshStoryWorkspace, listWorkspaces: real.listWorkspaces };
  const loop = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    undefined, undefined, undefined, undefined, undefined, undefined,
    join(home, "fake-host-loops.json"),
  );
  const shapes: object[] = [];
  const snap = () => {
    const now = shape(story);
    if (!sameAsLast(shapes, now)) shapes.push(now);
  };
  const act = async (prompt: string) => {
    const meta = frontmatter(readFileSync(story, "utf8"));
    execFileSync(process.execPath, [fakeCli, prompt], { cwd: meta.worktree });
    await loop.onTurnEnded(host, { agentId: meta.agent, outcome: { kind: "completed" } });
    snap();
  };
  await loop.start(host, { repo, initiative: "demo" });
  snap();
  let handled = 0;
  for (; handled < fake.created.length; handled += 1) {
    await act(fake.created[handled].prompt ?? "");
    // The plan agent ends its turn asking for approval; the approve message is its next turn.
    if (shape(story).status === "awaiting-approval") await act(APPROVE_MESSAGE);
  }
  return shapes;
}

const ghLog = () => (existsSync(ghCalls) ? readFileSync(ghCalls, "utf8") : "");

test("one story goes Plan to awaiting-approval, then --approve runs Implement and Review to an open PR, with the frontmatter a fakeLoopHost run gets and no merge", async () => {
  // Arrange: a repo with one todo story, and the same story in a second repo for the fake host
  const { repo, story } = setup();
  const other = setup();
  const shapes: object[] = [];

  // Act: the first run plans and stops at the gate
  const first = await headless(repo, story, shapes);

  // Assert: waiting for approval, nothing past Plan has run
  assert.equal(shape(story).status, "awaiting-approval");
  assert.equal(shape(story).step, "plan");
  assert.match(first.join("\n"), /S1: awaiting-approval/);

  // Act: the second run approves S1 and runs on to the PR
  await headless(repo, story, shapes, { approve: "S1" });

  // Assert: the story is at its PR, with the step output the fake CLI wrote
  const meta = frontmatter(readFileSync(story, "utf8"));
  assert.equal(meta.status, "pr-open");
  assert.match(readFileSync(join(meta.worktree, "src", "feature.txt"), "utf8"), /cycle/);
  // Review ran (its findings are in the state) and the loop's PR step then wrote pr-done
  const finalState = readFileSync(join(meta.worktree, ".harness", "state.md"), "utf8");
  assert.match(finalState, /## Review findings\nnone/);
  assert.match(finalState, /## Status\npr-done/);
  assert.ok(readdirSync(join(meta.worktree, ".harness", "logs")).some((name) => name.startsWith("review-")));

  // Assert: the frontmatter at each step matches the same story on the fake host
  assert.deepEqual(shapes, await viaFakeHost(other.repo, other.story));
  assert.ok(shapes.length >= 4, "planning, awaiting-approval, implementing, reviewing and pr-open were each seen");

  // Assert: a PR was opened and nothing merged it
  assert.match(ghLog(), /pr create/);
  assert.doesNotMatch(ghLog(), /pr merge/);
});

test("a headless run on a repo with no memory seeds it once with the repo root, and Plan still starts", async () => {
  // Arrange: a repo without .harness/memory/, and a seed that records its calls
  const { repo, story } = setup();
  const seeded: string[] = [];

  // Act
  await headless(repo, story, [], { seedMemory: async (root) => void seeded.push(root) });

  // Assert
  assert.deepEqual(seeded, [repo]);
  assert.equal(shape(story).status, "awaiting-approval");
});

test("a plan-done written by hand is picked up without the approve message", async () => {
  // Arrange: a story waiting at the plan gate
  const { repo, story } = setup();
  await headless(repo, story, []);
  const meta = frontmatter(readFileSync(story, "utf8"));
  assert.equal(meta.status, "awaiting-approval");

  // Act: the person edits the story's state by hand, approving it with the marker, and runs again
  const state = join(meta.worktree, ".harness", "state.md");
  writeFileSync(state, readFileSync(state, "utf8").replace("plan-running", "plan-done"), "utf8");
  await headless(repo, story, []);

  // Assert: Implement and Review ran
  assert.equal(shape(story).status, "pr-open");
});

test("--approve on a story that is not at awaiting-approval is refused and sends nothing", async () => {
  // Arrange: a story that has been approved and run on to its PR
  const { repo, story } = setup();
  await headless(repo, story, []);
  await headless(repo, story, [], { approve: "S1" });
  const meta = frontmatter(readFileSync(story, "utf8"));
  assert.equal(meta.status, "pr-open");
  // A story that still names an agent (here a real session of this run), so only the status can refuse the approval
  const sessions = readdirSync(join(home, ".orchestrator")).filter((name) => name.startsWith("headless-sessions-"));
  const ids = sessions.flatMap((name) => (JSON.parse(readFileSync(join(home, ".orchestrator", name), "utf8")).sessions as { id: string; cwd: string }[]).filter((record) => record.cwd === meta.worktree).map((record) => record.id));
  assert.ok(ids.length > 0);
  writeFileSync(story, readFileSync(story, "utf8").replace(/^agent:.*\n/m, "").replace(/^status:/m, `agent: ${ids[0]}\nstatus:`), "utf8");
  assert.equal(frontmatter(readFileSync(story, "utf8")).agent, ids[0]);
  const state = join(meta.worktree, ".harness", "state.md");
  const before = readFileSync(state, "utf8");
  const logs = readdirSync(join(meta.worktree, ".harness", "logs")).length;

  // Act + Assert: approving again is an error naming the status
  await assert.rejects(headless(repo, story, [], { approve: "S1" }), /not waiting for plan approval \(status: pr-open\)/);

  // Assert: no agent was resumed with the approval
  assert.equal(readFileSync(state, "utf8"), before);
  assert.equal(readdirSync(join(meta.worktree, ".harness", "logs")).length, logs);
});

test("a run drives only its own repo: another repo an earlier run started is not ticked", async () => {
  // Arrange: repo A is planned and waits at the gate, then is approved by hand while no run is on it
  const a = setup();
  await headless(a.repo, a.story, []);
  const metaA = frontmatter(readFileSync(a.story, "utf8"));
  const stateA = join(metaA.worktree, ".harness", "state.md");
  writeFileSync(stateA, readFileSync(stateA, "utf8").replace("plan-running", "plan-done"), "utf8");
  const b = setup();

  // Act: a run on repo B
  await headless(b.repo, b.story, []);

  // Assert: B ran to its gate, and A's approved story was left alone
  assert.equal(shape(b.story).status, "awaiting-approval");
  assert.equal(shape(a.story).status, "awaiting-approval");
  assert.equal(readdirSync(join(metaA.worktree, ".harness", "logs")).filter((name) => name.startsWith("implement-")).length, 0);
});

test("the runner and the CLI host name no agent CLI: the table in agent-clis.ts is the only place", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const file of ["headless-runner.ts", "loop-host-cli.ts"]) {
    assert.doesNotMatch(readFileSync(join(here, file), "utf8"), /claude|codex|cursor|opencode/i, `${file} must not name an agent CLI`);
  }
  // The table does name them, so this check could fail.
  assert.match(readFileSync(join(here, "agent-clis.ts"), "utf8"), /claude/);
  assert.ok(Object.keys(AGENT_CLIS).length > 0);
});

test("parseLoopArgs reads every flag, and defaults the rest", () => {
  // Arrange and act: every flag at once, then none
  const all = parseLoopArgs(
    ["--repo", "sub", "--initiative", "alpha", "--agent", "claude", "--deep", "codex/gpt-5", "--fast", "cursor", "--approve", "s1", "--every", "5", "--until-idle", "--worktrees", "/tmp/wt"],
    "/base",
  );
  const none = parseLoopArgs([], "/base");

  // Assert
  assert.deepEqual(all, {
    repo: "/base/sub",
    initiative: "alpha",
    agent: "claude",
    deep: "codex/gpt-5",
    fast: "cursor",
    approve: "s1",
    every: 5,
    untilIdle: true,
    worktrees: "/tmp/wt",
    help: false,
  });
  assert.deepEqual(none, { repo: "/base", every: 30, untilIdle: false, help: false });
  assert.equal(parseLoopArgs(["--help"]).help, true);
});

test("parseLoopArgs refuses an unknown flag, a missing value and a bad --every", () => {
  assert.throws(() => parseLoopArgs(["--bogus"]), /Unknown flag --bogus/);
  assert.throws(() => parseLoopArgs(["--initiative"]), /--initiative needs a value/);
  assert.throws(() => parseLoopArgs(["--initiative", "--until-idle"]), /--initiative needs a value/);
  assert.throws(() => parseLoopArgs(["--every", "soon"]), /--every needs a number/);
  assert.throws(() => parseLoopArgs(["--every", "-3"]), /--every needs a number/);
});

test("--agent, --deep and --fast beat hosts.cli from the repo's pipeline file", () => {
  // Arrange: a repo whose pipeline file picks both roles
  const repo = mkdtempSync(join(tmpdir(), "headless-roles-"));
  mkdirSync(join(repo, ".orchestrator"), { recursive: true });
  writeFileSync(join(repo, ".orchestrator", "pipeline.json"), '{"hosts":{"cli":{"deep":"claude/opus","fast":"codex/gpt-5"}}}', "utf8");

  // Act and assert: no flags use the file; --fast beats one role; --agent beats both; --deep beats --agent
  assert.deepEqual(cliRoles(parseLoopArgs([], repo)), { deep: "claude/opus", fast: "codex/gpt-5" });
  assert.deepEqual(cliRoles(parseLoopArgs(["--fast", "opencode"], repo)), { deep: "claude/opus", fast: "opencode" });
  assert.deepEqual(cliRoles(parseLoopArgs(["--agent", "cursor"], repo)), { deep: "cursor", fast: "cursor" });
  assert.deepEqual(cliRoles(parseLoopArgs(["--agent", "cursor", "--deep", "codex"], repo)), { deep: "codex", fast: "cursor" });
});

test("`orchestrator loop --help` prints the usage and exits 0; an unknown flag exits non-zero with a message", () => {
  const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "orchestrator.mjs");
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: { ...process.env, HOME: home } });

  const help = run("loop", "--help");
  const bare = run();
  const bad = run("loop", "--bogus");

  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout.trim(), LOOP_USAGE);
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.stdout.trim(), LOOP_USAGE);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Unknown flag --bogus/);
});
