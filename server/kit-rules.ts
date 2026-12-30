import { existsSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import { REPO_PIPELINE_FILE, parseRepoPipeline } from "../shared/repo-pipeline";
import { kitRulesDir } from "./kit-source";
import { addGitExcludes, isTracked } from "./skill-sources";

// Where a story agent finds the rules: Claude Code reads .claude/rules/ and Kiro reads .kiro/steering/, both only
// for `.md` files, so the kit's `.mdc` files are copied under an `orchestrator/` folder the plugin owns.
const TARGETS = [".claude/rules/orchestrator", ".kiro/steering/orchestrator"];

// The repo's `"rules"` from `.orchestrator/pipeline.json`. `names` is null when the repo sets no key (no file, or a
// file without it), which is different from `[]`: an empty list is a choice to have none. `error` is the parse error
// of a broken file, in which case `names` says nothing.
export function repoRules(cwd: string): { names: string[] | null; error: string | null } {
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return { names: null, error: null };
  const { override, error } = parseRepoPipeline(readFileSync(file, "utf8"));
  return { names: override?.rules ?? null, error };
}

export type PreparedRules = { written: string[]; warnings: string[] };

type Inspected = { safe: true; exists: boolean } | { safe: false; warning: string };

// Can the plugin write at `target`? The folders on the way come from the repo, so a committed symlink (`.claude ->
// somewhere/else`) would otherwise send the rm and the copies outside the worktree. Look at every component from the
// worktree down, without following links: all that exist must be real folders, and the deepest one's real path must
// stay inside the worktree's real path. `exists` says whether the target folder itself is there.
async function inspectTarget(worktree: string, target: string): Promise<Inspected> {
  try {
    let current = worktree;
    let exists = true;
    for (const part of target.split("/")) {
      const next = join(current, part);
      const info = await lstat(next).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info) {
        exists = false;
        break;
      }
      if (info.isSymbolicLink()) return { safe: false, warning: `${target} goes through a symlink; left it alone.` };
      if (!info.isDirectory()) return { safe: false, warning: `${target} goes through something that is not a folder; left it alone.` };
      current = next;
    }
    const root = await realpath(worktree);
    const real = await realpath(current);
    if (real !== root && !real.startsWith(root + sep)) {
      return { safe: false, warning: `${target} resolves outside the worktree; left it alone.` };
    }
    return { safe: true, exists };
  } catch (error) {
    return { safe: false, warning: `${target} could not be checked (${error instanceof Error ? error.message : String(error)}); left it alone.` };
  }
}

// Copy the rules the repo lists into the story worktree and keep them out of git. Never throws on a rule or a
// folder problem: each one becomes a warning, so a typo in `"rules"` never fails a step.
//
// - No `"rules"` key: nothing is written and git is not asked anything unless an orchestrator folder is already there
//   (left by an earlier list), in which case it is removed, so dropping the key cleans up.
// - A broken pipeline.json, or a kit folder that can't be found: one warning, and the copies an earlier step wrote
//   stay as they were.
// - A folder that goes through a symlink or a file, or holds committed files, belongs to the repo and is left alone.
export async function prepareRules(worktree: string, rulesDir?: string): Promise<PreparedRules> {
  const { names, error: readError } = repoRules(worktree);
  if (readError) return { written: [], warnings: [`Could not read ${REPO_PIPELINE_FILE}: ${readError}; rules left as they were.`] };
  const warnings: string[] = [];
  const targets: string[] = [];
  for (const target of TARGETS) {
    const found = await inspectTarget(worktree, target);
    // Without a key there is nothing to say about a folder we would only have cleaned up.
    if (!found.safe) {
      if (names) warnings.push(found.warning);
      continue;
    }
    if (!names && !found.exists) continue;
    if (await isTracked(worktree, target)) {
      if (names) warnings.push(`${target} is committed in this repo; left it alone.`);
      continue;
    }
    targets.push(target);
  }
  if (!names) {
    for (const target of targets) await rm(join(worktree, target), { recursive: true, force: true });
    return { written: [], warnings };
  }
  let kit: string | undefined;
  if (names.length > 0) {
    try {
      kit = rulesDir ?? kitRulesDir();
    } catch (error) {
      return { written: [], warnings: [...warnings, `Kit rules not copied: ${error instanceof Error ? error.message : String(error)}`] };
    }
  }
  const known = kit === undefined ? [] : names.filter((name) => existsSync(join(kit, `${name}.mdc`)));
  for (const name of names) {
    if (!known.includes(name)) warnings.push(`rule ${name} is not in the kit's rules/; skipped.`);
  }
  for (const target of targets) {
    // Wipe and rewrite, so a rule dropped from the list (or an emptied list) disappears on the next step. This is
    // reached only with a readable list and a found kit folder; the cases that keep the old copies returned above.
    await rm(join(worktree, target), { recursive: true, force: true });
    if (kit === undefined || known.length === 0) continue;
    await mkdir(join(worktree, target), { recursive: true });
    for (const name of known) await copyFile(join(kit, `${name}.mdc`), join(worktree, target, `${name}.md`));
  }
  if (known.length > 0 && targets.length > 0) {
    await addGitExcludes(worktree, targets.map((target) => `/${target}/`), "Orchestrator rules (copied per story)").catch((error) => {
      warnings.push(`Could not hide copied rules from git: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return { written: known, warnings };
}

// The kit's engineering principles, for the step prompts. "" when the file is missing or unreadable (a kit that
// predates it), so a prompt without it stays as it was.
export function engineeringPrinciples(rulesDir?: string): string {
  try {
    return readFileSync(join(rulesDir ?? kitRulesDir(), "engineering.md"), "utf8");
  } catch {
    return "";
  }
}
