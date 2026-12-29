import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { stopPlanServer } from "./plan-server";
import type { AgentCreateConfig } from "../shared/agent-runner";
import type { LoopHost, StepAgentCreate } from "../shared/loop-host";
import type { RenderDebriefInput } from "./debrief-render";
import type { LearningReport } from "./learning-report";
import { debriefDir, debriefTargetFromLabels, hasDebriefPage, openDebrief, debriefTurnEnded, finishDebrief, labelsFor, resolveDebriefTarget, startDebrief } from "./debrief";

const made: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
after(() => {
  stopPlanServer();
  made.forEach((dir) => { rmSync(dir, { recursive: true, force: true }); });
});

const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

// A repo with one harness story and one factory slice, both pointing at a real worktree folder.
function fixture() {
  const repo = join(scratch("debrief-"), "orch");
  const worktree = scratch("debrief-wt-");
  const storyPath = join(repo, ".harness", "initiatives", "debrief", "phases", "2-v1", "stories", "01-s1.md");
  write(storyPath, `---\nid: S1\ntitle: On demand\nworktree: ${worktree}\nworkspace: ws-1\nbase: origin/main\njira: ABC-12\nbranch: s1-branch\n---\nBody\n`);
  const slicePath = join(repo, ".harness", "factory", "missions", "m1", "slices", "sl-3");
  write(join(slicePath, "state.md"), `---\nworktree: ${worktree}\nstory: ${storyPath}\n---\n`);
  write(join(repo, ".harness", "factory", "missions", "m1", "mission.md"), "---\nmanager: x\n---\nOutcome\n");
  return { repo, worktree, storyPath };
}

test("a story path under an initiative keys as <slug>-<id> and names its worktree, workspace and base", async () => {
  const { repo, worktree, storyPath } = fixture();
  const found = await resolveDebriefTarget({ path: storyPath }, async () => repo);
  assert.deepEqual(found, { ok: true, target: { repo: "orch", key: "debrief-S1", worktree, base: "origin/main", workspace: "ws-1", branch: "s1-branch", repoRoot: repo } });
});

test("a story outside an initiative keys as its ticket", async () => {
  const { repo, worktree } = fixture();
  const loose = join(repo, "notes", "story.md");
  write(loose, `---\nid: S9\nworktree: ${worktree}\njira: ABC-77\n---\n`);
  const found = await resolveDebriefTarget({ path: loose }, async () => repo);
  assert.equal(found.ok && found.target.key, "ABC-77");
  assert.equal(found.ok && found.target.base, "origin/main");
});

test("a factory slice keys as its id and takes the worktree from its state", async () => {
  const { repo, worktree } = fixture();
  const found = await resolveDebriefTarget({ slice: { mission: "m1", id: "sl-3" } }, async () => repo);
  assert.equal(found.ok && found.target.key, "sl-3");
  assert.equal(found.ok && found.target.worktree, worktree);
  assert.equal(found.ok && found.target.workspace, "ws-1");
});

test("a target whose worktree is not on disk is refused with a message", async () => {
  const { repo } = fixture();
  const gone = join(repo, "gone.md");
  write(gone, `---\nid: S2\nworktree: ${join(repo, "no-such-worktree")}\n---\n`);
  const found = await resolveDebriefTarget({ path: gone }, async () => repo);
  assert.equal(found.ok, false);
  assert.match(found.ok ? "" : found.error, /no worktree/i);
  const missing = await resolveDebriefTarget({ slice: { mission: "m1", id: "nope" } }, async () => repo);
  assert.equal(missing.ok, false);
});

test("the debrief folder is <home>/.orchestrator/debriefs/<repo>/<key>", () => {
  assert.equal(debriefDir("/h", "orch", "sl-3"), join("/h", ".orchestrator", "debriefs", "orch", "sl-3"));
  assert.equal(basename(debriefDir("/h", "orch", "k")), "k");
});

// ---- start ----

const config = { provider: "claude" } as unknown as AgentCreateConfig;

