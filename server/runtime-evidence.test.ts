import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readCycles } from "../shared/story-method";
import { canStartApp, prepareRuntime, prepareStepRuntime, readEvidence, runtimeFailure, storyPaths } from "./runtime-evidence";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function put(dir: string, file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text, "utf8");
}

// A throwaway repo with one commit on `main` and a `story` branch checked out.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "runtime-evidence-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  // .harness/ is local state, kept out of git the way the plugin does it
  appendFileSync(join(dir, ".git", "info", "exclude"), ".harness/\n");
  put(dir, "README.md", "hello\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "story");
  return dir;
}

function commitAll(dir: string, message = "work") {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}

// Points the kit lookup at this checkout, whose skills/ folder holds the real run-the-app skill.
async function withKit<T>(run: () => Promise<T>): Promise<T> {
  const saved = process.env.PASEO_HOME;
  const home = mkdtempSync(join(tmpdir(), "runtime-home-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { orchestrator: { path: process.cwd() } } }));
  process.env.PASEO_HOME = home;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
}

const evidence = (dir: string, name: string, body: object) =>
  put(dir, `.harness/evidence/${name}`, JSON.stringify(body));

test("storyPaths unions the branch diff, uncommitted files and the Plan's Files", () => {
  const dir = repo();
  try {
    // Arrange: one committed change, one uncommitted, one untracked, one only named in the Plan
    put(dir, "src/committed.ts", "a");
    commitAll(dir);
    put(dir, "README.md", "changed\n");
    put(dir, "src/new.css", "b");
    put(
      dir,
      ".harness/state.md",
      "## Plan\nSomething.\n\n**Files:**\n- `src/Planned.tsx` (new): the page\n- `shared/x.ts`: helper\n\n**Calls:**\n- `not/a/file.ts`\n\n## Cycles\n",
    );

    // Act
    const paths = storyPaths(dir, "main");

    // Assert
    assert.deepEqual(
      paths.sort(),
      ["README.md", "shared/x.ts", "src/Planned.tsx", "src/committed.ts", "src/new.css"].sort(),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("storyPaths with no changes and no plan is empty", () => {
  const dir = repo();
  try {
    assert.deepEqual(storyPaths(dir, "main"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const NO_START = "no start/dev/preview script, no playwright.config.*, and no appUrl in .orchestrator/pipeline.json";

test("canStartApp says why not when the repo has no way to start the app", () => {
  const dir = repo();
  try {
    // Arrange: a package.json with no start-like script
    put(dir, "package.json", JSON.stringify({ scripts: { test: "x" } }));
    // Act / Assert
    assert.deepEqual(canStartApp(dir), { canStart: false, reason: NO_START });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canStartApp accepts a start, dev or preview script", () => {
  const dir = repo();
  try {
    for (const script of ["start", "dev", "preview"]) {
      // Arrange
      put(dir, "package.json", JSON.stringify({ scripts: { [script]: "node ." } }));
      // Act / Assert
      assert.equal(canStartApp(dir).canStart, true, script);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canStartApp counts an unreadable package.json as no start script", () => {
  const dir = repo();
  try {
    // Arrange
    put(dir, "package.json", "{ not json");
    // Act / Assert
    assert.equal(canStartApp(dir).canStart, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canStartApp accepts a playwright config", () => {
  const dir = repo();
  try {
    // Arrange
    put(dir, "playwright.config.ts", "export default {}");
    // Act / Assert
    assert.equal(canStartApp(dir).canStart, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canStartApp accepts an appUrl in pipeline.json", () => {
  const dir = repo();
  try {
    // Arrange
    put(dir, ".orchestrator/pipeline.json", JSON.stringify({ appUrl: "http://localhost:3000" }));
    // Act / Assert
    assert.equal(canStartApp(dir).canStart, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("implement on a UI story copies run-the-app under .harness, keeps it out of git and returns runApp", async () => {
  const dir = repo();
  try {
    put(dir, "src/App.tsx", "x");
    commitAll(dir);

    const result = await withKit(() => prepareRuntime(dir, "implement", { base: "main" }));

    assert.deepEqual(result, { runApp: true });
    assert.equal(
      readFileSync(join(dir, ".harness/skills/run-the-app/scripts/run-the-app.mjs"), "utf8"),
      readFileSync(join(process.cwd(), "skills/implement/run-the-app/scripts/run-the-app.mjs"), "utf8"),
    );
    assert.equal(git(dir, "status", "--porcelain"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the copied run-the-app skill leaves out its test and live-smoke files but keeps the device script", async () => {
  const dir = repo();
  try {
    put(dir, "src/App.tsx", "x");
    commitAll(dir);

    await withKit(() => prepareRuntime(dir, "implement", { base: "main" }));

    const scripts = join(dir, ".harness/skills/run-the-app/scripts");
    assert.ok(existsSync(join(scripts, "run-on-device.mjs")));
    assert.ok(!existsSync(join(scripts, "run-on-device.live.mjs")));
    assert.ok(!existsSync(join(scripts, "run-on-device.test.mjs")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("implement on a non-UI story, or with uiGlobs false, returns nothing and copies nothing", async () => {
  const dir = repo();
  try {
    put(dir, "server/api.ts", "x");
    commitAll(dir);
    assert.deepEqual(await withKit(() => prepareRuntime(dir, "implement", { base: "main" })), {});
    assert.equal(existsSync(join(dir, ".harness/skills/run-the-app")), false);

    put(dir, "src/App.tsx", "x");
    put(dir, ".orchestrator/pipeline.json", JSON.stringify({ uiGlobs: false }));
    assert.deepEqual(await withKit(() => prepareRuntime(dir, "implement", { base: "main" })), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("steps other than implement and review get nothing", async () => {
  const dir = repo();
  try {
    put(dir, "src/App.tsx", "x");
    commitAll(dir);
    for (const step of ["plan", "pr", "fix"]) {
      assert.deepEqual(await withKit(() => prepareRuntime(dir, step, { base: "main" })), {}, step);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review on a UI story with no evidence and no way to start the app is not-run with the reason", async () => {
  const dir = repo();
  try {
    // Arrange: a UI file, no start script
    put(dir, "src/App.tsx", "x");
    commitAll(dir);
    // Act
    const result = await prepareRuntime(dir, "review", { base: "main" });
    // Assert
    assert.equal(result.evidence?.status, "not-run");
    assert.match(result.evidence?.reason ?? "", /no start\/dev\/preview script/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review on a UI story with no evidence fails as missing when the app can start", async () => {
  const dir = repo();
  try {
    // Arrange
    put(dir, "src/App.tsx", "x");
    put(dir, "package.json", JSON.stringify({ scripts: { dev: "vite" } }));
    commitAll(dir);
    // Act
    const result = await prepareRuntime(dir, "review", { base: "main" });
    // Assert
    assert.equal(result.evidence?.status, "fail");
    assert.match(result.evidence?.reason ?? "", /missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review on a non-UI story has no verdict even with no evidence", async () => {
  const dir = repo();
  try {
    put(dir, "package.json", JSON.stringify({ scripts: { dev: "vite" } }));
    put(dir, "server/api.ts", "x");
    commitAll(dir);
    assert.deepEqual(await prepareRuntime(dir, "review", { base: "main" }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A committed UI story that can start the app, and its head sha.
function uiRepo() {
  const dir = repo();
  put(dir, "src/App.tsx", "x");
  put(dir, "package.json", JSON.stringify({ scripts: { dev: "vite" } }));
  commitAll(dir);
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

test("review fails evidence taken at another commit as stale", async () => {
  const { dir } = uiRepo();
  try {
    // Arrange
    evidence(dir, "run-1.json", { sha: "0".repeat(40), tree: "1".repeat(40), ok: true });
    // Act
    const result = await prepareRuntime(dir, "review", { base: "main" });
    // Assert
    assert.match(result.evidence?.reason ?? "", /stale/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review fails evidence at head that is not ok, with its reason", async () => {
  const { dir, sha } = uiRepo();
  try {
    // Arrange
    evidence(dir, "run-2.json", { sha, ok: false, reason: "console error: boom" });
    // Act
    const result = await prepareRuntime(dir, "review", { base: "main" });
    // Assert
    assert.deepEqual(result.evidence, { status: "fail", reason: "console error: boom" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review passes ok evidence taken at head's sha", async () => {
  const { dir, sha } = uiRepo();
  try {
    // Arrange
    evidence(dir, "run-2.json", { sha, ok: true });
    // Act
    const result = await prepareRuntime(dir, "review", { base: "main" });
    // Assert
    assert.deepEqual(result.evidence, { status: "pass" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readEvidence tags each file with its name and marks a file that is not valid JSON", () => {
  const dir = repo();
  try {
    // Arrange
    evidence(dir, "run-a.json", { ok: true });
    put(dir, ".harness/evidence/run-b.json", "{ nope");
    // Act
    const files = readEvidence(dir);
    // Assert
    assert.deepEqual(files.map((f) => [f.file, f.invalid ?? false]), [["run-a.json", false], ["run-b.json", true]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review fails on an unparseable evidence file even next to a good one at head", async () => {
  const { dir, sha } = uiRepo();
  try {
    // Arrange
    evidence(dir, "run-1.json", { sha, ok: true });
    put(dir, ".harness/evidence/run-2.json", "{ nope");
    // Act
    const result = await prepareRuntime(dir, "review", { base: "main" });
    // Assert
    assert.equal(result.evidence?.status, "fail");
    assert.match(result.evidence?.reason ?? "", /run-2\.json is not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cycle agent runs the app only on the last unticked cycle", async () => {
  const { dir } = uiRepo();
  try {
    // Arrange: cycle 1 is ticked, 2 and 3 are not
    const state = "## Cycles\n- [x] Cycle 1 — a: t → c\n- [ ] Cycle 2 — b: t → c\n- [ ] Cycle 3 — c: t → c\n";
    const [, second, third] = readCycles(state);
    // Act
    const earlier = await withKit(() => prepareStepRuntime(dir, "implement", { base: "main", state, cycle: second }));
    const last = await withKit(() => prepareStepRuntime(dir, "implement", { base: "main", state, cycle: third }));
    // Assert
    assert.deepEqual(earlier, {});
    assert.deepEqual(last, { runApp: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtimeFailure gives Review a failing verdict naming the error, and other steps nothing", () => {
  // Arrange / Act
  const review = runtimeFailure("review", new Error("git exploded"));
  const implement = runtimeFailure("implement", new Error("git exploded"));
  // Assert
  assert.equal(review.evidence?.status, "fail");
  assert.match(review.evidence?.reason ?? "", /git exploded/);
  assert.deepEqual(implement, {});
});

test("evidence written with the worktree's tree passes after the commit, and goes stale once files change", async () => {
  const dir = repo();
  try {
    put(dir, "src/App.tsx", "x");
    put(dir, "package.json", JSON.stringify({ scripts: { dev: "vite" } }));
    // The tree run-the-app records before the plugin commits: everything outside .harness/
    git(dir, "add", "-A");
    const staged = git(dir, "write-tree");
    evidence(dir, "run-1.json", { sha: git(dir, "rev-parse", "HEAD"), tree: staged, ok: true });
    commitAll(dir);
    assert.equal(git(dir, "rev-parse", "HEAD^{tree}"), staged);

    assert.deepEqual((await prepareRuntime(dir, "review", { base: "main" })).evidence, { status: "pass" });

    put(dir, "src/App.tsx", "changed");
    commitAll(dir, "later");
    assert.match((await prepareRuntime(dir, "review", { base: "main" })).evidence?.reason ?? "", /stale/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
