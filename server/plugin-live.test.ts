import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkoutStatus, fetchPlugin, gitOrigin, liveStatus, pluginPort, pluginStamp, pullPlugin, pullRefusal, readLoadedRevision, storyLive } from "./plugin-live";

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

export function tempDir(prefix = "plugin-live-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function run(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// A repo with one commit; identity is passed per command so the machine's git config is not needed.
export function tempRepo(branch = "main") {
  const dir = tempDir();
  run(dir, "init", "-q", "-b", branch);
  commitFile(dir, "a.txt", "one", "first");
  return dir;
}

export function commitFile(dir: string, name: string, text: string, message: string) {
  writeFileSync(join(dir, name), text);
  run(dir, "add", name);
  run(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", message);
  return run(dir, "rev-parse", "HEAD");
}

test("readLoadedRevision returns HEAD's sha for a checkout", async () => {
  // Arrange: a repo whose HEAD we know
  const dir = tempRepo();
  const head = run(dir, "rev-parse", "HEAD");
  // Act
  const result = await readLoadedRevision(dir);
  // Assert
  assert.deepEqual(result, { loaded: head });
});

test("readLoadedRevision gives a reason, not a throw, for a plain folder", async () => {
  const result = await readLoadedRevision(tempDir());
  assert.equal(result.loaded, null);
  assert.ok("reason" in result && result.reason.length > 0);
});

test("readLoadedRevision gives a reason when git itself is missing", async () => {
  const result = await readLoadedRevision(tempRepo(), "no-such-git-binary-xyz");
  assert.equal(result.loaded, null);
  assert.ok("reason" in result && result.reason.length > 0);
});

test("storyLive is live when the merge commit is in the loaded revision", async () => {
  // Arrange: a story merged at `merged`, plugin loaded at a later commit that contains it
  const dir = tempRepo();
  const merged = commitFile(dir, "b.txt", "two", "story merge");
  const loaded = commitFile(dir, "c.txt", "three", "later");
  // Act + Assert
  assert.deepEqual(await storyLive(dir, loaded, merged), { state: "live" });
  assert.deepEqual(await storyLive(dir, merged, merged), { state: "live" });
});

test("storyLive is not-live when the story merged after the loaded revision", async () => {
  // Arrange: loaded revision first, then a merge commit that landed after it
  const dir = tempRepo();
  const loaded = run(dir, "rev-parse", "HEAD");
  const merged = commitFile(dir, "b.txt", "two", "story merge after load");
  // Act + Assert
  assert.deepEqual(await storyLive(dir, loaded, merged), { state: "not-live" });
});

test("storyLive is unknown, not a throw, without a merge commit or with an unknown one", async () => {
  const dir = tempRepo();
  const loaded = run(dir, "rev-parse", "HEAD");
  for (const missing of [null, undefined, ""]) {
    const result = await storyLive(dir, loaded, missing);
    assert.equal(result.state, "unknown");
    assert.ok("reason" in result && result.reason.length > 0);
  }
  const bogus = await storyLive(dir, loaded, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(bogus.state, "unknown");
  assert.ok("reason" in bogus && bogus.reason.length > 0);
  const plain = await storyLive(tempDir(), loaded, loaded);
  assert.equal(plain.state, "unknown");
});

test("storyLive caches definite answers but not unknown ones", async () => {
  // Arrange: a definite answer, then remove the repo so a fresh git call would fail
  const dir = tempRepo();
  const loaded = run(dir, "rev-parse", "HEAD");
  const merged = commitFile(dir, "b.txt", "two", "after");
  assert.deepEqual(await storyLive(dir, loaded, merged), { state: "not-live" });
  rmSync(join(dir, ".git"), { recursive: true, force: true });
  // Assert: still answered from the cache
  assert.deepEqual(await storyLive(dir, loaded, merged), { state: "not-live" });

  // An unknown answer is not cached: once the folder becomes a checkout, the same call is answered
  const source = tempRepo();
  const first = run(source, "rev-parse", "HEAD");
  const second = commitFile(source, "b.txt", "two", "second");
  const target = tempDir();
  assert.equal((await storyLive(target, first, second)).state, "unknown");
  run(target, "clone", "-q", source, ".");
  assert.deepEqual(await storyLive(target, first, second), { state: "not-live" });
});

// A bare origin plus a clone; returns both paths and a helper to land a commit on origin through a second clone.
function originAndClone() {
  const root = tempDir();
  const origin = join(root, "origin.git");
  run(root, "init", "-q", "--bare", "-b", "main", origin);
  const seed = join(root, "seed");
  run(root, "clone", "-q", origin, seed);
  run(seed, "checkout", "-q", "-B", "main");
  commitFile(seed, "a.txt", "one", "first");
  run(seed, "push", "-q", "origin", "main");
  run(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  const clone = join(root, "clone");
  run(root, "clone", "-q", origin, clone);
  const land = (name: string) => {
    commitFile(seed, name, name, `land ${name}`);
    run(seed, "push", "-q", "origin", "main");
  };
  return { origin, clone, land };
}

test("checkoutStatus reports branch, clean, head and the default branch of a fresh clone", async () => {
  // Arrange
  const { clone } = originAndClone();
  const head = run(clone, "rev-parse", "HEAD");
  // Act
  const status = await checkoutStatus(clone);
  // Assert: nothing to pull or push; a fresh clone
  assert.ok(status.ok);
  assert.equal(status.branch, "main");
  assert.equal(status.clean, true);
  assert.equal(status.head, head);
  assert.equal(status.defaultBranch, "main");
  assert.equal(status.behind, 0);
  assert.equal(status.ahead, 0);
});

test("checkoutStatus counts behind after origin moves and the clone fetches, and ahead for local commits", async () => {
  // Arrange: two commits land on origin; the clone has not fetched yet
  const { clone, land } = originAndClone();
  land("b.txt");
  land("c.txt");
  const before = await checkoutStatus(clone);
  assert.ok(before.ok);
  assert.equal(before.behind, 0, "no fetch yet, so origin/main is unchanged");
  // Act: fetch, then also commit locally
  run(clone, "fetch", "-q");
  commitFile(clone, "local.txt", "x", "local");
  const after = await checkoutStatus(clone);
  // Assert
  assert.ok(after.ok);
  assert.equal(after.behind, 2);
  assert.equal(after.ahead, 1);
  assert.equal(after.originHead, run(clone, "rev-parse", "origin/main"));
});

test("checkoutStatus reports dirty when a tracked file changes, and fetchedAt from FETCH_HEAD", async () => {
  // Arrange
  const { clone } = originAndClone();
  const clean = await checkoutStatus(clone);
  assert.ok(clean.ok);
  assert.equal(clean.fetchedAt, null, "a clone never wrote FETCH_HEAD");
  run(clone, "fetch", "-q");
  writeFileSync(join(clone, "a.txt"), "changed");
  // Act
  const status = await checkoutStatus(clone);
  // Assert
  assert.ok(status.ok);
  assert.equal(status.clean, false);
  assert.ok(status.fetchedAt && !Number.isNaN(Date.parse(status.fetchedAt)));
});

test("checkoutStatus names a feature branch and gives a null branch for a detached HEAD", async () => {
  // Arrange
  const { clone } = originAndClone();
  run(clone, "checkout", "-q", "-b", "feature");
  const onFeature = await checkoutStatus(clone);
  run(clone, "checkout", "-q", "--detach");
  // Act
  const detached = await checkoutStatus(clone);
  // Assert
  assert.ok(onFeature.ok);
  assert.equal(onFeature.branch, "feature");
  assert.equal(onFeature.defaultBranch, "main");
  assert.ok(detached.ok);
  assert.equal(detached.branch, null);
});

test("checkoutStatus falls back to master when origin/HEAD is not set", async () => {
  // Arrange: a clone whose origin has only master, with origin/HEAD removed
  const root = tempDir();
  const origin = join(root, "origin.git");
  run(root, "init", "-q", "--bare", "-b", "master", origin);
  const clone = join(root, "clone");
  run(root, "clone", "-q", origin, clone);
  run(clone, "checkout", "-q", "-B", "master");
  commitFile(clone, "a.txt", "one", "first");
  run(clone, "push", "-q", "origin", "master");
  run(clone, "fetch", "-q");
  run(clone, "remote", "set-head", "origin", "-d");
  // Act
  const status = await checkoutStatus(clone);
  // Assert
  assert.ok(status.ok);
  assert.equal(status.defaultBranch, "master");
  assert.equal(status.behind, 0);
});

test("checkoutStatus gives a reason, not a throw, for a plain folder or a missing git", async () => {
  const plain = await checkoutStatus(tempDir());
  assert.equal(plain.ok, false);
  assert.ok(!plain.ok && plain.reason.length > 0);
  const { clone } = originAndClone();
  const noGit = await checkoutStatus(clone, "no-such-git-binary-xyz");
  assert.equal(noGit.ok, false);
  assert.ok(!noGit.ok && noGit.reason.length > 0);
});

// The plugin repo's origin as the checkout reports it, and a story repo pointing at the same remote in other spellings.
const originUrl = (clone: string) => run(clone, "remote", "get-url", "origin");
const plugin = (dir: string, loaded: string | null, reason = "") => ({ dir, loaded, reason });

test("liveStatus is live when every merged story of the plugin repo is in the loaded revision", async () => {
  // Arrange: a clone loaded at HEAD, with one story merged at that commit
  const { clone } = originAndClone();
  const head = run(clone, "rev-parse", "HEAD");
  const repos = [{ origin: originUrl(clone), merged: [{ id: "S1", mergeCommit: head }] }];

  // Act
  const status = await liveStatus({ plugin: plugin(clone, head), repos });

  // Assert
  assert.equal(status.state, "live");
  assert.equal(status.behind, 0);
  assert.deepEqual(status.notLive, []);
  assert.equal(status.reloadNeeded, false);
  assert.equal(status.reason, null);
  assert.equal(status.loaded, head);
  assert.equal(status.head, head);
  assert.equal(status.branch, "main");
  assert.equal(status.clean, true);
  assert.deepEqual(status.stories, [{ id: "S1", state: "live", reason: null }]);
});

test("liveStatus lists a story merged after the load as not live, and counts the commits behind", async () => {
  // Arrange: loaded at the first commit; two commits then land on origin and the clone fetches
  const { clone, land } = originAndClone();
  const loaded = run(clone, "rev-parse", "HEAD");
  land("b.txt");
  land("c.txt");
  run(clone, "fetch", "-q");
  const merged = run(clone, "rev-parse", "origin/main");
  const repos = [{ origin: originUrl(clone), merged: [{ id: "S1", mergeCommit: loaded }, { id: "S2", mergeCommit: merged }] }];

  // Act
  const status = await liveStatus({ plugin: plugin(clone, loaded), repos });

  // Assert
  assert.equal(status.state, "behind");
  assert.equal(status.behind, 2);
  assert.deepEqual(status.notLive, ["S2"]);
  assert.equal(status.originHead, merged);
  assert.equal(status.reloadNeeded, false);
  assert.deepEqual(status.stories, [
    { id: "S1", state: "live", reason: null },
    { id: "S2", state: "not-live", reason: null },
  ]);
});

test("liveStatus calls a story without a merge commit unknown and keeps it out of notLive", async () => {
  const { clone } = originAndClone();
  const head = run(clone, "rev-parse", "HEAD");
  const repos = [{ origin: originUrl(clone), merged: [{ id: "S1", mergeCommit: null }] }];

  const status = await liveStatus({ plugin: plugin(clone, head), repos });

  assert.deepEqual(status.notLive, []);
  assert.equal(status.stories[0].state, "unknown");
  assert.match(status.stories[0].reason ?? "", /merge commit/);
});

test("liveStatus ignores stories of other repos and matches origins across .git, case and ssh versus https", async () => {
  // Arrange: the plugin's origin in a different spelling, plus an unrelated repo whose story is not in the plugin
  const { clone, land } = originAndClone();
  const loaded = run(clone, "rev-parse", "HEAD");
  land("b.txt");
  run(clone, "fetch", "-q");
  const later = run(clone, "rev-parse", "origin/main");
  run(clone, "remote", "set-url", "origin", "https://github.com/Acme/Orchestrator.git");
  const repos = [
    { origin: "git@github.com:acme/orchestrator", merged: [{ id: "MINE", mergeCommit: loaded }] },
    { origin: "https://github.com/acme/product-app.git", merged: [{ id: "OTHER", mergeCommit: later }] },
    { origin: null, merged: [{ id: "NOORIGIN", mergeCommit: later }] },
  ];

  // Act
  const status = await liveStatus({ plugin: plugin(clone, loaded), repos });

  // Assert: only the plugin repo's story is judged
  assert.deepEqual(status.stories.map((s) => s.id), ["MINE"]);
  assert.deepEqual(status.notLive, []);
});

test("liveStatus is unknown with the reason for a plain folder, and never throws", async () => {
  const dir = tempDir();

  const status = await liveStatus({ plugin: plugin(dir, null, "not a git repository"), repos: [] });

  assert.equal(status.state, "unknown");
  assert.match(status.reason ?? "", /not a git repository/);
  assert.equal(status.loaded, null);
  assert.deepEqual(status.notLive, []);
  assert.equal(status.reloadNeeded, false);
});

test("liveStatus says reloadNeeded when the checkout moved ahead of the loaded revision", async () => {
  // Arrange: loaded at the first commit, then the checkout pulled a newer one that holds the story
  const { clone, land } = originAndClone();
  const loaded = run(clone, "rev-parse", "HEAD");
  land("b.txt");
  run(clone, "pull", "-q", "--ff-only");
  const head = run(clone, "rev-parse", "HEAD");
  const repos = [{ origin: originUrl(clone), merged: [{ id: "S1", mergeCommit: head }] }];

  // Act
  const status = await liveStatus({ plugin: plugin(clone, loaded), repos });

  // Assert: pulled but not running yet
  assert.equal(status.reloadNeeded, true);
  assert.deepEqual(status.notLive, ["S1"]);
  assert.equal(status.state, "behind");
  assert.equal(status.head, head);
});

test("liveStatus does not ask for a reload when the checkout moved behind or sideways from the loaded revision", async () => {
  // Arrange: loaded at the second commit, then the checkout was reset to the first
  const { clone, land } = originAndClone();
  land("b.txt");
  run(clone, "pull", "-q", "--ff-only");
  const loaded = run(clone, "rev-parse", "HEAD");
  run(clone, "reset", "-q", "--hard", "HEAD~1");
  const behindHead = run(clone, "rev-parse", "HEAD");

  // Act
  const older = await liveStatus({ plugin: plugin(clone, loaded), repos: [] });
  commitFile(clone, "side.txt", "side", "side work");
  const sideways = await liveStatus({ plugin: plugin(clone, loaded), repos: [] });

  // Assert: HEAD differs from the loaded revision, but nothing newer was pulled, so no reload is needed
  assert.equal(older.head, behindHead);
  assert.equal(older.reloadNeeded, false);
  assert.equal(sideways.reloadNeeded, false);
});

test("pullPlugin refuses a dirty checkout and names the branch, leaving HEAD alone", async () => {
  // Arrange: a clone on a feature branch with an edited tracked file, origin ahead
  const { clone, land } = originAndClone();
  run(clone, "checkout", "-q", "-b", "fix/x");
  writeFileSync(join(clone, "a.txt"), "changed");
  land("b.txt");
  const head = run(clone, "rev-parse", "HEAD");
  // Act
  const result = await pullPlugin(clone);
  // Assert: dirty is reported first, and nothing moved
  assert.deepEqual(result, { ok: false, reason: "the checkout has uncommitted changes on fix/x" });
  assert.equal(run(clone, "rev-parse", "HEAD"), head);
});

test("pullPlugin refuses a clean checkout on a non-default branch and names both branches", async () => {
  // Arrange
  const { clone } = originAndClone();
  run(clone, "checkout", "-q", "-b", "fix/x");
  // Act
  const result = await pullPlugin(clone);
  // Assert
  assert.deepEqual(result, { ok: false, reason: "the checkout is on fix/x, not main" });
});

test("pullPlugin refuses a detached HEAD", async () => {
  // Arrange
  const { clone } = originAndClone();
  run(clone, "checkout", "-q", "--detach");
  const short = run(clone, "rev-parse", "--short", "HEAD");
  // Act
  const result = await pullPlugin(clone);
  // Assert
  assert.deepEqual(result, { ok: false, reason: `the checkout is not on a branch (detached at ${short})` });
});

test("pullPlugin fast-forwards a clean clone on the default branch to origin's head", async () => {
  // Arrange: two commits land on origin; the clone has not fetched
  const { clone, land } = originAndClone();
  land("b.txt");
  land("c.txt");
  const before = run(clone, "rev-parse", "HEAD");
  // Act
  const result = await pullPlugin(clone);
  // Assert: HEAD is origin's, and the result says so
  const originMain = run(clone, "rev-parse", "origin/main");
  assert.ok(result.ok);
  assert.equal(result.head, originMain);
  assert.equal(result.previous, before);
  assert.equal(run(clone, "rev-parse", "HEAD"), originMain);
});

test("pullPlugin gives a reason, not a throw, for a plain folder and a missing git", async () => {
  const plain = await pullPlugin(tempDir());
  assert.ok(!plain.ok && plain.reason.length > 0);
  const { clone } = originAndClone();
  const noGit = await pullPlugin(clone, "no-such-git-binary-xyz");
  assert.ok(!noGit.ok && noGit.reason.length > 0);
});

test("pullRefusal is null for a clean checkout on the default branch", async () => {
  // Arrange
  const { clone } = originAndClone();
  const status = await checkoutStatus(clone);
  // Act + Assert
  assert.equal(pullRefusal(status), null);
  assert.equal(pullRefusal({ ok: false, reason: "nope" }), "nope");
});

test("fetchPlugin fetches, refuses within 60 seconds naming the wait, and fetches again after 60 seconds", async () => {
  // Arrange: a clone that never fetched, with a commit waiting on origin
  const { clone, land } = originAndClone();
  land("b.txt");
  const start = Date.now();
  // Act: the first fetch runs because there is no FETCH_HEAD yet
  const first = await fetchPlugin(clone, start);
  // Assert: behind is fresh
  assert.ok(first.ok);
  assert.ok(first.status.ok);
  assert.equal(first.status.behind, 1);
  const fetchedAt = Date.parse(first.status.fetchedAt ?? "");
  assert.ok(!Number.isNaN(fetchedAt));

  // Act: a second commit lands, and we ask again 10 seconds after the fetch
  land("c.txt");
  const tooSoon = await fetchPlugin(clone, new Date(fetchedAt + 10_000));
  // Assert: refused with the wait, and nothing was fetched
  assert.equal(tooSoon.ok, false);
  assert.match(!tooSoon.ok ? tooSoon.reason : "", /wait 50 seconds/);
  const unchanged = await checkoutStatus(clone);
  assert.ok(unchanged.ok);
  assert.equal(unchanged.behind, 1);

  // Act: 61 seconds after the fetch
  const later = await fetchPlugin(clone, fetchedAt + 61_000);
  // Assert: fetched again
  assert.ok(later.ok);
  assert.ok(later.status.ok);
  assert.equal(later.status.behind, 2);
});

test("fetchPlugin gives a reason, not a throw, for a plain folder and a missing git", async () => {
  const plain = await fetchPlugin(tempDir(), Date.now());
  assert.ok(!plain.ok && plain.reason.length > 0);
  const { clone } = originAndClone();
  const noGit = await fetchPlugin(clone, Date.now(), "no-such-git-binary-xyz");
  assert.ok(!noGit.ok && noGit.reason.length > 0);
});

test("gitOrigin reads a repo's origin URL with git, and is empty for a plain folder", async () => {
  // Arrange
  const { origin, clone } = originAndClone();

  // Act / Assert: no gh needed, and no origin gives ""
  assert.equal(await gitOrigin(clone), run(clone, "remote", "get-url", "origin"));
  assert.match(await gitOrigin(clone), /origin.git$/);
  assert.equal(await gitOrigin(tempDir()), "");
  assert.ok(origin);
});

test("pluginStamp changes when HEAD moves or origin is fetched, and holds still otherwise", async () => {
  // Arrange
  const { clone, land } = originAndClone();
  const start = await pluginStamp(clone);

  // Act / Assert: nothing moved
  assert.equal(await pluginStamp(clone), start);

  // A local commit moves HEAD
  await new Promise((r) => setTimeout(r, 30));
  commitFile(clone, "x.txt", "x", "local");
  const committed = await pluginStamp(clone);
  assert.notEqual(committed, start);

  // A fetch moves FETCH_HEAD
  await new Promise((r) => setTimeout(r, 30));
  land("y.txt");
  run(clone, "fetch", "-q");
  assert.notEqual(await pluginStamp(clone), committed);
  assert.equal(await pluginStamp(tempDir()), "none");
});

test("the plugin port's info reports a dirty checkout's refusal, and a clean default-branch checkout's none", async () => {
  // Arrange
  const { clone } = originAndClone();
  const loaded = run(clone, "rev-parse", "HEAD");
  const port = pluginPort({ load: async () => ({ dir: clone, loaded }), live: async () => liveStatus({ plugin: { dir: clone, loaded }, repos: [] }), changed: () => {} });

  // Act
  const clean = await port.info();
  writeFileSync(join(clone, "a.txt"), "edited");
  const dirty = await port.info();

  // Assert
  assert.equal(clean.refusal, null);
  assert.match(dirty.refusal ?? "", /uncommitted changes on main/);
  assert.equal(dirty.clean, false);
});

test("the plugin port's info takes branch and clean from git, not from a stale held live status", async () => {
  // Arrange: a live status cached while the clone was clean
  const { clone } = originAndClone();
  const loaded = run(clone, "rev-parse", "HEAD");
  const stale = await liveStatus({ plugin: { dir: clone, loaded }, repos: [] });
  const port = pluginPort({ load: async () => ({ dir: clone, loaded }), live: async () => stale, changed: () => {} });

  // Act
  writeFileSync(join(clone, "a.txt"), "edited");
  const info = await port.info();

  // Assert: the dialog's clean flag agrees with its refusal
  assert.equal(stale.clean, true);
  assert.equal(info.clean, false);
  assert.match(info.refusal ?? "", /uncommitted changes on main/);
});

test("the plugin port reports no plugin folder instead of throwing, and tells the page its status changed after a pull", async () => {
  // Arrange
  const { clone, land } = originAndClone();
  const loaded = run(clone, "rev-parse", "HEAD");
  let changes = 0;
  const live = async () => liveStatus({ plugin: { dir: clone, loaded }, repos: [] });
  const missing = pluginPort({ load: async () => ({ dir: "", loaded: null }), live, changed: () => {} });
  const port = pluginPort({ load: async () => ({ dir: clone, loaded }), live, changed: () => changes++ });
  land("n.txt");

  // Act
  const none = await missing.pull();
  const pulled = await port.pull();

  // Assert
  assert.deepEqual(none, { ok: false, reason: "no plugin folder was found" });
  assert.equal(pulled.ok, true);
  assert.equal(changes, 1);
});
