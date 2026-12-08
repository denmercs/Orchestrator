import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { withHome as setHome } from "../test-support/platform.mjs";
import { isInsideProject, mainCheckoutPath, readAtlassianMcpEnv, readHostMcpServers } from "./host-mcp";

test("isInsideProject matches the project folder itself and a child folder", () => {
  assert.equal(isInsideProject("/code/lifeway", ["/code/lifeway"]), true);
  assert.equal(isInsideProject("/code/lifeway", ["/code/lifeway/packages/app"]), true);
});

test("isInsideProject rejects a sibling that only shares a name prefix", () => {
  assert.equal(isInsideProject("/code/lifeway", ["/code/lifeway-discipleship"]), false);
  assert.equal(isInsideProject("/code/lifeway", ["/code"]), false);
});

test("isInsideProject ignores a trailing slash on either side", () => {
  assert.equal(isInsideProject("/code/lifeway/", ["/code/lifeway"]), true);
  assert.equal(isInsideProject("/code/lifeway", ["/code/lifeway/"]), true);
});

test("isInsideProject matches when any of the given folders is inside", () => {
  assert.equal(isInsideProject("/code/lifeway", ["/elsewhere", "/code/lifeway/x"]), true);
  assert.equal(isInsideProject("/code/lifeway", []), false);
});

test("mainCheckoutPath maps a worktree folder to the same spot in the main checkout", () => {
  assert.equal(mainCheckoutPath("/wt/story", "/wt/story", "/code/lifeway/.git"), resolve("/code/lifeway"));
  assert.equal(
    mainCheckoutPath("/wt/story/packages/app", "/wt/story", "/code/lifeway/.git"),
    join(resolve("/code/lifeway"), "packages", "app"),
  );
});

test("mainCheckoutPath returns null for a plain checkout", () => {
  assert.equal(mainCheckoutPath("/code/lifeway/sub", "/code/lifeway", "/code/lifeway/.git"), null);
});

test("mainCheckoutPath returns null when the common dir is bare or not named .git", () => {
  assert.equal(mainCheckoutPath("/wt/story", "/wt/story", "/code/lifeway.git"), null);
  assert.equal(mainCheckoutPath("/wt/story", "/wt/story", "/code/mirror"), null);
});

let root: string;
let home: string;
let kiroHome: string;
let projectA: string;
let projectB: string;
let elsewhere: string;
let repo: string;
let worktree: string;

async function writeJson(file: string, value: unknown) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

