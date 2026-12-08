import { readFileSync } from "node:fs";
import { join } from "node:path";

// A `file:line` filter names one test; Jest has no such syntax, so the test's title is read from the call at that line
// and passed to -t. The title is matched at the end of the full name (describe prefixes included), so it can also match
// a same-titled test elsewhere, which only widens the run. Any filter whose line can't be read, and any bare path, drops
// -t altogether: -t applies to every file, so keeping it would hide tests that should run.
export const titleAt = (root: string, file: string, line: number): string | undefined => {
  try {
    const source = readFileSync(join(root, file), "utf8").split(/\r?\n/)[line - 1] ?? "";
    const title = /\b(?:test|it)(?:\.\w+)*\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(source)?.[2];
    // Templates and test.each placeholders don't match literally, so treat them as unreadable.
    return title === undefined || title.includes("${") || title.includes("%") ? undefined : title.replace(/\\(.)/g, "$1");
  } catch {
    return undefined;
  }
};

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const lineFilters = (root: string, filters: string[]): { paths: string[]; titles?: string } => {
  const paths = new Set<string>();
  const titles = new Set<string>();
  let readable = true;
  for (const filter of filters) {
    const match = /^(.*):(\d+)$/.exec(filter);
    paths.add(match?.[1] ?? filter);
    const title = match ? titleAt(root, match[1]!, Number(match[2])) : undefined;
    if (title === undefined) readable = false;
    else titles.add(escapeRegExp(title));
  }
  return { paths: [...paths], titles: readable && titles.size > 0 ? `(^| )(${[...titles].join("|")})$` : undefined };
};

// Escapes glob metacharacters so an exact path in `include`/`testMatch` matches only itself.
export const globEscape = (path: string): string => path.replace(/[\[\]{}()*?!]/g, "\\$&");