// A host that records the agent it starts and reports a session's status by id.
function fakeHost(statuses: Record<string, string> = {}) {
  const started: { workspaceId: string; input: StepAgentCreate }[] = [];
  let next = 0;
  const host = {
    startStepAgent: async (workspaceId: string, input: StepAgentCreate) => {
      started.push({ workspaceId, input });
      return { id: `agent-${++next}` };
    },
    refreshSession: async (id: string) => (id in statuses ? { id, status: statuses[id], labels: {} } : null),
    listWorkspaces: async () => [],
    adoptStoryWorkspace: async () => ({ id: "adopted", directory: "" }),
  } as unknown as LoopHost;
  return { host, started, statuses };
}

test("start gives the agent Review's config, the debrief prompt and labels that carry the target", async () => {
  const { repo, worktree, storyPath } = fixture();
  const home = scratch("debrief-home-");
  const { host, started } = fakeHost();
  const reviewed: string[] = [];
  const result = await startDebrief({ path: storyPath }, {
    host,
    home,
    readFactoryRoot: async () => repo,
    readConfig: async (cwd, root) => {
      reviewed.push(cwd, root);
      return config;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.agentId, "agent-1");
  assert.equal(result.url, pathToFileURL(join(home, ".orchestrator", "debriefs", "orch", "debrief-S1", "debrief.html")).href);
  assert.deepEqual(reviewed, [worktree, repo]);
  const [{ workspaceId, input }] = started;
  assert.equal(workspaceId, "ws-1");
  assert.equal(input.config, config);
  assert.match(input.prompt, /\.harness\/debrief\/notes\.json/);
  assert.match(input.prompt, /git diff origin\/main\.\.\.HEAD/);
  assert.equal(input.labels.kind, "debrief");
  assert.deepEqual(debriefTargetFromLabels(input.labels), { path: storyPath });
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".orchestrator", "debriefs", "orch", "debrief-S1", "running.json"), "utf8")), { agentId: "agent-1" });
  // The folder names its target, so a later sweep can map it back to its story.
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".orchestrator", "debriefs", "orch", "debrief-S1", "debrief.json"), "utf8")), { target: { path: storyPath } });
});

test("a second start is refused while the first agent runs and allowed once it has ended", async () => {
  const { repo, storyPath } = fixture();
  const home = scratch("debrief-home-");
  const { host, started, statuses } = fakeHost();
  const deps = { host, home, readFactoryRoot: async () => repo, readConfig: async () => config };
  assert.equal((await startDebrief({ path: storyPath }, deps)).ok, true);
  statuses["agent-1"] = "running";
  const refused = await startDebrief({ path: storyPath }, deps);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /already running/i);
  assert.equal(started.length, 1);
  statuses["agent-1"] = "idle";
  assert.equal((await startDebrief({ path: storyPath }, deps)).agentId, "agent-2");
});

test("start refuses a target with no worktree and starts nothing", async () => {
  const { repo } = fixture();
  const { host, started } = fakeHost();
  const result = await startDebrief({ path: join(repo, "missing.md") }, { host, home: scratch("debrief-home-"), readFactoryRoot: async () => repo, readConfig: async () => config });
  assert.equal(result.ok, false);
  assert.equal(started.length, 0);
});

// ---- finish ----

// The fixture's worktree becomes a git repo with one commit, so finish can read its head.
function commit(worktree: string) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, encoding: "utf8" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "first");
  return git("rev-parse", "HEAD").trim();
}

test("finish renders at the worktree's head into the debrief folder and returns the page url", async () => {
  const { repo, worktree, storyPath } = fixture();
  const head = commit(worktree);
  const home = scratch("debrief-home-");
  const dir = join(home, ".orchestrator", "debriefs", "orch", "debrief-S1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "running.json"), JSON.stringify({ agentId: "agent-1" }));
  const calls: unknown[] = [];
  const render = async (input: RenderDebriefInput) => {
    calls.push(input);
    return { file: join(input.outDir, "debrief.html"), problems: [] as string[] };
  };
  const result = await finishDebrief({ path: storyPath }, { render, home, readFactoryRoot: async () => repo });
  assert.deepEqual(calls, [{ worktree, base: "origin/main", head, notesFile: join(worktree, ".harness", "debrief", "notes.json"), outDir: dir }]);
  assert.deepEqual(result, { url: pathToFileURL(join(dir, "debrief.html")).href, problems: [] });
  assert.equal(existsSync(join(dir, "running.json")), false);
  // The head it rendered at is kept beside the target, for `debriefRead`.
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "debrief.json"), "utf8")), { target: { path: storyPath }, head });
});

