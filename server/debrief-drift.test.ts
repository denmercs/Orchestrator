import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { renderDebrief } from "./debrief-render";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

const ROWS = ["New dependencies", "Shared modules", "Public interface", "Outside story scope"];
const pkg = (deps: Record<string, Record<string, string>>) => `${JSON.stringify({ name: "app", ...deps }, null, 2)}\n`;

// main has a package.json with one name per dependency kind; feature adds one more to each when `change`.
const repo = (change: boolean) => {
  const worktree = tmp("drift-repo-");
  git(worktree, "init", "-q", "-b", "main");
  writeFileSync(join(worktree, "package.json"), pkg({ dependencies: { old: "1" }, devDependencies: { oldDev: "1" }, peerDependencies: { oldPeer: "1" } }));
  writeFileSync(join(worktree, "a.ts"), "one\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "checkout", "-q", "-b", "feature");
  if (change) {
    writeFileSync(
      join(worktree, "package.json"),
      pkg({
        dependencies: { old: "1", fresh: "2" },
        devDependencies: { oldDev: "1", freshDev: "2" },
        peerDependencies: { oldPeer: "1", freshPeer: "2" },
      }),
    );
  } else writeFileSync(join(worktree, "a.ts"), "one\ntwo\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "work");
  return { worktree, head: git(worktree, "rev-parse", "HEAD") };
};

// main holds `base`, feature then writes `change` on top (path -> text); both are plain file maps.
const repoOf = (base: Record<string, string>, change: Record<string, string>, remove: string[] = []) => {
  const worktree = tmp("drift-repo-");
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(worktree, path)), { recursive: true });
      writeFileSync(join(worktree, path), text);
    }
  };
  git(worktree, "init", "-q", "-b", "main");
  write(base);
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "checkout", "-q", "-b", "feature");
  write(change);
  for (const path of remove) rmSync(join(worktree, path));
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "work");
  return { worktree, head: git(worktree, "rev-parse", "HEAD") };
};

const render = async (change: boolean) => renderRepo(repo(change));

const renderRepo = async ({ worktree, head }: { worktree: string; head: string }) => {
  const notesFile = join(tmp("n-"), "notes.json");
  writeFileSync(notesFile, JSON.stringify({ version: 1, summary: "s", stops: [], notes: [], boxes: [], built: [] }));
  const result = await renderDebrief({ worktree, base: "main", head, notesFile, outDir: join(tmp("out-"), "o") });
  const html = readFileSync(result.file, "utf8");
  const embedded = JSON.parse(/id="debrief-data">([\s\S]*?)<\/script>/.exec(html)![1]!);
  const drift = /<section id="drift">([\s\S]*?)<\/section>/.exec(html)![1]!;
  return { html, drift, data: embedded };
};

// The text of one drift row: from its <dt> title up to the next <dt>.
const row = (drift: string, title: string) => new RegExp(`<dt>${title}</dt><dd>([\\s\\S]*?)</dd>`).exec(drift)?.[1];

test("the Drift section lists new dependency names of every kind, linked to the changed package.json", async () => {
  // Act: feature adds one name to each dependency kind.
  const { html, drift, data } = await render(true);

  // Assert: new names listed and linked, old ones not, the other rows none, the link target exists.
  const deps = row(drift, "New dependencies")!;
  for (const name of ["fresh", "freshDev", "freshPeer"]) assert.ok(deps.includes(name), name);
  for (const name of ["old", "oldDev", "oldPeer"]) assert.ok(!deps.includes(`>${name}<`) && !deps.includes(`${name} `), name);
  assert.equal(deps.match(/href="#file-package\.json"/g)?.length, 3);
  for (const title of ROWS.slice(1, 3)) assert.match(row(drift, title)!, /none/i, title);
  // No state file here, so the story's scope can't be known.
  assert.match(row(drift, "Outside story scope")!, /unknown/);
  // The link has a target: one changed-files item carries the id.
  assert.equal(html.match(/id="file-package\.json"/g)?.length, 1);
  assert.deepEqual(Object.keys(data.drift).sort(), ["interface", "scope", "shared", "dependencies"].sort());
});

