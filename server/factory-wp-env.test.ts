import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { sliceDir } from "./factory-layout";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { cleanFinishedWpEnvs, mountsWorktree, tooBroad, type WpEnvPorts } from "./factory-wp-env";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};
const field = (file: string, name: string) => readFileSync(file, "utf8").match(new RegExp(`^${name}: (.*)$`, "m"))?.[1];

// A factory with one slice `s1` (state.md lines `state`) whose worktree is `<root>/wt`, and a fake wp-env that has one stack
// for that worktree until it is removed.
function setup(state: string, { fail = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wpenv-"));
  roots.push(root);
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", "m1", "mission.md"), "Outcome: one slice lands.\n");
  const dir = sliceDir(root, "m1", "s1");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "state.md"), `---\nworktree: ${worktree}\n${state}\n---\n`);
  const removed: string[] = [];
  const asked: string[] = [];
  const ports: WpEnvPorts = {
    async stacks(folder) {
      asked.push(folder);
      return removed.length ? [] : ["/wp-env/wp-env-wt-1234"];
    },
    async remove(stack) {
      if (fail) throw new Error("docker is not running");
      removed.push(stack);
    },
  };
  return { root, worktree, stateFile: join(dir, "state.md"), ports, removed, asked };
}

describe("Feature: removing a finished slice's wp-env Docker stack", () => {
  describe("when the slice is finished and its workspace is archived", () => {
    test("removes the stack once and records it", async () => {
      // Arrange: a merged ship slice whose workspace the close pass archived.
      const { root, stateFile, ports, removed } = setup("phase: ship\nkind: ship\nready: ci\npr: 7\nmerged: 2026-12-01T00:00:00Z\nworkspace: ws1\narchived: on");
      // Act: two passes.
      await cleanFinishedWpEnvs(root, ports);
      await cleanFinishedWpEnvs(root, ports);
      // Assert: one removal, remembered in state.md.
      assert.deepEqual(removed, ["/wp-env/wp-env-wt-1234"]);
      assert.equal(field(stateFile, "wp_env_cleaned"), "on");
    });

    test("removes an REA scout's stack once it is audit-done", async () => {
      // Arrange: a scout slice at phase done (audit-done), ready: ci, no PR, no workspace on record.
      const { root, removed, ports } = setup("phase: done\nkind: scout\nready: ci\nrun: off");
      // Act
      await cleanFinishedWpEnvs(root, ports);
      // Assert
      assert.deepEqual(removed, ["/wp-env/wp-env-wt-1234"]);
    });
  });

  test("waits while the finished slice's workspace is not archived yet", async () => {
    // Arrange: merged, but an agent still holds the workspace, so the close pass has not archived it.
    const { root, stateFile, ports, removed } = setup("phase: ship\nkind: ship\nready: ci\npr: 7\nmerged: 2026-12-01T00:00:00Z\nworkspace: ws1");
    // Act
    await cleanFinishedWpEnvs(root, ports);
    // Assert: nothing removed or recorded.
    assert.deepEqual(removed, []);
    assert.equal(field(stateFile, "wp_env_cleaned"), undefined);
  });

  test("leaves the stack of a slice that is still working", async () => {
    // Arrange: a slice in test, its PR not opened yet.
    const { root, ports, removed, asked } = setup("phase: test\nkind: ship\nrun: on");
    // Act
    await cleanFinishedWpEnvs(root, ports);
    // Assert: not even looked up.
    assert.deepEqual(removed, []);
    assert.deepEqual(asked, []);
  });

  test("leaves a shipped slice whose PR is still open", async () => {
    // Arrange: ready: ci with a PR that has not merged.
    const { root, ports, removed } = setup("phase: ship\nkind: ship\nready: ci\npr: 7");
    // Act
    await cleanFinishedWpEnvs(root, ports);
    // Assert
    assert.deepEqual(removed, []);
  });

  test("tries again next pass when Docker refuses", async () => {
    // Arrange: a finished slice, Docker down.
    const { root, stateFile, ports } = setup("phase: done\nkind: scout\nready: ci", { fail: true });
    // Act
    await cleanFinishedWpEnvs(root, ports);
    // Assert: not marked, so the next pass tries again.
    assert.equal(field(stateFile, "wp_env_cleaned"), undefined);
  });

  test("never cleans a worktree that is the repo checkout", async () => {
    // Arrange: a finished slice whose worktree is the factory root itself.
    const { root, ports, removed, stateFile } = setup("phase: done\nkind: scout\nready: ci");
    writeFileSync(stateFile, readFileSync(stateFile, "utf8").replace(/^worktree: .*$/m, `worktree: ${root}`));
    // Act
    await cleanFinishedWpEnvs(root, ports);
    // Assert
    assert.deepEqual(removed, []);
  });

  test("the tick runs the cleanup after archiving the workspace", async () => {
    // Arrange: a merged slice in workspace ws1, which the close pass archives on this pass.
    const { root, stateFile, ports, removed, worktree } = setup("phase: ship\nkind: ship\nready: ci\npr: 7\nmerged: 2026-12-01T00:00:00Z\nworkspace: ws1");
    const { fakeLoopHost } = await import("../test-support/fake-loop-host");
    const { host, workspaces } = fakeLoopHost([]);
    workspaces.push({ id: "ws1", directory: worktree, projectRootPath: root, busy: false });
    const paseo: TickPaseo = {
      host,
      wpEnv: ports,
      prStatus: async () => ({ state: "merged", number: 7, url: "", headSha: "abc", failing: [] }),
      agents: { ref: () => ({ refresh: async () => null }), create: async () => ({ id: "unused" }) },
    };
    // Act
    await runFactoryTick(root, paseo);
    // Assert: archived, then its stack removed in the same pass.
    assert.equal(field(stateFile, "archived"), "on");
    assert.deepEqual(removed, ["/wp-env/wp-env-wt-1234"]);
  });
});

describe("Feature: matching a wp-env stack to its worktree", () => {
  const compose = String.raw`      - C:\Users\me\.paseo\worktrees\2lt\par-003-runtime-evidence\.wp-env-data\uploads:/var/www/html/wp-content/uploads`;

  test("matches a mount inside the worktree, whatever the slashes and case", () => {
    assert.equal(mountsWorktree(compose, "C:/users/ME/.paseo/worktrees/2lt/par-003-runtime-evidence"), true);
  });

  test("does not match a worktree whose name is a prefix of another", () => {
    assert.equal(mountsWorktree(compose, String.raw`C:\Users\me\.paseo\worktrees\2lt\par-003-runtime`), false);
  });

  test("treats the home folder and shallow paths as too broad", () => {
    assert.equal(tooBroad(homedir()), true);
    assert.equal(tooBroad(join(homedir(), "..")), true);
    assert.equal(tooBroad(join(homedir(), ".paseo", "worktrees", "x", "par-003")), false);
  });
});
