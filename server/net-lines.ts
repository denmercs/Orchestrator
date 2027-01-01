import { writeFrontmatter } from "./harness-layout";
import { isCheckout, type StoryFile } from "./initiative-loop/common";
import { mergedDiff } from "./memory-upkeep";

// SC-7's baseline: the size of the codebase on 2026-12-11, as the gap register states it.
export const SC7_BASELINE = 66_000;

// What does not count as source: tests (fixtures and snapshots too), docs, lockfiles, generated output.
export const TEST_FILE_RULES = [/(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)(test-support|__tests__|tests?)\//];
export const NOT_SOURCE = [
  ...TEST_FILE_RULES,
  /(^|\/)(fixtures|dist)\//,
  /\.(md|mdx|txt|snap|map)$/,
  /\.min\.js$/,
  /(^|\/)(docs|\.harness)\//,
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb|[^/]+\.lock)$/,
];

export const countsAsSource = (path: string): boolean => !NOT_SOURCE.some((pattern) => pattern.test(path));

// Net source lines (added minus removed) from `git diff --numstat` text; binary rows (`-`) have no counts.
export function netLinesOf(numstat: string): number {
  let net = 0;
  for (const row of numstat.split("\n")) {
    const [added, removed, ...path] = row.split("\t");
    if (!/^\d+$/.test(added ?? "") || !/^\d+$/.test(removed ?? "")) continue;
    if (countsAsSource(path.join("\t"))) net += Number(added) - Number(removed);
  }
  return net;
}

// At merge: writes the story's net source lines as `net_lines`, counted from the merge diff while the checkout exists.
// A story with no checkout, or a git failure, gets none and only a warning: it never undoes the merge.
export function recordNetLines(story: Pick<StoryFile, "path" | "id" | "meta">, mergeCommit?: string): void {
  if (!isCheckout(story.meta.worktree)) return;
  try {
    const numstat = mergedDiff(story.meta.worktree, story.meta.base || "origin/main", mergeCommit, ["--numstat", "--no-renames"]);
    writeFrontmatter(story.path, { net_lines: netLinesOf(numstat) });
  } catch (error) {
    console.warn("orchestrator: net lines failed", story.id, error);
  }
}
