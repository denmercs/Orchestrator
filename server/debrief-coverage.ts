// Scenario recording for a Debrief (see CONTEXT.md, "Debrief renderer"): which changed files are
// node:test files, and later which lines each of their tests runs.

import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ChangedFile, fileAt, resolveCommit, SOURCE_EXT } from "./debrief-git";

// Runs a command to its end; resolves true when the timeout killed it. The child leads its own process group so a
// timeout kills npm and the node it started, which would otherwise keep running and write into a removed folder.
const run = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) =>
  new Promise<boolean>((resolve) => {
    const child = spawn(command, args, { ...options, detached: true, stdio: "ignore" });
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try {
        process.kill(-(child.pid as number), "SIGKILL");
      } catch {
        // already gone
      }
    }, options.timeout);
    child.on("error", () => resolve(false));
    child.on("close", () => {
      clearTimeout(timer);
      resolve(killed);
    });
  });

const NODE_TEST = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)(["'])node:test\1/;

// Changed source files whose text at `head` imports `node:test`, sorted by path.
export async function testFiles(worktree: string, head: string, changed: ChangedFile[]): Promise<string[]> {
  const kept = changed.filter((file) => file.status !== "D" && SOURCE_EXT.test(file.path));
  const texts = await Promise.all(kept.map((file) => fileAt(worktree, head, file.path)));
  return kept
    .filter((_, i) => NODE_TEST.test(texts[i] ?? ""))
    .map((file) => file.path)
    .sort();
}

export type V8Function = { ranges: { startOffset: number; endOffset: number; count: number }[] };

// Sorted 1-based numbers of the lines of `text` that ran: a line ran when the innermost (smallest) V8 range
// holding its first non-blank character has a count above 0. Blank lines are skipped; offsets are UTF-16 units.
export function ranLines(text: string, functions: V8Function[]): number[] {
  const ranges = functions.flatMap((fn) => fn.ranges);
  const ran: number[] = [];
  let start = 0;
  text.split("\n").forEach((line, i) => {
    const first = line.search(/\S/);
    if (first >= 0) {
      const at = start + first;
      let inner: (typeof ranges)[number] | undefined;
      for (const range of ranges) {
        if (range.startOffset > at || at >= range.endOffset) continue;
        if (!inner || range.endOffset - range.startOffset < inner.endOffset - inner.startOffset) inner = range;
      }
      if (inner && inner.count > 0) ran.push(i + 1);
    }
    start += line.length + 1;
  });
  return ran;
}

// A node:test reporter: one JSON line per test:start, test:pass and test:fail event.
const REPORTER = `export default async function* (source) {
  for await (const event of source) {
    if (!/^test:(start|pass|fail)$/.test(event.type)) continue;
    const { name, nesting, file, details } = event.data;
    yield JSON.stringify({ type: event.type, name, nesting, file, kind: details?.type }) + "\\n";
  }
}
`;

type ReporterEvent = { type: string; name: string; nesting: number; file?: string; kind?: string };

// Full names (`describe > test`) of the leaf tests in a stream of reporter events, plus whether any test ended.
// Events arrive depth first, so a stack of open names is enough; a test that sees a deeper start is a suite.
function leafNames(events: ReporterEvent[]): { names: string[]; ended: boolean } {
  const open: { name: string; leaf: boolean }[] = [];
  const names: string[] = [];
  let ended = false;
  for (const event of events) {
    if (event.type === "test:start") {
      const parent = open[event.nesting - 1];
      if (parent) parent.leaf = false;
      open[event.nesting] = { name: event.name, leaf: true };
      open.length = event.nesting + 1;
      continue;
    }
    ended = true;
    // A file that cannot load fails as one top-level "test" named after the file: not a scenario.
    const unloaded = event.nesting === 0 && event.file !== undefined && event.file.endsWith(event.name);
    if (open[event.nesting]?.leaf && event.kind !== "suite" && !unloaded) {
      names.push(open.slice(0, event.nesting + 1).map((entry) => entry.name).join(" > "));
    }
  }
  return { names: names.sort(), ended };
}

type Spawned = { events: ReporterEvent[]; killed: boolean; tmp: string };

// Runs `npm test -- <flags> <file>` in `worktree` with the logging reporter in a fresh temp folder, which is
// removed once `use` returns. A failing test makes npm exit non-zero; the events still say what ran.
async function withReporter<T>(
  prefix: string,
  worktree: string,
  file: string,
  flags: string[],
  timeoutMs: number,
  extraEnv: (tmp: string) => Record<string, string>,
  use: (spawned: Spawned) => Promise<T>,
): Promise<T> {
  const tmp = await mkdtemp(join(tmpdir(), prefix));
  try {
    await writeFile(join(tmp, "reporter.mjs"), REPORTER);
    const { NODE_TEST_CONTEXT: _outer, ...outer } = process.env;
    const env = { ...outer, ...extraEnv(tmp) };
    const args = ["test", "--", ...flags, `--test-reporter=${join(tmp, "reporter.mjs")}`, `--test-reporter-destination=${join(tmp, "events.jsonl")}`, file];
    const killed = await run("npm", args, { cwd: worktree, env, timeout: timeoutMs });
    const text = await readFile(join(tmp, "events.jsonl"), "utf8").catch(() => "");
    const events = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as ReporterEvent);
    return await use({ events, killed, tmp });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// The leaf tests of one test file, found by running it once with a reporter that logs events. A run with no
// pass or fail event (spawn error, timeout, syntax error, missing file) gives no names and one problem line.
export async function listTests(
  worktree: string,
  file: string,
  timeoutMs = 60_000,
): Promise<{ names: string[]; problem?: string }> {
  const failed = { names: [], problem: `scenarios: could not list the tests in ${file}` };
  return withReporter("debrief-list-", worktree, file, [], timeoutMs, () => ({}), async ({ events }) => {
    const { names, ended } = leafNames(events);
    return ended && names.length > 0 ? { names } : failed;
  });
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Runs one test (`describe > test`) alone with V8 coverage on, and maps the coverage of each path in `changed`
// to the sorted lines that ran, unioned over every process the run started. `passed` says whether the named
// test passed. A killed run or a test that never reports gives one problem line instead.
export async function runTest(
  worktree: string,
  file: string,
  name: string,
  changed: string[],
  timeoutMs = 60_000,
): Promise<{ passed: boolean; lines: Record<string, number[]> } | { problem: string }> {
  const stack = name.split(" > ");
  const pattern = `--test-name-pattern=^${stack.map(escapeRegex).join(" ")}$`;
  return withReporter(
    "debrief-cov-",
    worktree,
    file,
    [pattern],
    timeoutMs,
    (tmp) => ({ NODE_V8_COVERAGE: join(tmp, "cov") }),
    async ({ events, killed, tmp }) => {
      if (killed) return { problem: `scenarios: ${name} timed out after ${timeoutMs / 1000}s` };
      const leaf = events.find(
        (event) => event.type !== "test:start" && event.nesting === stack.length - 1 && event.name === stack[stack.length - 1],
      );
      if (!leaf) return { problem: `scenarios: ${name} did not run` };
      // V8 urls hold real paths, and the temp repo may sit behind a symlink (/var -> /private/var on macOS).
      const root = await realpath(worktree);
      const wanted = new Map(changed.map((path) => [join(root, path), path]));
      const found = new Map<string, Set<number>>();
      const cov = join(tmp, "cov");
      const texts = new Map<string, string>();
      for (const entry of await readdir(cov).catch(() => [])) {
        if (!/^coverage-.*\.json$/.test(entry)) continue;
        const data = JSON.parse(await readFile(join(cov, entry), "utf8")) as { result: { url: string; functions: V8Function[] }[] };
        for (const { url, functions } of data.result) {
          if (!url.startsWith("file://")) continue;
          const path = wanted.get(fileURLToPath(url));
          if (!path) continue;
          if (!texts.has(path)) texts.set(path, await readFile(join(worktree, path), "utf8"));
          const set = found.get(path) ?? new Set<number>();
          for (const line of ranLines(texts.get(path) as string, functions)) set.add(line);
          found.set(path, set);
        }
      }
      const lines = Object.fromEntries([...found].map(([path, set]) => [path, [...set].sort((x, y) => x - y)]));
      return { passed: leaf.type === "test:pass", lines };
    },
  );
}

export type Scenario = { name: string; file: string; passed: boolean; lines: Record<string, number[]> };

const MAX_SCENARIOS = 8;

// The tests to run: a name found in two files stays with the first file by path, the rest are sorted by name and
// capped at 8. Each drop gets one problem line.
export function pickTests(found: { file: string; name: string }[]): { tests: { file: string; name: string }[]; problems: string[] } {
  const problems: string[] = [];
  const byName = new Map<string, { file: string; name: string }>();
  for (const test of [...found].sort((x, y) => (x.file < y.file ? -1 : x.file > y.file ? 1 : 0))) {
    const kept = byName.get(test.name);
    if (!kept) byName.set(test.name, test);
    else if (kept.file !== test.file) problems.push(`scenarios: "${test.name}" is in two test files, kept the one in ${kept.file}`);
  }
  const tests = [...byName.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  if (tests.length > MAX_SCENARIOS) {
    problems.push(`scenarios: ${tests.length} tests found, kept the first ${MAX_SCENARIOS}`);
    tests.length = MAX_SCENARIOS;
  }
  return { tests, problems };
}

// Whether any of `paths` differs from the index or HEAD in `worktree`.
const isDirty = (worktree: string, paths: string[]) =>
  new Promise<boolean>((resolve) => {
    execFile("git", ["status", "--porcelain", "--", ...paths], { cwd: worktree }, (error, stdout) => resolve(!error && stdout.trim() !== ""));
  });

// Records one scenario per leaf test of the changed node:test files, run alone in `worktree` (which must be at
// `head`). Anything that cannot be recorded becomes a problem line instead of a scenario.
export async function recordScenarios(options: {
  worktree: string;
  head: string;
  changed: ChangedFile[];
  timeoutMs?: number;
}): Promise<{ scenarios: Scenario[]; problems: string[] }> {
  const { worktree, head, changed, timeoutMs } = options;
  const files = await testFiles(worktree, head, changed);
  if (files.length === 0) return { scenarios: [], problems: ["scenarios: no node:test file in this PR, so none were recorded"] };
  if ((await resolveCommit(worktree, "HEAD")) !== head) {
    return { scenarios: [], problems: ["scenarios: the worktree is not at the head commit, so none were recorded"] };
  }
  // Lines are mapped from the working tree but shown from `head`, so a changed file edited since would shift them.
  const paths = changed.filter((file) => file.status !== "D").map((file) => file.path);
  if (await isDirty(worktree, paths)) {
    return { scenarios: [], problems: ["scenarios: a changed file has uncommitted edits, so none were recorded"] };
  }
  const problems: string[] = [];
  const found: { file: string; name: string }[] = [];
  for (const file of files) {
    const { names, problem } = await listTests(worktree, file, timeoutMs);
    if (problem) problems.push(problem);
    for (const name of names) found.push({ file, name });
  }
  const picked = pickTests(found);
  problems.push(...picked.problems);
  const scenarios: Scenario[] = [];
  for (const { file, name } of picked.tests) {
    const result = await runTest(worktree, file, name, paths, timeoutMs);
    if ("problem" in result) problems.push(result.problem);
    else scenarios.push({ name, file, passed: result.passed, lines: result.lines });
  }
  return { scenarios, problems };
}
