import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { proofOf } from "../shared/proof";
import { uiGlobsOf } from "../shared/repo-pipeline";
import { isUiStory } from "../shared/runtime-evidence";
import { filesBlock as filesBlockOf } from "../shared/step-output";
import type { VerifyJob } from "../shared/verify";
import { repoOverride, storyPaths } from "./runtime-evidence";

export type ScopeExplained = { path: string; reason: string };
export type ScopeInput = { files: string[] | null; explained: ScopeExplained[]; unreadable: string[] };

// Forward slashes, no leading `./`.
const normalise = (path: string) => path.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");

const readState = (worktree: string) => {
  const file = join(worktree, ".harness", "state.md");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

function filesBlock(state: string): string | null {
  const plan = /^## Plan\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(state)?.[1] ?? "";
  return filesBlockOf(plan);
}

// The paths in the `**Files:**` list of `## Plan`: the first backticked path of each bullet.
export function planFilesIn(state: string): string[] {
  return (filesBlock(state) ?? "").split(/\r?\n/).flatMap((line) => {
    const path = /^\s*[-*]\s+`([^`]+)`/.exec(line)?.[1];
    return path ? [normalise(path)] : [];
  });
}

// The text under `## Scope changes`; "" when there is none.
function scopeBlock(state: string): string {
  return /^## Scope changes\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(state)?.[1] ?? "";
}

// One path token: backticked, or bare and path-like (has a `/`, or ends in `.ext`), then an optional short `(note)`.
const TOKEN = /^(?:`([^`]+)`|([^\s,:;—`]*(?:\/|\.\w+(?=$|[\s,:;—(]))[^\s,:;—`]*))(?:\s*\([^)]{1,40}\))?/;
// A separator: `:` or `—`, or a `-` with spaces around it.
const SEPARATOR = /^(?:\s*[:—]|\s+-(?=\s))\s*/;
// After a backticked path the closing backtick already ends the path, so a bare `-` works too.
const AFTER_BACKTICK = /^\s*[:—-]\s*/;

// Each bullet under `## Scope changes` as its path head and the reason after the separator. The reason is never scanned for paths.
function scopeNotes(state: string): { paths: string[]; reason: string }[] {
  return scopeBlock(state).split(/\r?\n/).flatMap((line) => {
    let rest = /^\s*[-*]\s+(.*)$/.exec(line)?.[1] ?? "";
    const paths: string[] = [];
    let ticked = false;
    for (let token = TOKEN.exec(rest); token; token = TOKEN.exec(rest)) {
      ticked = token[1] !== undefined;
      paths.push(normalise((token[1] ?? token[2]).replace(/\.+$/, "")));
      rest = rest.slice(token[0].length);
      const comma = /^\s*,\s*/.exec(rest);
      if (!comma) break;
      rest = rest.slice(comma[0].length);
    }
    if (!paths.length) return [];
    const separator = (ticked ? AFTER_BACKTICK : SEPARATOR).exec(rest);
    return [{ paths, reason: separator ? rest.slice(separator[0].length).trim() : "" }];
  });
}

// One `{ path, reason }` per path of each `## Scope changes` bullet that has a reason.
export function scopeChanges(state: string): ScopeExplained[] {
  return scopeNotes(state).flatMap(({ paths, reason }) => (reason ? paths.map((path) => ({ path, reason })) : []));
}

// The paths of `## Scope changes` bullets that name a path but have no readable reason, unless another bullet explains them.
export function unreadableScopeNotes(state: string): string[] {
  const readable = new Set(scopeChanges(state).map((note) => note.path));
  return scopeNotes(state).flatMap(({ paths, reason }) => (reason ? [] : paths.filter((path) => !readable.has(path))));
}

// `planFiles` for a worktree's `.harness/state.md`; [] when there is no file.
export function planFiles(worktree: string): string[] {
  return planFilesIn(readState(worktree));
}

// What the scope check needs: `files` is null when there is no `**Files:**` list.
export function scopeInputOf(worktree: string): ScopeInput {
  const state = readState(worktree);
  return { files: filesBlock(state) === null ? null : planFilesIn(state), explained: scopeChanges(state), unreadable: unreadableScopeNotes(state) };
}

// The run-it proof for a Verify job. A UI story, or a docs-only one (every story path is Markdown), is exempt whatever
// state.md says. A self-declared exemption that the paths don't back counts as missing (null), as does no section.
export function proofInputOf(worktree: string, base: string): NonNullable<VerifyJob["proof"]> | null {
  const paths = storyPaths(worktree, base);
  if (isUiStory(paths, uiGlobsOf(repoOverride(worktree)))) return "exempt";
  if (paths.length > 0 && paths.every((path) => path.endsWith(".md"))) return "exempt";
  const proof = proofOf(readState(worktree));
  return proof.kind === "run" ? { cmd: proof.cmd, expect: proof.expect } : null;
}