test("finish passes the renderer's problems through, so bad notes still give a page", async () => {
  const { repo, worktree, storyPath } = fixture();
  commit(worktree);
  const render = async (input: RenderDebriefInput) => ({ file: join(input.outDir, "debrief.html"), problems: ["notes.json: file not found"] });
  const result = await finishDebrief({ path: storyPath }, { render, home: scratch("debrief-home-"), readFactoryRoot: async () => repo });
  assert.match(result.url ?? "", /debrief\.html$/);
  assert.deepEqual(result.problems, ["notes.json: file not found"]);
});

test("finish hands the learning report to the renderer, and a learning failure becomes a problem while the page still renders", async () => {
  const { repo, worktree, storyPath } = fixture();
  commit(worktree);
  const calls: RenderDebriefInput[] = [];
  const render = async (input: RenderDebriefInput) => {
    calls.push(input);
    return { file: join(input.outDir, "debrief.html"), problems: [] as string[] };
  };
  const report = { untracked: { count: 1, total: 1, all: true } } as LearningReport;
  const deps = { render, home: scratch("debrief-home-"), readFactoryRoot: async () => repo };

  // Act: a learning that works, then one that throws.
  await finishDebrief({ path: storyPath }, { ...deps, learning: async () => report });
  const failed = await finishDebrief({
    path: storyPath,
  }, {
    ...deps,
    learning: async () => {
      throw new Error("telemetry unreadable");
    },
  });

  // Assert
  assert.equal(calls[0]!.learned, report);
  assert.equal(calls[1]!.learned, null);
  assert.match(failed.url ?? "", /debrief\.html$/);
  assert.deepEqual(failed.problems, ["learning report: telemetry unreadable"]);
});

test("finish reports a render failure as a problem with no url", async () => {
  const { repo, worktree, storyPath } = fixture();
  commit(worktree);
  const render = async () => {
    throw new Error("outDir is inside the worktree");
  };
  const result = await finishDebrief({ path: storyPath }, { render, home: scratch("debrief-home-"), readFactoryRoot: async () => repo });
  assert.equal(result.url, null);
  assert.deepEqual(result.problems, ["outDir is inside the worktree"]);
});

test("the labels start gives an agent read back as the same target", () => {
  assert.deepEqual(debriefTargetFromLabels(labelsFor({ slice: { mission: "m1", id: "sl-3" } })), { slice: { mission: "m1", id: "sl-3" } });
  assert.equal(debriefTargetFromLabels({ kind: "loop" }), null);
});

