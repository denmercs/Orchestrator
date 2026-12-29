import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildRepoPicker, createRepoResolver, mainRepoOf, pathKey, type PickerAgent } from "./repo-picker";

const cleanups: (() => void)[] = [];
after(() => cleanups.forEach((clean) => { clean(); }));

const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

// A git repo with one commit; with `initiatives`, it also holds `.harness/initiatives/demo`.
function repo(prefix: string, initiatives = false) {
  const root = temp(prefix);
  git(root, "init", "-q");
  writeFileSync(join(root, "README.md"), "hi\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  if (initiatives) mkdirSync(join(root, ".harness", "initiatives", "demo"), { recursive: true });
  return root;
}

// A linked worktree of `root`, the way Paseo places agents (`.paseo/worktrees/<id>/<name>`), outside the repo.
function worktree(root: string) {
  const dir = join(temp("picker-paseo-"), "worktrees", "abc123", "brave-fox");
  mkdirSync(join(dir, ".."), { recursive: true });
  git(root, "worktree", "add", "-q", "-b", `wt-${Math.random().toString(36).slice(2)}`, dir);
  return dir;
}

const agent = (cwd: string, status: string, lastActivityAt: string): PickerAgent => ({ cwd, status, lastActivityAt, archivedAt: null });

test("a Paseo project with no .harness is listed, flagged as having no initiatives, not filtered out", async () => {
  // Arrange: one repo with initiatives, one without any .harness folder.
  const withPlans = repo("picker-plans-", true);
  const bare = repo("picker-bare-");

  // Act
  const picker = await buildRepoPicker({ roots: [withPlans, bare], agents: [], resolveRepo: createRepoResolver(), current: withPlans });

  // Assert: both listed; only the one with initiatives says so.
  assert.deepEqual(
    picker.repos.map((r) => [r.root, r.hasInitiatives, r.active]).sort(),
    [[withPlans, true, false], [bare, false, false]].sort(),
  );
});

test("an agent whose cwd is a worktree counts for its main repo, and the worktree is not listed", async () => {
  // Arrange: the agent runs in a linked worktree of `main`, in a subfolder.
  const main = repo("picker-main-");
  const tree = worktree(main);
  mkdirSync(join(tree, "src"));

  // Act
  const picker = await buildRepoPicker({
    roots: [main],
    agents: [agent(join(tree, "src"), "running", "2026-12-11T10:00:00.000Z")],
    resolveRepo: createRepoResolver(),
  });

  // Assert: one entry, the main repo, active with one agent.
  assert.equal(picker.repos.length, 1);
  assert.equal(picker.repos[0].root, main);
  assert.equal(picker.repos[0].active, true);
  assert.equal(picker.repos[0].agents, 1);
  assert.equal(picker.repos.some((r) => pathKey(r.root) === pathKey(tree)), false);
});

test("mainRepoOf maps a worktree and the main checkout to the same root, and skips a folder outside git", async () => {
  const main = repo("picker-map-");
  const tree = worktree(main);
  assert.equal(pathKey((await mainRepoOf(tree))!), pathKey(main));
  assert.equal(pathKey((await mainRepoOf(main))!), pathKey(main));
  assert.equal(await mainRepoOf(temp("picker-nogit-")), null);
  // A git failure (or a bare repo's common dir) is skipped, not thrown.
  assert.equal(await mainRepoOf(main, async () => { throw new Error("boom"); }), null);
  assert.equal(await mainRepoOf(main, async () => "/srv/bare.git"), null);
});

test("the resolver runs git once per cwd until the cache expires, and skips a cwd that is gone", async () => {
  let calls = 0;
  let now = 0;
  const cwd = temp("picker-cache-");
  const resolveRepo = createRepoResolver({ commonDir: async () => {
    calls++;
    return join(cwd, ".git");
  }, ttlMs: 1000, now: () => now });

  await resolveRepo(cwd);
  await resolveRepo(cwd);
  assert.equal(calls, 1, "the second ask is cached");
  now = 2000;
  await resolveRepo(cwd);
  assert.equal(calls, 2, "an expired entry asks again");
  assert.equal(await resolveRepo(join(cwd, "removed-worktree")), null);
  assert.equal(calls, 2, "a missing cwd never runs git");
});

test("active repos sort first; the default is the repo with the newest agent activity", async () => {
  // Arrange: quiet has the newest activity but no running agent; busy has two running agents; idle has none.
  const roots = { busy: "/r/busy", quiet: "/r/quiet", idle: "/r/idle", none: "/r/none" };
  const of: Record<string, string> = { "/w/busy-1": roots.busy, "/w/busy-2": roots.busy, "/w/quiet": roots.quiet, "/w/stray": "/elsewhere", "/w/closed": roots.none };
  const resolveRepo = async (cwd: string) => of[cwd] ?? null;

  // Act
  const picker = await buildRepoPicker({
    roots: [roots.none, roots.idle, roots.quiet, roots.busy],
    agents: [
      agent("/w/busy-1", "running", "2026-12-11T09:00:00.000Z"),
      agent("/w/busy-2", "initializing", "2026-12-11T09:30:00.000Z"),
      agent("/w/quiet", "idle", "2026-12-11T11:00:00.000Z"),
      agent("/w/stray", "running", "2026-12-11T12:00:00.000Z"),
      agent("/w/closed", "closed", "2026-12-11T12:30:00.000Z"),
      agent("/w/unknown", "running", "2026-12-11T13:00:00.000Z"),
    ],
    resolveRepo,
    current: roots.idle,
  });

  // Assert: busy (active) first, then the rest by newest activity, then by name; closed and unlisted agents count for nothing.
  assert.deepEqual(picker.repos.map((r) => [r.name, r.active, r.agents]), [["busy", true, 2], ["quiet", false, 0], ["idle", false, 0], ["none", false, 0]]);
  assert.equal(picker.repos[0].lastActivityAt, "2026-12-11T09:30:00.000Z");
  assert.equal(picker.defaultRepo, roots.quiet);
});

test("with no agent activity the default falls back to the current repo, then the first entry", async () => {
  const resolveRepo = async () => null;
  assert.equal((await buildRepoPicker({ roots: ["/r/a", "/r/b"], agents: [], resolveRepo, current: "/r/b" })).defaultRepo, "/r/b");
  assert.equal((await buildRepoPicker({ roots: ["/r/b", "/r/a"], agents: [], resolveRepo, current: "/r/other" })).defaultRepo, "/r/a");
  assert.equal((await buildRepoPicker({ roots: [], agents: [], resolveRepo })).defaultRepo, null);
});

test("the same root spelled two ways is listed once", async () => {
  const root = temp("picker-dup-");
  const picker = await buildRepoPicker({ roots: [root, `${root}/`], agents: [], resolveRepo: async () => null });
  assert.equal(picker.repos.length, 1);
});

test("each listed repo carries the compatibility view the lookup gives for its root, and null without a lookup", async () => {
  // Arrange
  const scored = repo("picker-scored-");
  const unscored = repo("picker-unscored-");
  const view = { score: 72, commit: "abc1234", failing: [{ label: "Has tests", fix: "Add a test command" }] };
  const compat = (root: string) => (root === scored ? view : null);

  // Act
  const withLookup = await buildRepoPicker({ roots: [scored, unscored], agents: [], resolveRepo: createRepoResolver(), compat });
  const without = await buildRepoPicker({ roots: [scored, unscored], agents: [], resolveRepo: createRepoResolver() });

  // Assert
  const byRoot = (picker: typeof withLookup) => Object.fromEntries(picker.repos.map((r) => [r.root, r.compat]));
  assert.deepEqual(byRoot(withLookup), { [scored]: view, [unscored]: null });
  assert.deepEqual(byRoot(without), { [scored]: null, [unscored]: null });
});
