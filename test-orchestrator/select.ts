import { MODULE } from "./functions.ts";
import type { TestMap } from "./map.ts";

/** One changed file with the names of its changed functions (from `changedFunctions`; `<module>` for lines outside any). */
export type FileChange = { file: string; functions: string[] };
export type SelectedTest = { id: string; file: string; line: number };
export type Uncovered = { file: string; name: string; start: number; end: number };
export type Selection =
  | { fullRun: string }
  | { tests: SelectedTest[]; uncovered: Uncovered[]; changedFunctions: number };

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SPEC = /\.(?:spec|test)\.[^.]+$/;
const fileOf = (id: string) => id.split(" > ")[0];

/** Pure: picks the tests to run for `changes`, or says why everything must run. */
export function select(map: TestMap | undefined, changes: FileChange[]): Selection {
  if (!map) return { fullRun: "no test map yet" };
  const ids = Object.keys(map.tests);
  const testFiles = new Set(ids.map(fileOf));
  const isSpec = (file: string) => testFiles.has(file) || SPEC.test(file);

  for (const c of changes) {
    if (!CODE.test(c.file)) return { fullRun: `${c.file} is not JS or TS, so any test may depend on it` };
    if (isSpec(c.file) && !testFiles.has(c.file)) return { fullRun: `new test file ${c.file} is not in the test map` };
  }

  const picked = new Set<string>();
  const uncovered: Uncovered[] = [];
  const changed = new Set<string>();
  for (const c of changes) {
    if (isSpec(c.file)) {
      for (const id of ids) if (fileOf(id) === c.file) picked.add(id);
      continue;
    }
    for (const name of c.functions) {
      const key = `${c.file}#${name}`;
      if (changed.has(key)) continue;
      changed.add(key);
      const running = ids.filter((id) =>
        map.tests[id].functions.some((f) => (name === MODULE ? f.startsWith(`${c.file}#`) : f === key)),
      );
      for (const id of running) picked.add(id);
      if (!running.length) {
        const r = map.functions[key];
        uncovered.push({ file: c.file, name, start: r?.start ?? 0, end: r?.end ?? 0 });
      }
    }
  }
  const tests = ids.filter((id) => picked.has(id)).map((id) => ({ id, file: fileOf(id), line: map.tests[id].line }));
  return { tests, uncovered, changedFunctions: changed.size };
}
