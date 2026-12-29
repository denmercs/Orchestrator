import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { LoopTurnEnded } from "../shared/loop-host";
import type { AgentCli } from "./agent-clis";
import { cliLoopHost, type CliLoopHostOptions } from "./loop-host-cli";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

// A temp repo with one commit on main, and a host whose worktrees go to a temp folder.
function setup() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "loop-host-cli-")));
  const repoRoot = path.join(root, "myrepo");
  execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);
  git(repoRoot, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  const worktreesDir = path.join(root, "worktrees");
  const { host } = cliLoopHost({ roles: {}, sessionsFile: path.join(root, "sessions.json"), worktreesDir });
  return { repoRoot, worktreesDir, host };
}

const input = (repoRoot: string, branchName = "story-s1") => ({
  title: "S1",
  repoRoot,
  baseBranch: "main",
  branchName,
  worktreeSlug: "s1",
});

test("createStoryWorkspace makes a real worktree on a new branch, listWorkspaces shows it, archiveStoryWorkspace removes it", async () => {
  // Arrange
  const { repoRoot, worktreesDir, host } = setup();
  const folder = path.join(worktreesDir, "myrepo", "s1");

  // Act: create
  const created = await host.createStoryWorkspace(input(repoRoot));

  // Assert: the id is the folder, the folder is a checkout of the new branch
  assert.deepEqual(created, { id: folder, directory: folder });
  assert.equal(git(folder, "rev-parse", "--abbrev-ref", "HEAD"), "story-s1");
  assert.deepEqual(await host.listWorkspaces(), [
    { id: folder, directory: folder, projectRootPath: repoRoot, busy: false },
  ]);
  assert.deepEqual(await host.refreshStoryWorkspace(folder), { directory: folder });
  assert.deepEqual(await host.adoptStoryWorkspace({ title: "x", directory: folder }), { id: folder, directory: folder });

  // Act: archive
  await host.archiveStoryWorkspace(folder);

  // Assert: gone from disk and from the list
  assert.equal(existsSync(folder), false);
  assert.deepEqual(await host.listWorkspaces(), []);
});

test("an adopted worktree is listed with its own repo as the project, and archive removes it from that repo", async () => {
  // Arrange: a worktree made outside this host (as a previous run or by hand), and a host that has never seen it
  const { repoRoot, worktreesDir, host } = setup();
  const folder = path.join(worktreesDir, "myrepo", "adopted");
  git(repoRoot, "worktree", "add", "-q", "-b", "story-adopted", folder, "main");

  // Act
  await host.adoptStoryWorkspace({ title: "x", directory: folder });

  // Assert: listed, busy false, project root is the repo and not the worktree
  assert.deepEqual(await host.listWorkspaces(), [{ id: folder, directory: folder, projectRootPath: repoRoot, busy: false }]);

  // Act: archive
  await host.archiveStoryWorkspace(folder);

  // Assert: removed on disk and from the repo's worktree list
  assert.equal(existsSync(folder), false);
  assert.doesNotMatch(git(repoRoot, "worktree", "list"), /adopted/);
  assert.deepEqual(await host.listWorkspaces(), []);
});

test("createStoryWorkspace reuses a branch that already exists, and archive leaves a dirty tree alone", async () => {
  // Arrange: the branch exists already
  const { repoRoot, worktreesDir, host } = setup();
  git(repoRoot, "branch", "story-s1");
  const folder = path.join(worktreesDir, "myrepo", "s1");

  // Act
  await host.createStoryWorkspace(input(repoRoot));

  // Assert: checked out on the existing branch
  assert.equal(git(folder, "rev-parse", "--abbrev-ref", "HEAD"), "story-s1");

  // A dirty tree (untracked file) survives archive, and archive does not throw
  execFileSync("touch", [path.join(folder, "wip.txt")]);
  await host.archiveStoryWorkspace(folder);
  assert.equal(existsSync(folder), true);
});

test("the trivial reads answer empty", async () => {
  const { host } = setup();
  assert.deepEqual(await host.listProjects(), []);
  assert.deepEqual(await host.timelineTail("a", { limit: 5 }), { entries: [], error: null });
  assert.deepEqual(await host.readPlanUsage(), { providers: null, error: null });
  assert.deepEqual(await host.readRunnerProfiles(), {});
});

// Step runs: every CLI id runs the fake CLI through an injected table.
const fake = path.resolve("test-support/fake-agent-cli.mjs");
const fakeRow: AgentCli = { command: process.execPath, args: [fake], mode: [], modelFlag: "--model" };
const fakeTable = { claude: fakeRow, codex: fakeRow, cursor: fakeRow, opencode: fakeRow };

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function stepSetup(extra: Partial<CliLoopHostOptions> = {}) {
  const { repoRoot, worktreesDir } = setup();
  const sessionsFile = path.join(path.dirname(worktreesDir), "sessions.json");
  const make = () => cliLoopHost({ roles: {}, sessionsFile, worktreesDir, clis: fakeTable, ...extra });
  const cli = make();
  const workspace = await cli.host.createStoryWorkspace(input(repoRoot));
  return { cli, make, workspace, repoRoot, sessionsFile };
}

