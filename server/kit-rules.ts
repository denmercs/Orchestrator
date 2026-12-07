import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { REPO_PIPELINE_FILE, parseRepoPipeline, rulesOf } from "../shared/repo-pipeline";
import { kitRulesDir } from "./kit-source";
import { addGitExcludes, isTracked } from "./skill-sources";

// Where a story agent finds the rules: Claude Code reads .claude/rules/ and Kiro reads .kiro/steering/, both only
// for `.md` files, so the kit's `.mdc` files are copied under an `orchestrator/` folder the plugin owns.
const TARGETS = [".claude/rules/orchestrator", ".kiro/steering/orchestrator"];

// The repo's `"rules"` from `.orchestrator/pipeline.json`: bare kit rule names, or [] when it lists none (or the
// file is missing or broken, which leaves the repo as it is today).
export function repoRules(cwd: string): string[] {
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return [];
  return rulesOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

export type PreparedRules = { written: string[]; warnings: string[] };

// Copy the rules the repo lists into the story worktree and keep them out of git. Never throws on a rule or a
// folder problem: each one becomes a warning, so a typo in `"rules"` never fails a step. An orchestrator folder
// that holds committed files belongs to the repo and is left alone.
export async function prepareRules(worktree: string, rulesDir?: string): Promise<PreparedRules> {
  const names = repoRules(worktree);
  const warnings: string[] = [];
  const targets: string[] = [];
  for (const target of TARGETS) {
    if (await isTracked(worktree, target)) warnings.push(`${target} is committed in this repo; left it alone.`);
    else targets.push(target);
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
    // Wipe and rewrite, so a rule dropped from the list (or an emptied list) disappears on the next step.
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