test("without a dependency change the first three Drift rows read none and scope is unknown", async () => {
  // Act: feature only edits a.ts, no dependency change.
  const { drift } = await render(false);

  // Assert: nothing to link, scope unknown without a state file.
  for (const title of ROWS.slice(0, 3)) assert.match(row(drift, title)!, /none/i, title);
  assert.match(row(drift, "Outside story scope")!, /unknown/);
  assert.ok(!drift.includes("href="));
});

test("Shared modules lists a changed shared/ file and a changed file an untouched file imports", async () => {
  // Arrange: lib/util.ts is imported by app.ts (untouched); lib/other.ts is imported but unchanged.
  const base = {
    "shared/x.ts": "one\n",
    "lib/util.ts": "one\n",
    "lib/other.ts": "one\n",
    "app.ts": 'import { u } from "./lib/util";\nimport { o } from "./lib/other.js";\n',
  };

  // Act
  const { drift } = await renderRepo(repoOf(base, { "shared/x.ts": "two\n", "lib/util.ts": "two\n" }));

  // Assert: both changed files are listed and linked; the importer is named; the unchanged lib/other.ts is not.
  const shared = row(drift, "Shared modules")!;
  assert.match(shared, /href="#file-shared\/x\.ts"/);
  assert.match(shared, /href="#file-lib\/util\.ts"[\s\S]*app\.ts/);
  assert.ok(!shared.includes("lib/other.ts"));
});

test("Shared modules reads none for a changed file nothing imports, or whose importer is in the diff", async () => {
  // Arrange: lib/solo.ts has no importer; lib/util.ts's only importer app.ts changes too.
  const base = { "lib/solo.ts": "one\n", "lib/util.ts": "one\n", "app.ts": 'import { u } from "./lib/util";\n', "notes/shared-ideas.ts": "one\n" };

  // Act
  const { drift } = await renderRepo(
    repoOf(base, { "lib/solo.ts": "two\n", "lib/util.ts": "two\n", "app.ts": 'import { u } from "./lib/util";\nu();\n', "notes/shared-ideas.ts": "two\n" }),
  );

  // Assert: a file name that merely contains "shared" is not a shared directory.
  assert.match(row(drift, "Shared modules")!, /none/i);
});

test("Public interface lists added and removed export names (a rename is both) and new config.json key paths", async () => {
  // Arrange: api.ts keeps one export, drops one, renames one, adds one; config.json gains a nested key.
  const base = {
    "api.ts": "export function keep() {}\nexport const gone = 1;\nexport class Old {}\n",
    "config.json": JSON.stringify({ a: 1, nested: { b: 2 }, list: [{ x: 1 }] }),
  };
  const change = {
    "api.ts": "export function keep() { return 1; }\nexport class Fresh {}\nexport type Added = string;\nexport { keep as alias };\n",
    "config.json": JSON.stringify({ a: 1, nested: { b: 2, c: 3 }, list: [{ x: 1, y: 2 }], top: true }),
  };

  // Act
  const { drift } = await renderRepo(repoOf(base, change));

  // Assert: names are split into added and removed, keys are dotted paths, arrays are not walked.
  const text = row(drift, "Public interface")!;
  assert.match(text, /href="#file-api\.ts"[\s\S]*added[\s\S]*Fresh/);
  assert.match(text, /added[\s\S]*Added/);
  assert.match(text, /added[\s\S]*alias/);
  assert.match(text, /removed[\s\S]*gone/);
  assert.match(text, /removed[\s\S]*Old/);
  assert.ok(!/removed[^<]*keep/.test(text));
  assert.match(text, /href="#file-config\.json"[\s\S]*nested\.c/);
  assert.match(text, /top/);
  assert.ok(!text.includes("list"));
});

