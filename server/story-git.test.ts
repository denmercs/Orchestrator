import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { nodeStub } from "../test-support/platform.mjs";

// A stub gh: `pr view` fails until `pr create` has run (or `open` exists), and each create's args are logged.
const ghDir = mkdtempSync(join(tmpdir(), "story-git-gh-"));
const ghOpen = join(ghDir, "open");
const ghCreates = join(ghDir, "creates.jsonl");
process.env.GH_BIN = nodeStub(
  ghDir,
  "gh.mjs",
  `import fs from "node:fs";
const [cmd, sub] = process.argv.slice(2);
if (cmd === "pr" && sub === "view") {
  if (!fs.existsSync(${JSON.stringify(ghOpen)})) process.exit(1);
  process.stdout.write(JSON.stringify({ number: 7, url: "https://pr/7", state: "OPEN" }));
} else if (cmd === "pr" && sub === "create") {
  fs.appendFileSync(${JSON.stringify(ghCreates)}, JSON.stringify(process.argv.slice(2)) + "\\n");
  fs.writeFileSync(${JSON.stringify(ghOpen)}, "");
} else process.exit(1);
`,
);
const { UnresolvedMerge, commitStory, failureText, forbiddenPaths, openStoryPr, pushStoryFix, uniqueBranch } = await import("./story-git");

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "story-git-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "init");
  return { dir, git, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("commits the agent's changes but never .harness/", async () => {
  const { dir, git, done } = repo();
  try {
    writeFileSync(join(dir, "search.ts"), "export const x = 1;\n");
    mkdirSync(join(dir, ".harness"));
    writeFileSync(join(dir, ".harness", "state.md"), "## Status\nimplement-done\n");

    assert.equal(await commitStory(dir, "S1: Cycle 1 — Parse"), true);
    assert.equal(git("log", "-1", "--format=%s"), "S1: Cycle 1 — Parse");
    assert.equal(git("show", "--name-only", "--format=", "HEAD"), "search.ts");
    assert.match(git("status", "--porcelain"), /\?\? \.harness\//);
  } finally {
    done();
  }
});

test("commits when .harness/ is in .git/info/exclude", async () => {
  const { dir, git, done } = repo();
  try {
    writeFileSync(join(dir, "search.ts"), "export const x = 1;\n");
    git("add", "search.ts");
    git("commit", "-q", "-m", "add search");
    writeFileSync(join(dir, ".git", "info", "exclude"), ".harness/\n");
    writeFileSync(join(dir, "search.ts"), "export const x = 2;\n");
    mkdirSync(join(dir, ".harness"));
    writeFileSync(join(dir, ".harness", "state.md"), "## Status\nimplement-done\n");

    assert.equal(await commitStory(dir, "S1: Cycle 1 — Parse"), true);
    assert.equal(git("show", "--name-only", "--format=", "HEAD"), "search.ts");
    assert.equal(git("status", "--porcelain"), "");
  } finally {
    done();
  }
});

test("nothing to commit is not an error", async () => {
  const { dir, git, done } = repo();
  try {
    assert.equal(await commitStory(dir, "S1: nothing"), false);
    assert.equal(git("rev-list", "--count", "HEAD"), "1");
  } finally {
    done();
  }
});

test("refuses to open a PR from the base branch or a detached HEAD", async () => {
  const { dir, done } = repo();
  try {
    await assert.rejects(openStoryPr(dir, { id: "S1", title: "x", jira: false, branch: "main", base: "origin/main" }), /Refusing/);
    await assert.rejects(openStoryPr(dir, { id: "S1", title: "x", jira: false, branch: "HEAD", base: "origin/main" }), /Refusing/);
  } finally {
    done();
  }
});

// A repo on a feature branch with an `origin` it can push to, and the stub gh reset.
function prRepo() {
  const r = repo();
  const remote = mkdtempSync(join(tmpdir(), "story-git-remote-"));
  execFileSync("git", ["init", "-q", "--bare", remote]);
  r.git("remote", "add", "origin", remote);
  r.git("checkout", "-q", "-b", "feature/s1");
  rmSync(ghOpen, { force: true });
  rmSync(ghCreates, { force: true });
  const created = () =>
    existsSync(ghCreates) ? readFileSync(ghCreates, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : [];
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
  return { ...r, created, flag, done: () => {
    r.done();
    return rmSync(remote, { recursive: true, force: true });
  } };
}

const prCases = [
  { name: "initiative story", input: { id: "S1", title: "Add search", jira: false }, title: "Add search", headline: "Story: S1 — Add search" },
  { name: "Jira ticket", input: { id: "DCD-1", title: "Add search", jira: true }, title: "DCD-1 | Add search", headline: "Jira: DCD-1 — Add search" },
];

for (const c of prCases) {
  test(`PR for a ${c.name}: title, and the headline above .harness/pr-body.md`, async () => {
    const { dir, created, flag, done } = prRepo();
    try {
      mkdirSync(join(dir, ".harness"));
      writeFileSync(join(dir, ".harness", "pr-body.md"), "## Purpose\nFind things.\n");
      const pr = await openStoryPr(dir, { ...c.input, branch: "feature/s1", base: "origin/main" });
      assert.deepEqual(pr, { number: 7, url: "https://pr/7" });
      const [args] = created();
      assert.equal(flag(args, "--title"), c.title);
      assert.equal(flag(args, "--body"), `${c.headline}\n\n## Purpose\nFind things.`);
    } finally {
      done();
    }
  });

  test(`PR for a ${c.name} without .harness/pr-body.md: the body is just the headline`, async () => {
    const { dir, created, flag, done } = prRepo();
    try {
      await openStoryPr(dir, { ...c.input, branch: "feature/s1", base: "origin/main" });
      const [args] = created();
      assert.equal(flag(args, "--title"), c.title);
      assert.equal(flag(args, "--body"), c.headline);
    } finally {
      done();
    }
  });
}

test("non-blocking review findings left unfixed are listed under the body from .harness/pr-body.md", async () => {
  const { dir, created, flag, done } = prRepo();
  try {
    mkdirSync(join(dir, ".harness"));
    writeFileSync(join(dir, ".harness", "pr-body.md"), "## Purpose\nFind things.\n");
    const unfixed = ["src/a.ts:3 — unclear name — rename", "src/b.ts:9 — long function — split"];
    await openStoryPr(dir, { id: "S1", title: "Add search", jira: false, branch: "feature/s1", base: "origin/main", unfixed });
    const [args] = created();
    assert.equal(
      flag(args, "--body"),
      "Story: S1 — Add search\n\n## Purpose\nFind things.\n\n## Not fixed in review (non-blocking)\n- src/a.ts:3 — unclear name — rename\n- src/b.ts:9 — long function — split",
    );
  } finally {
    done();
  }
});

test("leftovers are committed as \"Commit remaining changes\" before the PR opens", async () => {
  const { dir, git, done } = prRepo();
  try {
    writeFileSync(join(dir, "search.ts"), "export const x = 1;\n");
    await openStoryPr(dir, { id: "S1", title: "Add search", jira: false, branch: "feature/s1", base: "origin/main" });
    assert.equal(git("log", "-1", "--format=%s"), "Commit remaining changes");
  } finally {
    done();
  }
});

test("leftovers take the given subject, such as a reviewer's fixes", async () => {
  const { dir, git, done } = prRepo();
  try {
    writeFileSync(join(dir, "search.ts"), "export const x = 1;\n");
    const input = { id: "S1", title: "Add search", jira: false, branch: "feature/s1", base: "origin/main" };
    await openStoryPr(dir, { ...input, subject: "Guard the empty query" });
    assert.equal(git("log", "-1", "--format=%s"), "Guard the empty query");
  } finally {
    done();
  }
});

test("an already-open PR is returned as it is, without creating another", async () => {
  const { dir, created, done } = prRepo();
  try {
    writeFileSync(ghOpen, "");
    const pr = await openStoryPr(dir, { id: "S1", title: "Add search", jira: false, branch: "feature/s1", base: "origin/main" });
    assert.deepEqual(pr, { number: 7, url: "https://pr/7" });
    assert.deepEqual(created(), []);
  } finally {
    done();
  }
});

test("a branch with no commits over its base opens no PR and pushes nothing", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    git("push", "-q", "origin", "HEAD:refs/heads/main");
    git("fetch", "-q", "origin");
    assert.equal(await openStoryPr(dir, { id: "S1", title: "Add search", jira: false, branch: "feature/s1", base: "origin/main" }), null);
    assert.deepEqual(created(), []);
    assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
  } finally {
    done();
  }
});

test("forbiddenPaths keeps .harness files and debrief files, and drops look-alikes", () => {
  const forbidden = [".harness/state.md", "pkg/.harness/x", "debrief/notes.json", "a/debrief/b/debrief.html"];
  const allowed = ["notes.json", "src/debrief.ts", "debriefs/notes.json"];
  assert.deepEqual(forbiddenPaths([...allowed, ...forbidden]), forbidden);
});

// Commits `files` on the current branch, forcing past .gitignore the way a stray `git add -f` would.
function commitFiles(dir: string, git: (...args: string[]) => string, files: string[]) {
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "x\n");
  }
  git("add", "-f", ...files);
  git("commit", "-q", "-m", "add files");
}

