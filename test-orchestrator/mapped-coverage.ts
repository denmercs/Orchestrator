import { readFileSync } from "node:fs";
import { join } from "node:path";
import { functionsIn } from "./functions.ts";

type Folded = { functions: string[]; lines?: string[] };

/** Folds `file:line` hits into `file#name` keys, the innermost named function holding each line; drops `lines`. */
export function resolveMappedLines<T extends Folded>(coverage: T, root: string): Omit<T, "lines"> {
  const { lines = [], ...rest } = coverage;
  const found = new Set(coverage.functions);
  const sources = new Map<string, ReturnType<typeof functionsIn> | undefined>();
  for (const hit of lines) {
    const at = hit.lastIndexOf(":");
    const file = hit.slice(0, at);
    const line = Number(hit.slice(at + 1));
    if (!sources.has(file)) {
      try {
        sources.set(file, functionsIn(file, readFileSync(join(root, file), "utf8")));
      } catch {
        sources.set(file, undefined);
      }
    }
    let best: { name: string; start: number; end: number } | undefined;
    for (const f of sources.get(file) ?? []) {
      if (line < f.start || line > f.end) continue;
      if (!best || f.end - f.start < best.end - best.start) best = f;
    }
    if (best) found.add(`${file}#${best.name}`);
  }
  return { ...rest, functions: [...found] } as Omit<T, "lines">;
}
