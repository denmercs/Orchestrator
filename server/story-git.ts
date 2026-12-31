import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { prHeadline, prTitle } from "../shared/naming";
import { gh, prForBranch } from "./pr-checks";

// The mechanical git and GitHub steps of a story. These used to be agent steps; they never needed
// judgment, so the plugin runs them itself and only spends a model on writing and reviewing code.

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[], timeout = 60_000) {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

export async function currentBranch(cwd: string) {
  return git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

// `name`, or `name-2`, `name-3`… when that branch already exists here or on origin.
export async function uniqueBranch(cwd: string, name: string) {
  const exists = async (ref: string) =>
    git(cwd, ["show-ref", "--verify", "--quiet", ref]).then(
      () => true,
      () => false,
    );
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    if (!(await exists(`refs/heads/${candidate}`)) && !(await exists(`refs/remotes/origin/${candidate}`))) return candidate;
  }
}

// Commits everything the agent changed outside .harness/, the story's working folder. Returns false
// when there was nothing to commit. Stages all, then unstages .harness: an exclude pathspec makes git
// exit 1 when .harness is itself ignored (.git/info/exclude), even though it staged the rest.
export async function commitStory(cwd: string, message: string) {
  await git(cwd, ["add", "-A"]);
  await git(cwd, ["reset", "-q", "--", ".harness"]);
  const staged = await git(cwd, ["diff", "--cached", "--name-only"]);
  if (!staged) {
    return false;
  }
  await git(cwd, ["commit", "-m", message]);
  return true;
}

// The working tree is mid-merge, mid-rebase or carries conflict markers: committing it would ship a
// half-resolved merge. The message names the problem and the files.
export class UnresolvedMerge extends Error {
  constructor(why: string) {
    super(`Unresolved merge: ${why}`);
  }
}

const IN_PROGRESS = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
// A conflict marker line: seven < or > at the start of a line, then a space or the end. A lone ======= is
// left alone (a Markdown heading underline); a real conflict always has one of these two beside it.
const MARKER = "^(<{7}|>{7})( |$)";

// Why `cwd` must not be committed or pushed yet, as text; null when it is clean. Looks for an operation in
// progress, unmerged paths, and conflict markers in the files `add -A` would stage (never .harness/).
export async function unresolvedMerge(cwd: string) {
  const problems: string[] = [];
  const paths = (await git(cwd, ["rev-parse", ...IN_PROGRESS.flatMap((name) => ["--git-path", name])])).split("\n");
  IN_PROGRESS.forEach((name, i) => {
    if (existsSync(resolve(cwd, paths[i] ?? ""))) problems.push(`${name === "MERGE_HEAD" ? "a merge" : name} is still in progress`);
  });
  const unmerged = await git(cwd, ["diff", "--name-only", "--diff-filter=U"]);
  if (unmerged) problems.push(`unmerged files: ${unmerged.split("\n").join(", ")}`);
  // git grep exits 1 when nothing matches.
  const marked = await git(cwd, ["grep", "-lIE", "--untracked", "--exclude-standard", "-e", MARKER, "--", ".", ":(exclude).harness"]).catch(
    (error: { code?: number }) => {
      if (error.code === 1) return "";
      throw error;
    },
  );
  if (marked) problems.push(`conflict markers in ${marked.split("\n").join(", ")}`);
  return problems.length ? problems.join("; ") : null;
}

async function assertResolved(cwd: string) {
  const problem = await unresolvedMerge(cwd);
  if (problem) throw new UnresolvedMerge(problem);
}

// A caller's check refused the push (the guardrail policy); it has already recorded why.
export class PushRefused extends Error {
  constructor() {
    super("The push was refused by a guardrail.");
  }
}

// Commits a Fix CI agent's work and pushes it to the open PR's branch. Never force-pushes.
// `beforePush` runs after the commit; false throws PushRefused and nothing is pushed.
export async function pushStoryFix(cwd: string, message: string, beforePush?: () => Promise<boolean>) {
  await assertResolved(cwd);
  const committed = await commitStory(cwd, message);
  if (committed) {
    if (beforePush && !(await beforePush())) throw new PushRefused();
    await git(cwd, ["push"], 120_000);
  }
  return committed;
}

// What a failed git or gh call said, without the command line: execFile's message repeats every
// argument, PR body included. Falls back to the message when the command printed nothing.
export function failureText(error: unknown) {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
  return error instanceof Error ? error.message : String(error);
}

export type OpenedPr = { number: number; url: string };

// How many commits HEAD has that `base` doesn't; null when `base` doesn't resolve here.
async function commitsAhead(cwd: string, base: string) {
  return git(cwd, ["rev-list", "--count", `${base}..HEAD`]).then(Number, () => null);
}

// The paths no story PR may carry: anything under a .harness/ folder, and a debrief's own output
// (debrief.html, notes.json) inside a debrief/ folder.
export function forbiddenPaths(paths: string[]) {
  return paths.filter((path) => {
    if (/(^|\/)\.harness\//.test(path)) return true;
    return /(^|\/)debrief\/(.*\/)?(debrief\.html|notes\.json)$/.test(path);
  });
}

// Every path any commit on HEAD touched over `base`, so a file added and later deleted still shows (its
// content would be pushed). When `base` doesn't resolve, the commits no remote has yet: that skips commits
// already on any remote-tracking ref, so a forbidden file pushed earlier by hand isn't caught on a re-push.
// NUL-separated (-z) so git doesn't quote paths with non-ASCII or special characters.
async function touchedPaths(cwd: string, base: string, baseResolves: boolean) {
  const range = baseResolves ? [`${base}..HEAD`] : ["HEAD", "--not", "--remotes"];
  const out = await git(cwd, ["log", "-z", "--format=", "--name-only", ...range]);
  return [...new Set(out.split("\0").filter(Boolean))];
}

// Commits leftovers (under `subject` when given), pushes the branch and opens the PR (or keeps the one
// already open). Returns null, without pushing, when the branch has no commits over its base: the work was
// already there, and gh refuses a PR with no commits. `unfixed` is the non-blocking review findings still
// open after the last review round; the body lists them.
export async function openStoryPr(
  cwd: string,
  input: { id: string; title: string; jira: boolean; branch: string; base: string; subject?: string; unfixed?: string[]; draft?: boolean },
  beforePush?: () => Promise<boolean>,
): Promise<OpenedPr | null> {
  const base = input.base.replace(/^origin\//, "");
  if (!input.branch || input.branch === "HEAD" || input.branch === base) {
    throw new Error(`Refusing to open a PR from "${input.branch || "no branch"}".`);
  }
  await assertResolved(cwd);
  await commitStory(cwd, input.subject ?? "Commit remaining changes");
  const ahead = await commitsAhead(cwd, input.base);
  if (ahead === 0) {
    return null;
  }
  const forbidden = forbiddenPaths(await touchedPaths(cwd, input.base, ahead !== null));
  if (forbidden.length) {
    const more = forbidden.length > 5 ? ` and ${forbidden.length - 5} more` : "";
    throw new Error(`Refusing to push: ${forbidden.slice(0, 5).join(", ")}${more} touch .harness/ or a debrief file`);
  }
  if (beforePush && !(await beforePush())) throw new PushRefused();
  await git(cwd, ["push", "-u", "origin", input.branch], 120_000);
  const existing = await prForBranch(cwd, input.branch);
  if (existing) {
    return existing;
  }
  const bodyFile = join(cwd, ".harness", "pr-body.md");
  const written = existsSync(bodyFile) ? readFileSync(bodyFile, "utf8").trim() : "";
  const unfixed = input.unfixed?.length
    ? `## Not fixed in review (non-blocking)\n${input.unfixed.map((line) => `- ${line}`).join("\n")}`
    : "";
  const body = [written, unfixed].filter(Boolean).join("\n\n");
  const headline = prHeadline(input);
  await gh(
    [
      "pr",
      "create",
      "--base",
      base,
      "--head",
      input.branch,
      "--title",
      prTitle(input),
      "--body",
      body ? `${headline}\n\n${body}` : headline,
      // A draft while the local full browser suite runs; the plugin marks it ready once that passes.
      ...(input.draft ? ["--draft"] : []),
    ],
    cwd,
    60_000,
  );
  const opened = await prForBranch(cwd, input.branch);
  if (!opened) {
    throw new Error(`gh created the PR but it is not visible for ${input.branch}.`);
  }
  return opened;
}
