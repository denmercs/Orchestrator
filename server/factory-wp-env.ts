import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { FactorySlice } from "../shared/factory";
import { readFactory, writeSliceState } from "./factory-layout";
import { configuredRepoFolders } from "./factory-repo";

const run = promisify(execFile);

// Finds and removes the wp-env Docker stacks a worktree started. Each `wp-env start` makes a compose project under
// `~/.wp-env/<project>` (its containers, network, `mysql` and `user-home` volumes and two built images, about 2 GB),
// which outlives the worktree.
export type WpEnvPorts = {
  // The stack folders whose compose file mounts something from inside `worktree`.
  stacks(worktree: string): Promise<string[]>;
  // Takes one stack down with its volumes and built images, then deletes its folder. Throws when Docker refuses.
  remove(stack: string): Promise<void>;
};

const wpEnvHome = () => process.env.WP_ENV_HOME || join(homedir(), ".wp-env");
// Forward slashes, lower case, no trailing slash: compose files and state.md spell the same Windows path differently.
const norm = (path: string) => path.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");

// A folder too broad to be one slice's worktree: the user's home, anything above it, or a path that shallow would match
// every stack.
export function tooBroad(worktree: string): boolean {
  const folder = norm(resolve(worktree));
  const home = norm(homedir());
  return home === folder || home.startsWith(`${folder}/`) || folder.split("/").filter(Boolean).length < 3;
}

// Whether a compose file mounts the worktree itself or a path inside it: the character after the folder must end the
// name, so `par-003` never matches `par-003-fix`. `worktree` is absolute.
export function mountsWorktree(compose: string, worktree: string): boolean {
  const text = norm(compose);
  const folder = norm(worktree);
  for (let at = text.indexOf(folder); at !== -1; at = text.indexOf(folder, at + 1)) {
    const next = text[at + folder.length];
    if (next === undefined || next === "/" || next === ":" || next === '"' || next === "'" || /\s/.test(next)) return true;
  }
  return false;
}

export const defaultWpEnvPorts: WpEnvPorts = {
  async stacks(worktree) {
    const home = wpEnvHome();
    if (!existsSync(home)) return [];
    const found: string[] = [];
    for (const name of readdirSync(home)) {
      const compose = join(home, name, "docker-compose.yml");
      if (!existsSync(compose)) continue;
      try {
        if (mountsWorktree(readFileSync(compose, "utf8"), resolve(worktree))) found.push(join(home, name));
      } catch {
        // An unreadable stack is not this worktree's as far as we can tell.
      }
    }
    return found;
  },
  async remove(stack) {
    const project = stack.split(/[\\/]/).pop() ?? "";
    await run(
      "docker",
      ["compose", "-f", join(stack, "docker-compose.yml"), "-p", project, "down", "--volumes", "--rmi", "local", "--remove-orphans"],
      { cwd: stack, timeout: 180_000, windowsHide: true },
    );
    rmSync(stack, { recursive: true, force: true, maxRetries: 3 });
  },
};

// The slice has gone as far as it goes: merged, closed by the manager, `done` (an REA scout's audit-done), or at ready: ci
// with no PR (nothing to ship).
export const sliceFinished = ({ state }: FactorySlice) =>
  state.close || state.phase === "done" || Boolean(state.merged) || (state.ready === "ci" && !state.pr);

// Removes the wp-env stacks of every finished slice, once (`wp_env_cleaned`), and returns the stacks removed. It waits until
// the close pass has archived the slice's workspace, so a stack is never pulled from under a running agent. It never cleans
// a worktree an unfinished slice still names, a repo checkout (that stack is the human's) or a folder too broad to be a
// worktree. A stack Docker would not remove leaves the slice unmarked, so the next pass tries again.
export async function cleanFinishedWpEnvs(root: string, ports: WpEnvPorts = defaultWpEnvPorts): Promise<string[]> {
  const slices = readFactory(root).missions.flatMap((mission) => mission.slices);
  const keep = new Set([
    ...slices.filter((slice) => !sliceFinished(slice) && slice.state.worktree).map((slice) => norm(resolve(slice.state.worktree))),
    ...configuredRepoFolders(root, slices).map(norm),
  ]);
  const removed: string[] = [];
  for (const slice of slices) {
    const { worktree, workspace, archived, wp_env_cleaned } = slice.state;
    if (wp_env_cleaned || !worktree || !sliceFinished(slice)) continue;
    if (workspace && !archived) continue;
    if (tooBroad(worktree) || keep.has(norm(resolve(worktree)))) continue;
    try {
      for (const stack of await ports.stacks(worktree)) {
        await ports.remove(stack);
        removed.push(stack);
      }
      writeSliceState(root, slice.mission, slice.id, { wp_env_cleaned: true });
    } catch (error) {
      console.warn(`Slice ${slice.id}: could not remove its wp-env stack: ${String(error)}`);
    }
  }
  return removed;
}