const prInput = { id: "S1", title: "Add search", jira: false, branch: "feature/s1", base: "origin/main" };

test("a branch whose commits touch .harness/ is refused before any push", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    commitFiles(dir, git, ["search.ts", ".harness/state.md"]);
    let asked = false;
    await assert.rejects(
      openStoryPr(dir, prInput, async () => {
        asked = true;
        return true;
      }),
      /Refusing to push: .*\.harness\/state\.md/,
    );
    assert.equal(asked, false);
    assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
    assert.deepEqual(created(), []);
  } finally {
    done();
  }
});

test("a .harness file with a non-ASCII name is still refused", async () => {
  const { dir, git, done } = prRepo();
  try {
    commitFiles(dir, git, [".harness/café.md"]);
    await assert.rejects(openStoryPr(dir, prInput), /Refusing to push: \.harness\/café\.md touch/);
    assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
  } finally {
    done();
  }
});

test("a clean branch still pushes and opens its PR", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    commitFiles(dir, git, ["search.ts", "notes.json"]);
    assert.deepEqual(await openStoryPr(dir, prInput), { number: 7, url: "https://pr/7" });
    assert.match(git("ls-remote", "--heads", "origin", "feature/s1"), /refs\/heads\/feature\/s1/);
    assert.equal(created().length, 1);
  } finally {
    done();
  }
});