// Points HOME and every other config root at the fixture, and the process cwd elsewhere, so this
// machine's own MCP config stays out of the results.
async function withFixtureHome<T>(fn: () => Promise<T>, fixtureHome = home): Promise<T> {
  const keys = ["XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "APPDATA", "PASEO_HOME"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const savedCwd = process.cwd();
  const restoreHome = setHome(fixtureHome);
  process.env.XDG_CONFIG_HOME = join(fixtureHome, ".config");
  process.env.PASEO_HOME = join(fixtureHome, ".paseo");
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.APPDATA;
  process.chdir(elsewhere);
  try {
    return await fn();
  } finally {
    process.chdir(savedCwd);
    restoreHome();
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orchestrator-host-mcp-")));
  home = join(root, "home");
  projectA = join(root, "code", "lifeway");
  projectB = join(root, "code", "lifeway-discipleship");
  elsewhere = join(root, "elsewhere");
  await mkdir(join(projectA, "sub"), { recursive: true });
  await mkdir(projectB, { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  // A repo whose main checkout is a project key, and a worktree of it outside that folder.
  repo = join(root, "code", "repo");
  worktree = join(root, "worktrees", "story");
  await mkdir(join(repo, "packages", "app"), { recursive: true });
  await writeFile(join(repo, "packages", "app", "index.ts"), "export {};\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "story", worktree);
  await writeJson(join(home, ".claude.json"), {
    mcpServers: { global: { command: "global-cmd", alwaysLoad: true } },
    projects: {
      [projectA]: { mcpServers: { alpha: { command: "alpha-cmd", alwaysLoad: true } } },
      [repo]: { mcpServers: { gamma: { command: "gamma-cmd" } } },
      [join(repo, "packages", "app")]: { mcpServers: { app: { command: "app-cmd" } } },
      // Same name as a ~/.mcp.json server: out of scope, it must not hide that one.
      [projectB]: {
        mcpServers: {
          beta: { url: "https://beta.example/mcp", alwaysLoad: true },
          "home-mcp": { command: "b-cmd" },
          "mcp-atlassian": {
            command: "uvx",
            env: { JIRA_URL: "jira.example.test", JIRA_USERNAME: "fake@example.test", JIRA_API_TOKEN: "fake-token" },
          },
        },
      },
    },
  });
  await writeJson(join(home, ".mcp.json"), { mcpServers: { "home-mcp": { command: "home-cmd" } } });
  await writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: { "cursor-one": { command: "cursor-cmd" } } });
  // Paseo workspaces whose own MCP files attach only to agents inside them.
  await writeJson(join(home, ".paseo", "projects", "workspaces.json"), [
    { cwd: projectA },
    { cwd: projectB },
    { cwd: repo },
  ]);
  // `shared` is also in projectB's Kiro file, which is read later: skipped here, it must not hide that one.
  await writeJson(join(projectA, ".mcp.json"), {
    mcpServers: { "ws-alpha": { command: "ws-alpha-cmd" }, shared: { command: "shared-a-cmd" } },
  });
  // The plugin's own process cwd is a repo too: its file attaches only to agents inside it.
  await writeJson(join(elsewhere, ".mcp.json"), { mcpServers: { "cwd-only": { command: "cwd-only-cmd" } } });
  await writeJson(join(repo, ".cursor", "mcp.json"), { mcpServers: { "ws-gamma": { command: "ws-gamma-cmd" } } });
  await writeJson(join(projectB, ".kiro", "settings", "mcp.json"), {
    mcpServers: {
      "ws-beta": { command: "ws-beta-cmd" },
      shared: { command: "shared-b-cmd" },
      "kiro-jira": {
        command: "uvx",
        env: { JIRA_URL: "kiro-jira.example.test", JIRA_USERNAME: "kiro@example.test", JIRA_API_TOKEN: "kiro-token" },
      },
    },
  });
  // A second home whose ~/.claude.json has no Jira credentials, so only projectB's Kiro file has them.
  kiroHome = join(root, "kiro-home");
  await writeJson(join(kiroHome, ".claude.json"), { mcpServers: { global: { command: "global-cmd" } } });
  await writeJson(join(kiroHome, ".paseo", "projects", "workspaces.json"), [{ cwd: projectB }]);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const GLOBALS = ["cursor-one", "global", "home-mcp"];

test("readHostMcpServers inside a project adds that project's servers to the globals", async () => {
  const servers = await withFixtureHome(() => readHostMcpServers(join(projectA, "sub")));
  assert.deepEqual(Object.keys(servers).sort(), ["alpha", "shared", "ws-alpha", ...GLOBALS].sort());
});

test("readHostMcpServers attaches a workspace's own .mcp.json servers only inside that workspace", async () => {
  const inside = await withFixtureHome(() => readHostMcpServers(join(projectA, "sub")));
  assert.ok("ws-alpha" in inside);
  for (const cwd of [projectB, elsewhere]) {
    const servers = await withFixtureHome(() => readHostMcpServers(cwd));
    assert.equal("ws-alpha" in servers, false, `ws-alpha attached in ${cwd}`);
  }
});

test("readHostMcpServers in the plugin cwd gives the globals plus that folder's own servers", async () => {
  const servers = await withFixtureHome(() => readHostMcpServers(elsewhere));
  assert.deepEqual(Object.keys(servers).sort(), ["cwd-only", ...GLOBALS].sort());
  const homeMcp = servers["home-mcp"];
  assert.equal(homeMcp?.type === "stdio" ? homeMcp.command : null, "home-cmd");
});

test("readHostMcpServers attaches the plugin cwd's own .mcp.json servers only inside that folder", async () => {
  const inside = await withFixtureHome(() => readHostMcpServers(join(projectA, "sub")));
  assert.equal("cwd-only" in inside, false, "cwd-only attached in projectA/sub");
});

test("readHostMcpServers with no cwd gives only the globals", async () => {
  const servers = await withFixtureHome(() => readHostMcpServers());
  assert.deepEqual(Object.keys(servers).sort(), GLOBALS);
});

test("readHostMcpServers counts a worktree as inside the project it was created from", async () => {
  const atRoot = await withFixtureHome(() => readHostMcpServers(worktree));
  assert.deepEqual(Object.keys(atRoot).sort(), ["gamma", "ws-gamma", ...GLOBALS].sort());
  const inApp = await withFixtureHome(() => readHostMcpServers(join(worktree, "packages", "app")));
  assert.deepEqual(Object.keys(inApp).sort(), ["app", "gamma", "ws-gamma", ...GLOBALS].sort());
});

test("readHostMcpServers scopes a workspace's .cursor and .kiro MCP files to that workspace", async () => {
  const inside = await withFixtureHome(() => readHostMcpServers(join(projectA, "sub")));
  assert.equal("ws-gamma" in inside, false, "ws-gamma attached in projectA/sub");
  assert.equal("ws-beta" in inside, false, "ws-beta attached in projectA/sub");
  const inB = await withFixtureHome(() => readHostMcpServers(projectB));
  assert.ok("ws-beta" in inB);
});

test("a workspace server skipped by scope does not hide a same-named server from another workspace", async () => {
  const command = (servers: Awaited<ReturnType<typeof readHostMcpServers>>) => {
    const shared = servers.shared;
    return shared?.type === "stdio" ? shared.command : null;
  };
  assert.equal(command(await withFixtureHome(() => readHostMcpServers(join(projectA, "sub")))), "shared-a-cmd");
  assert.equal(command(await withFixtureHome(() => readHostMcpServers(projectB))), "shared-b-cmd");
  assert.equal("shared" in (await withFixtureHome(() => readHostMcpServers(elsewhere))), false);
});

test("readAtlassianMcpEnv finds Jira credentials in a project scope from anywhere", async () => {
  const env = await withFixtureHome(() => readAtlassianMcpEnv());
  assert.deepEqual(env, {
    JIRA_URL: "https://jira.example.test",
    JIRA_USERNAME: "fake@example.test",
    JIRA_API_TOKEN: "fake-token",
  });
});

test("readAtlassianMcpEnv finds Jira credentials in a workspace's own Kiro MCP file", async () => {
  const env = await withFixtureHome(() => readAtlassianMcpEnv(), kiroHome);
  assert.deepEqual(env, {
    JIRA_URL: "https://kiro-jira.example.test",
    JIRA_USERNAME: "kiro@example.test",
    JIRA_API_TOKEN: "kiro-token",
  });
});

test("no attached server carries alwaysLoad, so tool loading stays deferred", async () => {
  for (const cwd of [join(projectA, "sub"), projectB, elsewhere]) {
    const servers = await withFixtureHome(() => readHostMcpServers(cwd));
    for (const [name, server] of Object.entries(servers)) {
      assert.equal("alwaysLoad" in server, false, `${name} carries alwaysLoad`);
    }
  }
});