test("Public interface lists all exports of an added file as added and of a deleted file as removed", async () => {
  // Act: new.ts is added, old.ts is deleted.
  const base = { "old.ts": "export const x = 1;\nexport default function () {}\nexport { p, q as r };\n" };
  const { drift } = await renderRepo(repoOf(base, { "new.ts": "export const y = 1;\nexport interface Shape {}\n" }, ["old.ts"]));

  // Assert
  const text = row(drift, "Public interface")!;
  assert.match(text, /href="#file-new\.ts"[\s\S]*added Shape, y<\/li>/);
  assert.match(text, /href="#file-old\.ts"[\s\S]*removed default, p, r, x<\/li>/);
});

test("Public interface lists exports added to a changed .mjs file and generator exports with a spaced star", async () => {
  // Arrange: a script and a generator module each gain an export.
  const base = { "tool.mjs": "export const a = 1;\n", "gen.ts": "export const g = 1;\n" };

  // Act
  const { drift } = await renderRepo(repoOf(base, { "tool.mjs": "export const a = 1;\nexport function run() {}\n", "gen.ts": "export const g = 1;\nexport function *walk() {}\n" }));

  // Assert
  const text = row(drift, "Public interface")!;
  assert.match(text, /href="#file-tool\.mjs"[\s\S]*added run<\/li>/);
  assert.match(text, /href="#file-gen\.ts"[\s\S]*added walk<\/li>/);
});

test("Public interface reads none when only function bodies change", async () => {
  // Arrange
  const base = { "api.ts": "export function keep() { return 1; }\n", "config.json": '{"a":1}' };

  // Act
  const { drift } = await renderRepo(repoOf(base, { "api.ts": "export function keep() { return 2; }\n", "config.json": '{"a":2}' }));

  // Assert
  assert.match(row(drift, "Public interface")!, /none/i);
});

// The plan is read from <worktree>/.harness/state.md on disk, so it is written after the commits.
const withPlan = (repoInfo: { worktree: string; head: string }, state: string) => {
  mkdirSync(join(repoInfo.worktree, ".harness"), { recursive: true });
  writeFileSync(join(repoInfo.worktree, ".harness", "state.md"), state);
  return repoInfo;
};
const PLAN = "# S\n\n## Plan\n\nDo it.\n\n**Files:** `a.ts`, `lib/`\n\n## Cycles\n\n- `elsewhere.ts` is not a plan path\n";

test("Outside story scope lists changed files the plan does not name, and reads none when all are named", async () => {
  // Arrange: the plan names a.ts and the folder lib/; the diff touches a.ts, lib/x.ts and b.ts.
  const base = { "a.ts": "one\n", "b.ts": "one\n", "lib/x.ts": "one\n" };

  // Act
  const outside = await renderRepo(withPlan(repoOf(base, { "a.ts": "two\n", "b.ts": "two\n", "lib/x.ts": "two\n" }), PLAN));
  const inside = await renderRepo(withPlan(repoOf(base, { "a.ts": "two\n", "lib/x.ts": "two\n" }), PLAN));

  // Assert: only b.ts is outside (a folder prefix covers lib/x.ts); with b.ts untouched the row is "none", not "unknown".
  const text = row(outside.drift, "Outside story scope")!;
  assert.match(text, /href="#file-b\.ts"/);
  assert.ok(!text.includes("a.ts") && !text.includes("lib/x.ts"));
  assert.match(row(inside.drift, "Outside story scope")!, /none/i);
});

test("Outside story scope says unknown when the plan names no paths or there is no state file", async () => {
  // Arrange: one repo has a plan with prose only; the other has no state file.
  const base = { "a.ts": "one\n" };
  const prose = withPlan(repoOf(base, { "a.ts": "two\n" }), "## Plan\n\nJust words.\n\n## Cycles\n");

  // Act
  const noPaths = await renderRepo(prose);
  const noFile = await renderRepo(repoOf(base, { "a.ts": "two\n" }));

  // Assert: unknown is not the same as none, and lists no files.
  for (const { drift } of [noPaths, noFile]) {
    const text = row(drift, "Outside story scope")!;
    assert.match(text, /unknown/);
    assert.ok(!/none/i.test(text) && !text.includes("href="));
  }
});