test("a debrief file is refused, and the base resolving does not let it through", async () => {
  const { dir, git, done } = prRepo();
  try {
    git("push", "-q", "origin", "HEAD:refs/heads/main");
    git("fetch", "-q", "origin");
    commitFiles(dir, git, ["x/debrief/debrief.html"]);
    await assert.rejects(openStoryPr(dir, prInput), /Refusing to push: x\/debrief\/debrief\.html touch/);
    assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
  } finally {
    done();
  }
});

test("a forbidden file committed and then deleted is still refused", async () => {
  const { dir, git, done } = prRepo();
  try {
    commitFiles(dir, git, ["debrief/notes.json"]);
    git("rm", "-q", "debrief/notes.json");
    git("commit", "-q", "-m", "drop it");
    await assert.rejects(openStoryPr(dir, prInput), /Refusing to push: debrief\/notes\.json/);
  } finally {
    done();
  }
});

test("the refusal names five paths and counts the rest", async () => {
  const { dir, git, done } = prRepo();
  try {
    commitFiles(dir, git, [1, 2, 3, 4, 5, 6, 7].map((n) => `.harness/f${n}.md`));
    await assert.rejects(
      openStoryPr(dir, prInput),
      (error: Error) => /f1\.md, .*f5\.md and 2 more touch \.harness\/ or a debrief file$/.test(error.message) && !error.message.includes("f6.md"),
    );
  } finally {
    done();
  }
});

// Marker lines are built here so this file carries none itself.
const markerOpen = `${"<".repeat(7)} HEAD`;

// Leaves `dir` mid-merge: feature/s1 and a side branch both added a.txt, and `git merge` stopped on the conflict.
function conflictingMerge(dir: string, git: (...args: string[]) => string) {
  writeFileSync(join(dir, "a.txt"), "feature\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "feature adds a");
  git("checkout", "-q", "-b", "side", "HEAD~1");
  writeFileSync(join(dir, "a.txt"), "side\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "side adds a");
  git("checkout", "-q", "feature/s1");
  assert.throws(() => git("merge", "side"));
}

test("a merge still in progress is refused: no commit, no push, no PR", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    conflictingMerge(dir, git);
    const head = git("rev-parse", "HEAD");
    await assert.rejects(openStoryPr(dir, prInput), (error: Error) => error instanceof UnresolvedMerge && /a\.txt/.test(error.message));
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
    assert.deepEqual(created(), []);
  } finally {
    done();
  }
});

test("a merge commit with no markers left opens the PR as before", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    conflictingMerge(dir, git);
    writeFileSync(join(dir, "a.txt"), "resolved\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "merge side");
    assert.deepEqual(await openStoryPr(dir, prInput), { number: 7, url: "https://pr/7" });
    assert.match(git("ls-remote", "--heads", "origin", "feature/s1"), /refs\/heads\/feature\/s1/);
    assert.equal(created().length, 1);
  } finally {
    done();
  }
});

