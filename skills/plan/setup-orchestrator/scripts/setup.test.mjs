import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canSymlink } from "../../../../test-support/platform.mjs";
import { DEFAULT_UI_GLOBS } from "../../../../shared/runtime-evidence.ts";
import { parseRepoPipeline } from "../../../../shared/repo-pipeline.ts";
import { setup } from "./setup.mjs";

async function withRepo(packageJson, fn) {
  const repo = mkdtempSync(join(tmpdir(), "setup-orch-"));
  try {
    if (packageJson) writeFileSync(join(repo, "package.json"), JSON.stringify(packageJson));
    return await fn(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const PIPELINE = ".orchestrator/pipeline.json";
// quiet: no host env, no tools on PATH, and a linker that links nothing, so a test sees only the step it targets.
const quiet = { env: {}, which: () => null, link: () => [] };
const lineFor = (result, step) => result.lines.find((l) => l.step === step);

test("a react + typescript repo gets a starter pipeline.json the loop accepts", async () => {
  await withRepo({ dependencies: { react: "19" }, devDependencies: { typescript: "5" } }, async (repo) => {
    const result = await setup({ repo }, quiet);
    const text = readFileSync(join(repo, PIPELINE), "utf8");
    const { override, error } = parseRepoPipeline(text);
    assert.equal(error, null);
    assert.deepEqual(override.rules, ["typescript-ai-rules", "react-patterns", "frontend-engineering", "frontend-testing"]);
    assert.equal(override.testingSkill, true);
    assert.deepEqual(override.uiGlobs, DEFAULT_UI_GLOBS);
    assert.equal(lineFor(result, "pipeline").status, "done");
  });
});

test("an existing pipeline.json stays byte-identical", async () => {
  await withRepo({ dependencies: { react: "19" } }, async (repo) => {
    mkdirSync(join(repo, ".orchestrator"));
    const mine = '{ "rules": [ "mine" ],\n "reviewRounds": 3 }\n';
    writeFileSync(join(repo, PIPELINE), mine);
    const result = await setup({ repo }, quiet);
    assert.equal(readFileSync(join(repo, PIPELINE), "utf8"), mine);
    assert.equal(lineFor(result, "pipeline").status, "unchanged");
  });
});

test("a second run reports the pipeline step unchanged", async () => {
  await withRepo({ dependencies: { express: "5" } }, async (repo) => {
    await setup({ repo }, quiet);
    const first = readFileSync(join(repo, PIPELINE), "utf8");
    const second = await setup({ repo }, quiet);
    assert.equal(lineFor(second, "pipeline").status, "unchanged");
    assert.equal(readFileSync(join(repo, PIPELINE), "utf8"), first);
    assert.deepEqual(parseRepoPipeline(first).override.rules, ["backend-engineering"]);
  });
});

// The real checkout is the kit: the MCP step only writes an entry when <kit>/test-orchestrator/mcp.ts exists.
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const KIT = ROOT;
const entryFor = (kit) => ({ command: "node", args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(kit, "test-orchestrator", "mcp.ts")] });
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

test("Claude Code host (from env) adds the server to .mcp.json and keeps other servers", async () => {
  await withRepo(null, async (repo) => {
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    const result = await setup({ repo, kit: KIT }, { ...quiet, env: { CLAUDECODE: "1" } });
    assert.deepEqual(readJson(join(repo, ".mcp.json")).mcpServers, { other: { command: "x" }, "test-orchestrator": entryFor(KIT) });
    assert.equal(lineFor(result, "mcp").status, "done");
  });
});

test("--host cursor writes .cursor/mcp.json, and a present key is left alone", async () => {
  await withRepo(null, async (repo) => {
    const first = await setup({ repo, kit: KIT, host: "cursor" }, quiet);
    assert.deepEqual(readJson(join(repo, ".cursor", "mcp.json")).mcpServers["test-orchestrator"], entryFor(KIT));
    assert.equal(lineFor(first, "mcp").status, "done");
    const mine = JSON.stringify({ mcpServers: { "test-orchestrator": { command: "custom" } } });
    writeFileSync(join(repo, ".cursor", "mcp.json"), mine);
    const second = await setup({ repo, kit: KIT, host: "cursor" }, quiet);
    assert.equal(readFileSync(join(repo, ".cursor", "mcp.json"), "utf8"), mine);
    assert.equal(lineFor(second, "mcp").status, "unchanged");
  });
});

test("Cursor env picks Cursor and --host both writes both files", async () => {
  await withRepo(null, async (repo) => {
    await setup({ repo, kit: KIT }, { ...quiet, env: { CURSOR_TRACE_ID: "t" } });
    assert.ok(readJson(join(repo, ".cursor", "mcp.json")).mcpServers["test-orchestrator"]);
    await setup({ repo, kit: KIT, host: "both" }, quiet);
    assert.ok(readJson(join(repo, ".mcp.json")).mcpServers["test-orchestrator"]);
  });
});

test("Claude Code run inside Cursor's terminal (both variables set) writes .mcp.json", async () => {
  await withRepo(null, async (repo) => {
    await setup({ repo, kit: KIT }, { ...quiet, env: { CLAUDECODE: "1", CURSOR_TRACE_ID: "t" } });
    assert.ok(readJson(join(repo, ".mcp.json")).mcpServers["test-orchestrator"]);
    assert.equal(readdirSync(repo).includes(".cursor"), false);
  });
});

test("a kit without test-orchestrator/mcp.ts is skipped with the --kit hint and writes no entry", async () => {
  await withRepo(null, async (repo) => {
    const result = await setup({ repo, kit: repo, host: "claude" }, quiet);
    const line = lineFor(result, "mcp");
    assert.equal(line.status, "skipped");
    assert.match(line.text, /--kit/);
    assert.equal(readdirSync(repo).includes(".mcp.json"), false);
  });
});

test("broken JSON is skipped and left untouched", async () => {
  await withRepo(null, async (repo) => {
    writeFileSync(join(repo, ".mcp.json"), "{ not json");
    const result = await setup({ repo, kit: KIT, host: "claude" }, quiet);
    assert.equal(readFileSync(join(repo, ".mcp.json"), "utf8"), "{ not json");
    assert.equal(lineFor(result, "mcp").status, "skipped");
  });
});

test("an unknown host is skipped with the --host hint and writes nothing", async () => {
  await withRepo(null, async (repo) => {
    const result = await setup({ repo, kit: KIT }, quiet);
    const line = lineFor(result, "mcp");
    assert.equal(line.status, "skipped");
    assert.match(line.text, /--host claude\|cursor\|both/);
    assert.deepEqual(readdirSync(repo), [".orchestrator"]);
  });
});

// A fake link-kit: replays the given output lines instead of touching the home folder.
const fakeLinker = (lines) => (argv, { log }) => lines.forEach(log);

test("link step: linked lines count as done and the home/kit flags pass through", async () => {
  await withRepo(null, async (repo) => {
    let seen;
    const link = (argv, io) => {
      seen = argv;
      io.log("linked a -> b");
      io.log("unchanged c");
    };
    const result = await setup({ repo, kit: ROOT, home: "H" }, { ...quiet, link });
    assert.equal(lineFor(result, "kit").status, "done");
    assert.deepEqual(seen, ["--kit", resolve(ROOT), "--home", "H"]);
  });
});

test("link step: all unchanged is unchanged, and a stale removal is done", async () => {
  await withRepo(null, async (repo) => {
    assert.equal(lineFor(await setup({ repo, kit: ROOT }, { ...quiet, link: fakeLinker(["unchanged x", "skipped real folder y"]) }), "kit").status, "unchanged");
    assert.equal(lineFor(await setup({ repo, kit: ROOT }, { ...quiet, link: fakeLinker(["removed stale z"]) }), "kit").status, "done");
  });
});

test("link step: a kit without scripts/link-kit.mjs is skipped with the --kit hint", async () => {
  await withRepo(null, async (repo) => {
    const { link, ...noLinker } = quiet;
    const line = lineFor(await setup({ repo, kit: repo }, noLinker), "kit");
    assert.equal(line.status, "skipped");
    assert.match(line.text, /--kit/);
  });
});

test("link step: the real link-kit links this kit into a temp home", { skip: process.platform === "win32" && !canSymlink() && "this OS refuses symlinks" }, async () => {
  await withRepo(null, async (repo) => {
    const home = mkdtempSync(join(tmpdir(), "setup-home-"));
    try {
      const { link, ...noLinker } = quiet;
      const first = await setup({ repo, kit: ROOT, home }, noLinker);
      assert.equal(lineFor(first, "kit").status, "done");
      assert.ok(lstatSync(join(home, ".claude", "skills", "setup-orchestrator")).isSymbolicLink());
      assert.equal(lineFor(await setup({ repo, kit: ROOT, home }, noLinker), "kit").status, "unchanged");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("--profile writes phases.<id>.profile into a new starter pipeline.json", async () => {
  await withRepo(null, async (repo) => {
    const result = await setup({ repo, profiles: ["plan=opus-high", "review=Review Deep"] }, quiet);
    const { override, error } = parseRepoPipeline(readFileSync(join(repo, PIPELINE), "utf8"));
    assert.equal(error, null);
    assert.equal(override.phases.plan.profile, "opus-high");
    assert.equal(override.phases.review.profile, "Review Deep");
    assert.equal(lineFor(result, "models").status, "done");
  });
});

test("--profile with an existing pipeline.json is printed as lines to add and the file is untouched", async () => {
  await withRepo(null, async (repo) => {
    mkdirSync(join(repo, ".orchestrator"));
    const mine = '{"rules":[]}\n';
    writeFileSync(join(repo, PIPELINE), mine);
    const result = await setup({ repo, profiles: ["implement=fast-medium"] }, quiet);
    assert.equal(readFileSync(join(repo, PIPELINE), "utf8"), mine);
    const line = lineFor(result, "models");
    assert.equal(line.status, "skipped");
    assert.match(line.text, /phases\.implement\.profile.*fast-medium/);
  });
});

test("--profile rerun with the same values reports models unchanged; a differing one is listed", async () => {
  await withRepo(null, async (repo) => {
    await setup({ repo, profiles: ["plan=opus-high"] }, quiet);
    const same = await setup({ repo, profiles: ["plan=opus-high"] }, quiet);
    assert.equal(lineFor(same, "models").status, "unchanged");
    const diff = await setup({ repo, profiles: ["plan=opus-high", "review=deep"] }, quiet);
    const line = lineFor(diff, "models");
    assert.equal(line.status, "skipped");
    assert.match(line.text, /phases.review.profile/);
    assert.doesNotMatch(line.text, /phases.plan/);
  });
});

test("an unknown phase exits 1 and writes nothing", async () => {
  await withRepo(null, async (repo) => {
    const result = await setup({ repo, host: "claude", profiles: ["plna=x"] }, quiet);
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /plan, implement, review, done/);
    assert.deepEqual(readdirSync(repo), []);
  });
});

test("any manager profile is refused (the manager model lives in manager.md) and writes nothing", async () => {
  await withRepo(null, async (repo) => {
    for (const profiles of [["manager=opus-high"], ["manager=Sonnet 4"]]) {
      const result = await setup({ repo, host: "claude", profiles }, quiet);
      assert.equal(result.exitCode, 1);
      assert.match(result.error, /manager.md/);
    }
    assert.deepEqual(readdirSync(repo), []);
  });
});

const toolLines = (result) => result.lines.filter((l) => l.step === "tools");

test("tools: each missing one prints its purpose and install line, nothing counts as a change", async () => {
  await withRepo({ dependencies: {} }, async (repo) => {
    const result = await setup({ repo, kit: KIT, host: "claude" }, quiet);
    const lines = toolLines(result);
    assert.deepEqual(lines.map((l) => l.status), ["missing", "missing", "missing", "missing"]);
    assert.match(lines[0].text, /Chrome DevTools MCP.*chrome-devtools-mcp@latest/);
    assert.match(lines[1].text, /Playwright.*npm i -D @playwright\/test/);
    assert.match(lines[2].text, /Maestro.*agent-device/);
    assert.match(lines[3].text, /fast-check.*npm i -D fast-check/);
    assert.deepEqual(readdirSync(repo).sort(), [".mcp.json", ".orchestrator", "package.json"]);
  });
});

test("tools: ones already there print ok", async () => {
  await withRepo({ devDependencies: { "fast-check": "4", playwright: "1" } }, async (repo) => {
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { "chrome-devtools": { command: "npx" } } }));
    const result = await setup({ repo, kit: KIT, host: "claude" }, { ...quiet, which: (name) => (name === "maestro" ? "/bin/maestro" : null) });
    assert.deepEqual(toolLines(result).map((l) => l.status), ["ok", "ok", "ok", "ok"]);
  });
});

test("tools: a playwright config file or a maestro-free agent-device dep counts", async () => {
  await withRepo({ devDependencies: { "agent-device": "1" } }, async (repo) => {
    writeFileSync(join(repo, "playwright.config.ts"), "");
    const lines = toolLines(await setup({ repo, kit: KIT, host: "claude" }, quiet));
    assert.deepEqual(lines.map((l) => l.status), ["missing", "ok", "ok", "missing"]);
  });
});

const SCRIPT = fileURLToPath(new URL("./setup.mjs", import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 20000 });

test("--help prints usage and exits 0", () => {
  const result = cli("--help");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage/);
});

test("a bad flag or a Sonnet manager exits 1 with the reason on stderr", () => {
  assert.equal(cli("--nope").status, 1);
  const result = cli("--profile", "manager=Sonnet");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /manager\.md/);
});

test("a full CLI run twice: the second run changes nothing and says so", async () => {
  await withRepo({ dependencies: { react: "19" } }, async (repo) => {
    // An empty temp kit (no link-kit, so the kit step is skipped) holding only mcp.ts; --home repo keeps links out of the real home.
    const kit = mkdtempSync(join(tmpdir(), "setup-kit-"));
    mkdirSync(join(kit, "test-orchestrator"));
    writeFileSync(join(kit, "test-orchestrator", "mcp.ts"), "");
    try {
      const args = ["--repo", repo, "--kit", kit, "--home", repo, "--host", "claude", "--profile", "plan=opus-high"];
      const first = cli(...args);
      assert.equal(first.status, 0, first.stderr);
      assert.doesNotMatch(first.stdout, /nothing changed/);
      const files = [".mcp.json", PIPELINE].map((f) => readFileSync(join(repo, f), "utf8"));
      const second = cli(...args);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout.trim().split("\n").at(-1), /^nothing changed$/);
      assert.match(second.stdout, /mcp: unchanged/);
      assert.match(second.stdout, /models: unchanged/);
      assert.match(second.stdout, /pipeline: unchanged/);
      assert.deepEqual([".mcp.json", PIPELINE].map((f) => readFileSync(join(repo, f), "utf8")), files);
    } finally {
      rmSync(kit, { recursive: true, force: true });
    }
  });
});
