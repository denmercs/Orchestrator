import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main, pickEntry, prepare, resolveCheckout } from "./testorch-mcp-launcher.mjs";

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "launcher-"));
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  let result;
  try {
    result = fn(home);
  } catch (error) {
    cleanup();
    throw error;
  }
  // An async body must finish before its temp dir goes away.
  if (result && typeof result.then === "function") return result.finally(cleanup);
  cleanup();
  return result;
}

// A fake installed plugin checkout: <home>/plugins/orchestrator/<id>/checkout/skills, stamped with an age in seconds.
function install(home, id, ageSeconds) {
  const checkout = join(home, "plugins", "orchestrator", id, "checkout");
  mkdirSync(join(checkout, "skills"), { recursive: true });
  const when = new Date(Date.now() - ageSeconds * 1000);
  utimesSync(join(checkout, "skills"), when, when);
  return checkout;
}

// Arrange: two installs, the older with an older mtime. Act: resolve. Assert: the newest id wins.
test("resolveCheckout picks the newest install id, so a plugin update is followed", () => {
  withHome((home) => {
    const old = install(home, "aaa", 600);
    const fresh = install(home, "bbb", 5);
    assert.equal(resolveCheckout({ argv: [], env: { PASEO_HOME: home } }), fresh);
    assert.notEqual(old, fresh);
  });
});

// Arrange: an install plus a config.json path. Act: resolve. Assert: the configured path wins.
test("resolveCheckout prefers config.json plugins.orchestrator.path over the install folders", () => {
  withHome((home) => {
    install(home, "bbb", 5);
    const pinned = join(home, "my-clone");
    mkdirSync(join(pinned, "skills"), { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { orchestrator: { path: pinned } } }));
    assert.equal(resolveCheckout({ argv: [], env: { PASEO_HOME: home } }), pinned);
  });
});

// Arrange: an install. Act: resolve with --kit. Assert: --kit wins.
test("resolveCheckout lets an explicit --kit beat config.json and the installs", () => {
  withHome((home) => {
    install(home, "bbb", 5);
    const kit = join(home, "explicit");
    assert.equal(resolveCheckout({ argv: ["--kit", kit], env: { PASEO_HOME: home } }), kit);
  });
});

// Arrange: an empty PASEO_HOME. Act: resolve. Assert: null.
test("resolveCheckout returns null when nothing is installed", () => {
  withHome((home) => assert.equal(resolveCheckout({ argv: [], env: { PASEO_HOME: home } }), null));
});

// A fake checkout whose test-orchestrator/ holds the given files (path -> content).
function fakeCheckout(home, files) {
  const checkout = install(home, "ccc", 1);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(checkout, "test-orchestrator", rel, ".."), { recursive: true });
    writeFileSync(join(checkout, "test-orchestrator", rel), text);
  }
  return checkout;
}
const BIN = join("dist", "bin", "testorch-mcp.js");
const collect = () => {
  const messages = [];
  return { messages, warn: (m) => messages.push(m) };
};
// start: records what would be spawned instead of running node.
const recorder = () => {
  const started = [];
  return { started, start: async (entry) => {
    started.push(entry);
    return 0;
  } };
};

// Arrange: a checkout with the bin and mcp.ts. Act: pick. Assert: the bin, no warning.
test("pickEntry uses the built bin and stays quiet", () => {
  withHome((home) => {
    const checkout = fakeCheckout(home, { [BIN]: "", "mcp.ts": "" });
    const { messages, warn } = collect();
    assert.equal(pickEntry(checkout, { warn }).file, join(checkout, "test-orchestrator", BIN));
    assert.deepEqual(messages, []);
  });
});

// Arrange: only mcp.ts. Act: pick. Assert: mcp.ts and one warning naming the missing bin.
test("pickEntry falls back to mcp.ts with a warning when the bin is missing", () => {
  withHome((home) => {
    const checkout = fakeCheckout(home, { "mcp.ts": "" });
    const { messages, warn } = collect();
    assert.equal(pickEntry(checkout, { warn }).file, join(checkout, "test-orchestrator", "mcp.ts"));
    assert.equal(messages.length, 1);
    assert.match(messages[0], /dist.*testorch-mcp\.js.*missing.*mcp\.ts/);
  });
});