test("a stray turn from an older agent leaves a newer agent's guard in place", async () => {
  const { repo, worktree, storyPath } = fixture();
  commit(worktree);
  const home = scratch("debrief-home-");
  const dir = join(home, ".orchestrator", "debriefs", "orch", "debrief-S1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "running.json"), JSON.stringify({ agentId: "agent-2" }));
  const render = async (input: RenderDebriefInput) => ({ file: join(input.outDir, "debrief.html"), problems: [] as string[] });
  const deps = { render, home, readFactoryRoot: async () => repo };
  // Act: the older agent ends a turn, then the newer one does.
  await finishDebrief({ path: storyPath }, deps, "agent-1");
  assert.equal(existsSync(join(dir, "running.json")), true);
  await finishDebrief({ path: storyPath }, deps, "agent-2");
  assert.equal(existsSync(join(dir, "running.json")), false);
});

test("two starts in flight at once start one agent", async () => {
  const { repo, storyPath } = fixture();
  const { host, started } = fakeHost();
  const slow = { ...host, startStepAgent: async (...args: Parameters<LoopHost["startStepAgent"]>) => {
    await new Promise((done) => setTimeout(done, 20));
    return host.startStepAgent(...args);
  } } as LoopHost;
  const deps = { host: slow, home: scratch("debrief-home-"), readFactoryRoot: async () => repo, readConfig: async () => config };
  const results = await Promise.all([startDebrief({ path: storyPath }, deps), startDebrief({ path: storyPath }, deps)]);
  assert.deepEqual(results.map((item) => item.ok).sort(), [false, true]);
  assert.match(results.find((item) => !item.ok)?.error ?? "", /already running/i);
  assert.equal(started.length, 1);
});

test("a story with no id keys by its file name, not undefined", async () => {
  const { repo, worktree } = fixture();
  const noId = join(repo, ".harness", "initiatives", "debrief", "phases", "2-v1", "stories", "05-loose.md");
  write(noId, `---\nworktree: ${worktree}\n---\n`);
  const inside = await resolveDebriefTarget({ path: noId }, async () => repo);
  assert.equal(inside.ok && inside.target.key, "debrief-05-loose");
  const outside = join(repo, "notes", "bare.md");
  write(outside, `---\nworktree: ${worktree}\n---\n`);
  assert.equal((await resolveDebriefTarget({ path: outside }, async () => repo)).ok && "bare", "bare");
  const loose = await resolveDebriefTarget({ path: outside }, async () => repo);
  assert.equal(loose.ok && loose.target.key, "bare");
});

test("the turn-end decision renders a debrief session and ignores any other", async () => {
  const { repo, worktree, storyPath } = fixture();
  const head = commit(worktree);
  const calls: RenderDebriefInput[] = [];
  const render = async (input: RenderDebriefInput) => {
    calls.push(input);
    return { file: join(input.outDir, "debrief.html"), problems: [] as string[] };
  };
  const deps = { render, home: scratch("debrief-home-"), readFactoryRoot: async () => repo };
  const done = await debriefTurnEnded({ id: "agent-1", labels: labelsFor({ path: storyPath }) }, deps);
  assert.match(done?.url ?? "", /debrief-S1\/debrief\.html$/);
  assert.equal(calls[0].head, head);
  assert.equal(await debriefTurnEnded({ id: "agent-9", labels: { kind: "loop" } }, deps), null);
  assert.equal(await debriefTurnEnded(null, deps), null);
  assert.equal(calls.length, 1);
});

// A rendered debrief for the fixture's story: its page and the record `debriefRead` needs.
function rendered() {
  const { repo, storyPath } = fixture();
  const home = scratch("debrief-home-");
  const dir = debriefDir(home, "orch", "debrief-S1");
  write(join(dir, "debrief.html"), "<html><body>read me</body></html>");
  write(join(dir, "debrief.json"), JSON.stringify({ target: { path: storyPath }, head: "abc1234" }));
  return { home, dir, repo, storyPath, deps: { home, readFactoryRoot: async () => repo } };
}

const filesIn = (dir: string) => readdirSync(dir).sort().map((name) => `${name}:${readFileSync(join(dir, name), "utf8")}`);

test("a story can't be opened before a render, and gets an http URL after one", async () => {
  const { storyPath, deps, home } = rendered();
  const fresh = { home: scratch("debrief-empty-"), readFactoryRoot: deps.readFactoryRoot };

  const missing = await openDebrief({ path: storyPath }, fresh);
  const opened = await openDebrief({ path: storyPath }, deps);

  assert.equal(missing.ok, false);
  assert.equal(missing.url, null);
  assert.match(missing.error ?? "", /debrief/i);
  assert.equal(opened.ok, true);
  assert.match(opened.url ?? "", /^http:\/\/127\.0\.0\.1:\d+\/debrief\/[a-f0-9]{48}\/$/);
  assert.equal(hasDebriefPage(home, storyPath), true);
  assert.equal(hasDebriefPage(fresh.home, storyPath), false);
});

test("posting done on the opened page appends one understanding line, twice still one, and changes nothing else", async () => {
  const { home, dir, storyPath, deps } = rendered();
  const opened = await openDebrief({ path: storyPath }, deps);
  const folder = filesIn(dir);

  const first = await fetch(`${opened.url}done`, { method: "POST" });
  const second = await fetch(`${opened.url}done`, { method: "POST" });

  const lines = readFileSync(join(home, ".orchestrator", "understanding", "orch", "debriefs.md"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("- debrief-S1 abc1234 "));
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(lines.length, 1);
  assert.deepEqual(filesIn(dir), folder);
});

test("posting done on a page whose record has no head is 409 and writes nothing", async () => {
  const { home, dir, storyPath, deps } = rendered();
  write(join(dir, "debrief.json"), JSON.stringify({ target: { path: storyPath } }));
  const opened = await openDebrief({ path: storyPath }, deps);

  const res = await fetch(`${opened.url}done`, { method: "POST" });

  assert.equal(res.status, 409);
  assert.equal(existsSync(join(home, ".orchestrator", "understanding")), false);
});
