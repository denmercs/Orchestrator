// Pure routing of unit spec files between runners in a mixed repo (for example Vitest and Jest).

export type SpecList = { name: string; files: string[] };

export type Routed = {
  /** Filters per runner name, in input order. A runner with none is absent. */
  byRunner: Record<string, string[]>;
  /** Files (without line) that no runner owns. */
  unowned: string[];
};

/** Which runner owns each file. The first list wins when several list a file; `overlap` names those files. */
export const ownersOf = (lists: SpecList[]): { owner: (file: string) => string | undefined; overlap: string[] } => {
  const owners = new Map<string, string>();
  const overlap: string[] = [];
  for (const list of lists) {
    for (const file of list.files) {
      if (!owners.has(file)) owners.set(file, list.name);
      else if (owners.get(file) !== list.name && !overlap.includes(file)) overlap.push(file);
    }
  }
  return { owner: (file) => owners.get(file), overlap };
};

/** Split `file` or `file:line` filters by owner. The line is the last `:digits`. */
export const routeFilters = (filters: string[], ownerOf: (file: string) => string | undefined): Routed => {
  const byRunner: Record<string, string[]> = {};
  const unowned: string[] = [];
  for (const filter of filters) {
    const file = filter.replace(/:\d+$/, "");
    const runner = ownerOf(file);
    if (runner === undefined) {
      if (!unowned.includes(file)) unowned.push(file);
    } else {
      let owned = byRunner[runner];
      if (owned == null) {
        owned = [];
        byRunner[runner] = owned;
      }
      owned.push(filter);
    }
  }
  return { byRunner, unowned };
};