const stepInput = (prompt: string, step = "plan", provider = "claude/opus") => ({
  title: `S1 ${step}`,
  config: { provider },
  prompt,
  labels: { "loop-step": step },
});

const pollUntilEnded = (cli: { poll(): LoopTurnEnded[] }) => {
  const ended: LoopTurnEnded[] = [];
  return until(
    () => {
      ended.push(...cli.poll());
      return ended;
    },
    (list) => list.length > 0,
  );
};

test("a step runs as a child: running with an active turn, a busy workspace and nothing to poll yet", async () => {
  // Arrange
  const { cli, workspace } = await stepSetup();

  // Act
  const { id } = await cli.host.startStepAgent(workspace.id, stepInput("WRITE out.txt SLOW"));

  // Assert: live child -> running, turn active, workspace busy
  const running = await cli.host.refreshSession(id);
  assert.equal(running?.status, "running");
  assert.ok(running?.activeTurn);
  assert.equal(running?.cwd, workspace.directory);
  assert.deepEqual(running?.labels, { "loop-step": "plan" });
  assert.equal(cli.running(), 1);
  assert.equal((await cli.host.listWorkspaces())[0].busy, true);
  assert.deepEqual(cli.poll(), []);
  await until(() => existsSync(path.join(workspace.directory, "out.txt")), Boolean);
});

test("a clean exit gives idle and one completed LoopTurnEnded; the output lands in the step log", async () => {
  // Arrange
  const { cli, workspace } = await stepSetup();

  // Act
  const { id } = await cli.host.startStepAgent(workspace.id, stepInput("WRITE out.txt"));
  const ended = await pollUntilEnded(cli);

  // Assert
  assert.deepEqual(ended, [{ agentId: id, outcome: { kind: "completed" } }]);
  const session = await cli.host.refreshSession(id);
  assert.equal(session?.status, "idle");
  assert.equal(session?.activeTurn ?? null, null);
  assert.equal(cli.running(), 0);
  assert.deepEqual(cli.poll(), [], "each exit is reported once");
  assert.equal(existsSync(path.join(workspace.directory, "out.txt")), true);
  const logs = path.join(workspace.directory, ".harness", "logs");
  assert.deepEqual(readdirSync(logs), ["plan-1.log"]);
  assert.match(readFileSync(path.join(logs, "plan-1.log"), "utf8"), /argv: \[.*"--model","opus".*\]/);
});

test("a non-zero exit gives error with the stderr tail as lastError, and a failed LoopTurnEnded", async () => {
  // Arrange
  const { cli, workspace } = await stepSetup();

  // Act
  const { id } = await cli.host.startStepAgent(workspace.id, stepInput("FAIL please"));
  const ended = await pollUntilEnded(cli);

  // Assert
  assert.deepEqual(ended, [{ agentId: id, outcome: { kind: "failed", message: "boom" } }]);
  const session = await cli.host.refreshSession(id);
  assert.equal(session?.status, "error");
  assert.equal(session?.lastError, "boom");
  assert.deepEqual((await cli.host.listStepAgents()).map((s) => s.id), [id]);
  assert.equal(await cli.host.refreshSession("nope"), null);
});

test("roles pick the CLI and model by loop-step tier; with no role the config provider is read as cli/model", async () => {
  // Arrange: deep -> claude/opus, fast -> codex (no model); table rows differ only in the marker they pass
  const mark = (name: string): AgentCli => ({ ...fakeRow, args: [fake, `--cli=${name}`] });
  const clis = { claude: mark("claude"), codex: mark("codex"), cursor: mark("cursor"), opencode: mark("opencode") };
  const { cli, workspace } = await stepSetup({ roles: { deep: "claude/opus", fast: "codex" }, clis });
  const logOf = (step: string, n: number) =>
    readFileSync(path.join(workspace.directory, ".harness", "logs", `${step}-${n}.log`), "utf8");

  // Act
  const plan = await cli.host.startStepAgent(workspace.id, stepInput("p", "plan", "cursor/ignored"));
  const implement = await cli.host.startStepAgent(workspace.id, stepInput("i", "implement", "cursor/ignored"));
  const review = await cli.host.startStepAgent(workspace.id, stepInput("r", "review", "cursor/ignored"));
  await until(() => cli.running(), (n) => n === 0);

  // Assert: roles win over the config
  assert.match(logOf("plan", 1), /--cli=claude.*--model.*opus/);
  assert.match(logOf("implement", 1), /--cli=codex/);
  assert.doesNotMatch(logOf("implement", 1), /--model/);
  assert.match(logOf("review", 1), /--cli=claude.*--model.*opus/);
  assert.equal(new Set([plan.id, implement.id, review.id]).size, 3);

  // No roles: the config provider decides
  const bare = await stepSetup({ clis });
  const started = await bare.cli.host.startStepAgent(bare.workspace.id, stepInput("p", "plan", "opencode/some-model"));
  await pollUntilEnded(bare.cli);
  assert.match(
    readFileSync(path.join(bare.workspace.directory, ".harness", "logs", "plan-1.log"), "utf8"),
    /--cli=opencode.*--model.*some-model/,
  );
  assert.ok(started.id);
});

