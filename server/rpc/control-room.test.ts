import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { BoardView } from "../../shared/control-room";
import { compatFile } from "../compat-score";
import { registerControlRoom } from "./control-room";
import { createHandles, createVoiceOut, type RpcDeps } from "./deps";

// The Control Room's repo dropdown through the real wiring: Paseo's projects and agents in, GET api/board out.

const madeDirs: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
};
after(() => madeDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

function repo(prefix: string) {
  const root = scratch(prefix);
  git(root, "init", "-q");
  writeFileSync(join(root, "README.md"), "hi\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  return root;
}

function deps(state: string, paseo: unknown): RpcDeps {
  return {
    readPipelineValues: async () => null,
    readPipeline: async () => null,
    readAgentConfig: async () => ({}) as never,
    boardSettings: { read: async () => ({ status: "ready", values: {} }) as never, subscribe: () => () => undefined } as never,
    handles: createHandles(),
    voiceOut: createVoiceOut(),
    voiceSetting: { read: async () => ({ status: "loading" }) as never, subscribe: () => () => undefined } as never,
    voice: {},
    connection: { rememberPaseo: () => undefined, paseo: () => paseo, connected: async () => true } as never,
    contextWatch: {} as never,
    readPolicy: async () => ({}) as never,
    readLoopSetting: async () => ({ parallel: 1 }) as never,
    readRunnerProfileId: async () => "",
    loop: { rememberPaseo: () => undefined } as never,
    pulseSettings: { read: async () => ({ status: "ready", values: { autoSchedule: false } }) as never, subscribe: () => () => undefined } as never,
    readInitials: async () => "",
    readHarness: async () => ({ repo: "", epic: "" }),
    readLoopConfig: async () => ({ holdFrom: null, holdUntil: null }) as never,
    readCost: { cap: () => 10, rows: () => [] } as never,
    controlRoom: {
      roomFile: join(state, "control-room.json"),
      activityFile: join(state, "activity.jsonl"),
      port: 0,
      initiativeLoopsFile: join(state, "initiative-loops.json"),
      // Never score a real repo into the real home: a temp store and a run that fails.
      compat: { dir: join(state, "compat"), run: async () => { throw new Error("no real scoring in tests"); } },
    },
    readLoopStepAgentConfig: async () => ({ provider: "claude/plan", modeId: "auto" }) as never,
    initiativeLoop: {} as never,
    loopTrees: {} as never,
    testHooks: {},
  };
}

test("the board lists every Paseo project, attributes a worktree agent to its repo, and Plan an initiative starts the architect", async () => {
  // Arrange: `planned` has initiatives and no agents; `empty` has no .harness and one running agent in a worktree.
  const planned = repo("cr-planned-");
  mkdirSync(join(planned, ".harness", "initiatives", "demo", "phases"), { recursive: true });
  writeFileSync(join(planned, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: off\n---\n# Initiative: Demo\n");
  const empty = repo("cr-empty-");
  const tree = join(scratch("cr-paseo-"), "worktrees", "id1", "calm-owl");
  git(empty, "worktree", "add", "-q", "-b", "agent-branch", tree);
  const created: { cwd?: string; labels?: Record<string, string> }[] = [];
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectRootPath: planned }, { projectRootPath: empty }] }) },
    agents: {
      list: async () => ({ entries: [{ agent: { id: "a1", cwd: tree, status: "running", lastActivityAt: new Date().toISOString(), labels: {} } }] }),
      create: async (options: { cwd: string; labels: Record<string, string> }) => (created.push(options), { id: "architect-1" }),
    },
    workspaces: { ref: () => ({ agents: { create: async () => ({ id: "unused" }) } }) },
  };
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = { handle: (rpc: { name: string }, h: never) => void handlers.set(rpc.name, h) } as unknown as PluginServerContext;
  const { stop } = registerControlRoom(server, deps(scratch("cr-state-"), paseo));
  try {
    const badge = (await handlers.get("orchestration.control.badge")!({}, { paseo })) as { url: string };
    const base = badge.url.replace(/\/?$/, "/");
    const host = new URL(badge.url).host;

    // Act: read the board.
    const board = (await (await fetch(`${base}api/board`, { headers: { Host: host } })).json()) as BoardView;

    // Assert: both repos listed, the empty one flagged and active first (the default); no worktree entry.
    const picker = board.picker!;
    assert.deepEqual(picker.repos.map((r) => [r.root, r.hasInitiatives, r.active, r.agents]), [[empty, false, true, 1], [planned, true, false, 0]]);
    assert.equal(picker.defaultRepo, empty);
    assert.equal(picker.repos.some((r) => r.root === tree), false);
    // The board itself still walks only repos with initiatives.
    assert.deepEqual(board.initiatives.map((i) => i.repo), [planned]);

    // Act: Plan an initiative in an unlisted folder, then in the empty repo.
    const post = (body: object) =>
      fetch(`${base}api/plan-initiative`, { method: "POST", headers: { Host: host, Origin: `http://${host}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const refused = await (await post({ repo: scratch("cr-stranger-"), title: "Nope" })).json();
    const started = await (await post({ repo: empty, title: "Ship search", phase: "Index" })).json();

    // Assert: the stranger is refused; the empty repo gets the initiative, its first phase and an architect agent.
    assert.equal(refused.ok, false);
    assert.match(refused.error, /not listed/);
    assert.deepEqual(started, { ok: true, error: null, epic: ".harness/initiatives/ship-search/phases/1-index", agentId: "architect-1" });
    assert.ok(existsSync(join(empty, ".harness", "initiatives", "ship-search", "initiative.md")));
    assert.equal(created[0].labels?.kind, "phase-architect");
    assert.equal(created[0].cwd, empty);
  } finally {
    stop();
  }
});

test("api/targets answers a listed repo through the deps' targets read and refuses an unlisted one", async () => {
  // Arrange: one listed repo; the targets read records what it was asked.
  const listed = repo("cr-targets-");
  const stranger = scratch("cr-targets-stranger-");
  const asked: string[] = [];
  const metric = { target: 1, actual: 2, breach: null };
  const view = { cost: metric, cycleMinutes: metric, errorRate: metric, stuckRate: metric, completion: metric };
  const base = deps(scratch("cr-targets-state-"), { projects: { list: async () => ({ projects: [] }) }, agents: { list: async () => ({ entries: [] }) } });
  const rpcDeps: RpcDeps = { ...base, controlRoom: { ...base.controlRoom, repos: async () => [listed], targets: async (r) => (asked.push(r), view) } };
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = { handle: (rpc: { name: string }, h: never) => void handlers.set(rpc.name, h) } as unknown as PluginServerContext;
  const { stop } = registerControlRoom(server, rpcDeps);
  try {
    const badge = (await handlers.get("orchestration.control.badge")!({}, { paseo: {} })) as { url: string };
    const root = badge.url.replace(/\/?$/, "/");
    const host = new URL(badge.url).host;
    const get = (r: string) => fetch(`${root}api/targets?repo=${encodeURIComponent(r)}`, { headers: { Host: host } });

    // Act
    const ok = await get(listed);
    const refused = await get(stranger);

    // Assert: the listed repo is read; the stranger is a 404 and never reaches the read.
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), view);
    assert.equal(refused.status, 404);
    assert.deepEqual(asked, [listed]);
  } finally {
    stop();
  }
});

test("the board carries a listed repo's stored compat score, and recheck-compat refuses a repo the Control Room does not list", async () => {
  // Arrange: one listed repo with a stored score file in the temp compat dir; a stranger that is not listed.
  const listed = repo("cr-compat-");
  const stranger = scratch("cr-compat-stranger-");
  const state = scratch("cr-compat-state-");
  const compatDir = join(state, "compat");
  mkdirSync(compatDir, { recursive: true });
  const check = { id: "tests", label: "Has tests", weight: 5, fix: "Add a test command", pass: false };
  writeFileSync(compatFile(compatDir, listed), JSON.stringify({ root: listed, scoredAt: "2026-01-01T00:00:00Z", commit: "abcdef1234567", score: 42, checks: [check] }));
  const ran: string[] = [];
  const base = deps(state, { projects: { list: async () => ({ projects: [] }) }, agents: { list: async () => ({ entries: [] }) } });
  const rpcDeps: RpcDeps = { ...base, controlRoom: { ...base.controlRoom, repos: async () => [listed], compat: { dir: compatDir, run: async (r) => (ran.push(r), Promise.reject(new Error("run failed"))) } } };
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = { handle: (rpc: { name: string }, h: never) => void handlers.set(rpc.name, h) } as unknown as PluginServerContext;
  const { stop } = registerControlRoom(server, rpcDeps);
  try {
    const badge = (await handlers.get("orchestration.control.badge")!({}, { paseo: {} })) as { url: string };
    const root = badge.url.replace(/\/?$/, "/");
    const host = new URL(badge.url).host;
    const post = (repoPath: string) =>
      fetch(`${root}api/act/recheck-compat`, { method: "POST", headers: { Host: host, Origin: `http://${host}`, "content-type": "application/json" }, body: JSON.stringify({ action: "recheck-compat", repo: repoPath }) });

    // Act
    const board = (await (await fetch(`${root}api/board`, { headers: { Host: host } })).json()) as BoardView;
    const refused = await (await post(stranger)).json();

    // Assert: the stored score and its top failing check ride on the repo's option; the stranger is refused and never scored.
    assert.deepEqual(board.picker!.repos.find((r) => r.root === listed)!.compat, { score: 42, commit: "abcdef1234567", failing: [{ label: "Has tests", fix: "Add a test command" }] });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /not listed/);
    assert.deepEqual(ran, []);

    // Act: a listed repo whose run fails.
    const failed = await (await post(listed)).json();

    // Assert: the failure is a refusal, after the run was tried.
    assert.equal(failed.ok, false);
    assert.deepEqual(ran, [listed]);
  } finally {
    stop();
  }
});