// Arrange: no entry files. Act: pick. Assert: null.
test("pickEntry returns null when neither entry exists", () => {
  withHome((home) => assert.equal(pickEntry(fakeCheckout(home, {}), {}), null));
});

test("main runs the built bin of the resolved checkout and passes its exit code through", async () => {
  await withHome(async (home) => {
    // Arrange: a checkout with a built bin, and a start that reports exit code 7.
    const checkout = fakeCheckout(home, { [BIN]: "" });
    const started = [];
    // Act
    const code = await main([], { env: { PASEO_HOME: home }, warn: () => {}, start: async (entry) => {
      started.push(entry);
      return 7;
    } });
    // Assert
    assert.equal(code, 7);
    assert.equal(started[0].file, join(checkout, "test-orchestrator", BIN));
  });
});

// Arrange: no checkout, then a checkout with no entry. Act: main. Assert: exit 1 and a clear message each time.
test("main with no checkout, or a checkout with no entry, exits non-zero with a clear message", async () => {
  await withHome(async (home) => {
    const first = collect();
    assert.equal(await main([], { env: { PASEO_HOME: home }, warn: first.warn, start: async () => 0 }), 1);
    assert.match(first.messages[0], /no Orchestrator checkout.*--kit/);
    fakeCheckout(home, {});
    const second = collect();
    assert.equal(await main([], { env: { PASEO_HOME: home }, warn: second.warn, start: async () => 0 }), 1);
    assert.match(second.messages.at(-1), /neither .*testorch-mcp\.js nor mcp\.ts/);
  });
});

// Arrange: a checkout with build.mjs and no bin. Act: prepare with a recording run. Assert: npm install then node build.mjs in test-orchestrator/.
test("prepare runs npm install, then node build.mjs, inside test-orchestrator/", () => {
  withHome((home) => {
    const checkout = fakeCheckout(home, { "build.mjs": "" });
    const calls = [];
    const ok = prepare(checkout, { run: (command, args, cwd) => {
      calls.push([command, args, cwd]);
      return 0;
    }, warn: () => {} });
    const dir = join(checkout, "test-orchestrator");
    assert.equal(ok, true);
    assert.deepEqual(calls.map(([c, a, cwd]) => [c === process.execPath ? "node" : c, a, cwd]), [["npm", ["install"], dir], ["node", ["build.mjs"], dir]]);
  });
});

// Arrange: a checkout that already has the bin. Act: prepare. Assert: no command ran.
test("prepare does nothing when the bin already exists", () => {
  withHome((home) => {
    const checkout = fakeCheckout(home, { [BIN]: "", "build.mjs": "" });
    const calls = [];
    assert.equal(prepare(checkout, { run: (...a) => {
      calls.push(a);
      return 0;
    }, warn: () => {} }), true);
    assert.deepEqual(calls, []);
  });
});

// Arrange: no bin, and a fake build that writes it. Act: main. Assert: the built bin runs, with no fallback warning.
test("main builds a checkout without the bin, then runs the bin the build made", async () => {
  await withHome(async (home) => {
    const checkout = fakeCheckout(home, { "build.mjs": "", "mcp.ts": "" });
    const { started, start } = recorder();
    // The fake build writes the bin, as build.mjs would.
    const run = (_command, args) => {
      if (args[0] === "build.mjs") {
        mkdirSync(join(checkout, "test-orchestrator", "dist", "bin"), { recursive: true });
        writeFileSync(join(checkout, "test-orchestrator", BIN), "");
      }
      return 0;
    };
    const { messages, warn } = collect();
    assert.equal(await main([], { env: { PASEO_HOME: home }, warn, run, start }), 0);
    assert.equal(started[0].file, join(checkout, "test-orchestrator", BIN));
    assert.equal(messages.some((m) => /missing/.test(m)), false);
  });
});

