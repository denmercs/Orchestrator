import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
  return /^\*\*Files:\*\*\s*$([\s\S]*?)(?=^\*\*|(?![\s\S]))/m.exec(plan)?.[1] ?? null;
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

// The `- `path` — reason` bullets under `## Scope changes`; a bullet whose reason (after `—`, `-` or `:`) is empty is dropped.
export function scopeChanges(state: string): ScopeExplained[] {
  return scopeBlock(state).split(/\r?\n/).flatMap((line) => {
    const m = /^\s*[-*]\s+`([^`]+)`(?:\s*\([^)]{1,40}\))?\s*(?:—|-|:)\s*(.*)$/.exec(line);
    const reason = m?.[2].trim();
    return m && reason ? [{ path: normalise(m[1]), reason }] : [];
  });
}

// The paths of `## Scope changes` bullets that name a backticked path but have no readable reason.
export function unreadableScopeNotes(state: string): string[] {
  const readable = new Set(scopeChanges(state).map((note) => note.path));
  return scopeBlock(state).split(/\r?\n/).flatMap((line) => {
    const path = /^\s*[-*]\s+`([^`]+)`/.exec(line)?.[1];
    return path && !readable.has(normalise(path)) ? [normalise(path)] : [];
  });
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
