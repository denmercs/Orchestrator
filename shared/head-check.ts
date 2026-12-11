// Was a record (runtime evidence, a verify result) taken at the current head?
export type HeadRef = { sha: string; tree: string };

/** True when the record's SHA is the head's, or, with `tree`, when its tree is (the same files after a rebase or amend). Missing fields never match. */
export function atHead(record: { sha?: string; tree?: string }, head: HeadRef, options: { tree: boolean }): boolean {
  if (record.sha && record.sha === head.sha) return true;
  return options.tree && Boolean(record.tree) && record.tree === head.tree;
}