test("after a failed build, the next start does not run the build again", async () => {
  await withHome(async (home) => {
    // Arrange: a checkout with no bin whose build always fails.
    fakeCheckout(home, { "build.mjs": "", "mcp.ts": "" });
    const calls = [];
    const run = (...a) => {
      calls.push(a);
      return 1;
    };
    const { start } = recorder();
    // Act: start twice.
    await main([], { env: { PASEO_HOME: home }, warn: () => {}, run, start });
    const afterFirst = calls.length;
    await main([], { env: { PASEO_HOME: home }, warn: () => {}, run, start });
    // Assert: the second start only falls back.
    assert.ok(afterFirst > 0);
    assert.equal(calls.length, afterFirst);
  });
});

// Arrange: no bin and a failing build. Act: main. Assert: mcp.ts runs, with the failed and missing warnings.
test("main falls back to mcp.ts when the build fails", async () => {
  await withHome(async (home) => {
    const checkout = fakeCheckout(home, { "build.mjs": "", "mcp.ts": "" });
    const { started, start } = recorder();
    const { messages, warn } = collect();
    await main([], { env: { PASEO_HOME: home }, warn, run: () => 1, start });
    assert.equal(started[0].file, join(checkout, "test-orchestrator", "mcp.ts"));
    assert.ok(messages.some((m) => /failed/.test(m)));
    assert.ok(messages.some((m) => /missing/.test(m)));
  });
});

// Arrange: a fake bin that prints and exits 3. Act: run the launcher as a real process. Assert: exit code 3 and the stdout come through.
test("the real launcher process runs a fake built bin and passes its exit code and stdout through", async () => {
  withHome((home) => {
    fakeCheckout(home, { [BIN]: "console.log('marker-from-bin'); process.exit(3);" });
    const script = fileURLToPath(new URL("./testorch-mcp-launcher.mjs", import.meta.url));
    const out = spawnSync(process.execPath, [script], { env: { ...process.env, PASEO_HOME: home }, encoding: "utf8", timeout: 20000 });
    assert.equal(out.status, 3, out.stderr);
    assert.match(out.stdout, /marker-from-bin/);
  });
});

const CLI_BIN = join("dist", "bin", "testorch.js");

// Arrange: a checkout with both built bins. Act: main with --cli test, then plain. Assert: the CLI bin gets `test`; the plain start is still the MCP bin with no args.
test("main --cli starts the testorch CLI bin with the args after it, while plain main still starts the MCP bin", async () => {
  await withHome(async (home) => {
    const checkout = fakeCheckout(home, { [BIN]: "", [CLI_BIN]: "" });
    const { started, start } = recorder();
    await main(["--cli", "test"], { env: { PASEO_HOME: home }, warn: () => {}, start });
    await main([], { env: { PASEO_HOME: home }, warn: () => {}, start });
    assert.equal(started[0].file, join(checkout, "test-orchestrator", CLI_BIN));
    assert.deepEqual(started[0].passArgs, ["test"]);
    assert.equal(started[1].file, join(checkout, "test-orchestrator", BIN));
    assert.deepEqual(started[1].passArgs ?? [], []);
  });
});

// Arrange: only cli.ts, and --kit among the args. Act: main --cli. Assert: cli.ts with a warning, and --kit and its value are not passed on.
test("main --cli falls back to cli.ts when dist is missing and strips --kit from the passed args", async () => {
  await withHome(async (home) => {
    const checkout = fakeCheckout(home, { "cli.ts": "" });
    const { started, start } = recorder();
    const { messages, warn } = collect();
    await main(["--cli", "test", "--kit", checkout, "--base", "main"], { env: { PASEO_HOME: home }, warn, start });
    assert.equal(started[0].file, join(checkout, "test-orchestrator", "cli.ts"));
    assert.deepEqual(started[0].passArgs, ["test", "--base", "main"]);
    assert.ok(messages.some((m) => /testorch\.js.*missing.*cli\.ts/.test(m)));
  });
});