test("session records survive a new host instance: a run that was running becomes closed, finished ones keep their status", async () => {
  // Arrange: one session still running, one finished
  const { cli, make, workspace, repoRoot, sessionsFile } = await stepSetup();
  const done = await cli.host.startStepAgent(workspace.id, stepInput("quick", "plan"));
  await pollUntilEnded(cli);
  const slow = await cli.host.startStepAgent(workspace.id, stepInput("SLOW", "implement"));
  assert.equal(JSON.parse(readFileSync(sessionsFile, "utf8")).sessions.length, 2);

  // Act: a new host instance reads the same file (the old child is not its own)
  const next = make();

  // Assert
  assert.equal((await next.host.refreshSession(done.id))?.status, "idle");
  const closed = await next.host.refreshSession(slow.id);
  assert.equal(closed?.status, "closed");
  assert.deepEqual(closed?.labels, { "loop-step": "implement" });
  assert.equal((await next.host.listStepAgents()).length, 2);
  // the worktree is known again, and idle
  assert.deepEqual(await next.host.listWorkspaces(), [
    { id: workspace.id, directory: workspace.directory, projectRootPath: repoRoot, busy: false },
  ]);
  assert.deepEqual(next.poll(), []);
});

// Send/nudge: claude-style rows resume the session, rows with no resume start a fresh run that says where to carry on from.
const resumeRow: AgentCli = { ...fakeRow, resume: { first: "--session-id", next: "--resume" } };
const resumeTable = { claude: resumeRow, codex: fakeRow, cursor: fakeRow, opencode: fakeRow };
const stepLog = (workspace: { directory: string }, name: string) =>
  path.join(workspace.directory, ".harness", "logs", name);

test("sendToStep to an ended session with a resume row starts a --resume run on the same session id", async () => {
  // Arrange: a finished claude-style step
  const { cli, workspace } = await stepSetup({ clis: resumeTable });
  const { id } = await cli.host.startStepAgent(workspace.id, stepInput("first", "plan", "claude/opus"));
  await pollUntilEnded(cli);
  assert.match(readFileSync(stepLog(workspace, "plan-1.log"), "utf8"), new RegExp(`"--session-id","${id}"`));

  // Act
  await cli.host.sendToStep(id, "please add tests");
  assert.equal((await cli.host.refreshSession(id))?.status, "running");
  const ended = await pollUntilEnded(cli);

  // Assert: a second log, resumed, with the text as the prompt
  assert.deepEqual(ended, [{ agentId: id, outcome: { kind: "completed" } }]);
  const log = readFileSync(stepLog(workspace, "plan-2.log"), "utf8");
  assert.match(log, new RegExp(`"--resume","${id}","please add tests"\\]`));
  assert.equal((await cli.host.refreshSession(id))?.status, "idle");
});

test("sendToStep to an ended session with no resume starts a fresh run whose prompt has the text and the resume line", async () => {
  // Arrange
  const { cli, workspace } = await stepSetup({ clis: resumeTable });
  const { id } = await cli.host.startStepAgent(workspace.id, stepInput("first", "implement", "codex"));
  await pollUntilEnded(cli);

  // Act
  await cli.host.sendToStep(id, "fix the typo");
  await pollUntilEnded(cli);

  // Assert
  const log = readFileSync(stepLog(workspace, "implement-2.log"), "utf8");
  assert.doesNotMatch(log, /--resume|--session-id/);
  assert.match(log, /fix the typo/);
  assert.match(log, /Resume from `\.harness\/state\.md`/);
});

test("sendToStep to a running session queues the text and starts it when the child exits", async () => {
  // Arrange: a slow child still running
  const { cli, workspace } = await stepSetup({ clis: resumeTable });
  const { id } = await cli.host.startStepAgent(workspace.id, stepInput("SLOW", "plan", "claude/opus"));

  // Act
  await cli.host.sendToStep(id, "queued note");

  // Assert: nothing started yet, one child
  assert.equal(existsSync(stepLog(workspace, "plan-2.log")), false);
  assert.equal(cli.running(), 1);

  // The first run ends, then the queued run starts, resumed, and ends: two turn ends in all
  const ended: LoopTurnEnded[] = [];
  await until(
    () => {
      ended.push(...cli.poll());
      return ended.length;
    },
    (n) => n === 2,
  );
  assert.match(readFileSync(stepLog(workspace, "plan-2.log"), "utf8"), new RegExp(`"--resume","${id}","queued note"\\]`));
  assert.equal(cli.running(), 0);
  assert.equal((await cli.host.refreshSession(id))?.status, "idle");
});

test("sendToStep to an unknown agent id rejects with a clear error", async () => {
  const { cli } = await stepSetup();
  await assert.rejects(() => cli.host.sendToStep("nope", "hi"), /Unknown agent "nope"/);
});