test("a marker already committed on the branch is refused before any push", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    writeFileSync(join(dir, "b.txt"), `${markerOpen}\nours\n`);
    git("add", "b.txt");
    git("commit", "-q", "-m", "oops");
    await assert.rejects(openStoryPr(dir, prInput), (error: Error) => error instanceof UnresolvedMerge && /conflict markers in b\.txt/.test(error.message));
    assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
    assert.deepEqual(created(), []);
  } finally {
    done();
  }
});

test("a Markdown underline and a marker under .harness/ do not block the PR", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    writeFileSync(join(dir, "doc.md"), "Title\n=======\nbody\n");
    mkdirSync(join(dir, ".harness"), { recursive: true });
    writeFileSync(join(dir, ".harness", "state.md"), `${markerOpen}\n`);
    git("add", "doc.md");
    git("commit", "-q", "-m", "add doc");
    assert.deepEqual(await openStoryPr(dir, prInput), { number: 7, url: "https://pr/7" });
    assert.equal(created().length, 1);
  } finally {
    done();
  }
});

test("a marker in an untracked file is refused", async () => {
  const { dir, git, created, done } = prRepo();
  try {
    writeFileSync(join(dir, "new.txt"), `${markerOpen}\n`);
    await assert.rejects(openStoryPr(dir, prInput), (error: Error) => error instanceof UnresolvedMerge && /new\.txt/.test(error.message));
    assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
    assert.deepEqual(created(), []);
  } finally {
    done();
  }
});

// A feature branch already pushed to origin, the state a Fix CI agent starts from.
function pushedBranch() {
  const r = prRepo();
  writeFileSync(join(r.dir, "search.ts"), "export const x = 1;\n");
  r.git("add", "search.ts");
  r.git("commit", "-q", "-m", "add search");
  r.git("push", "-q", "-u", "origin", "feature/s1");
  return { ...r, remoteHead: () => r.git("ls-remote", "origin", "refs/heads/feature/s1") };
}

test("a Fix CI push with a marker in the working tree is refused and pushes nothing", async () => {
  const { dir, git, remoteHead, done } = pushedBranch();
  try {
    const before = remoteHead();
    writeFileSync(join(dir, "search.ts"), `${markerOpen}\nexport const x = 2;\n`);
    await assert.rejects(pushStoryFix(dir, "Fix CI"), (error: Error) => error instanceof UnresolvedMerge && /search\.ts/.test(error.message));
    assert.equal(git("log", "-1", "--format=%s"), "add search");
    assert.equal(remoteHead(), before);
  } finally {
    done();
  }
});

test("a Fix CI push in the middle of a rebase is refused and pushes nothing", async () => {
  const { dir, git, remoteHead, done } = pushedBranch();
  try {
    const before = remoteHead();
    writeFileSync(join(dir, "search.ts"), "export const x = 2;\n");
    git("commit", "-q", "-am", "feature edit");
    git("checkout", "-q", "-b", "side", "HEAD~2");
    writeFileSync(join(dir, "search.ts"), "export const x = 3;\n");
    git("add", "search.ts");
    git("commit", "-q", "-m", "side edit");
    assert.throws(() => git("rebase", "feature/s1"));
    await assert.rejects(pushStoryFix(dir, "Fix CI"), (error: Error) => error instanceof UnresolvedMerge && /rebase-(merge|apply) is still in progress/.test(error.message));
    assert.equal(remoteHead(), before);
  } finally {
    done();
  }
});

test("failureText keeps what the command printed and drops the command line", () => {
  const failed = Object.assign(new Error("Command failed: gh pr create --body <a long PR body>"), {
    stderr: "pull request create failed: GraphQL: No commits between main and feature/s1\n",
  });
  assert.equal(failureText(failed), "pull request create failed: GraphQL: No commits between main and feature/s1");
  assert.equal(failureText(Object.assign(new Error("timed out"), { stderr: "" })), "timed out");
  assert.equal(failureText("plain"), "plain");
});

test("uniqueBranch adds -2, -3 when the name exists locally or on origin", async () => {
  const { dir, git, done } = repo();
  const remote = mkdtempSync(join(tmpdir(), "story-git-remote-"));
  try {
    assert.equal(await uniqueBranch(dir, "dm/add-search"), "dm/add-search");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    git("remote", "add", "origin", remote);
    git("branch", "dm/add-search");
    git("push", "-q", "origin", "HEAD:refs/heads/dm/add-search-2");
    git("fetch", "-q", "origin");
    assert.equal(await uniqueBranch(dir, "dm/add-search"), "dm/add-search-3");
    assert.equal(await uniqueBranch(dir, "dm/other"), "dm/other");
  } finally {
    done();
    rmSync(remote, { recursive: true, force: true });
  }
});
