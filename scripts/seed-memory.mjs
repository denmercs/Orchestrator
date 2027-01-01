// Seeds .harness/memory for the current repo:
//   node --import ./test-support/register.mjs scripts/seed-memory.mjs [--as-of D] [--cap 3] [--exclude S] [--repo P] [--dry-run]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_CAP = 3;

export function parseArgs(argv) {
  const opts = { asOf: undefined, costCap: DEFAULT_CAP, excludeStory: undefined };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === "--as-of") {
      // An unparsable date would drop every observation and then remove every seeded correction as stale.
      if (!value || Number.isNaN(Date.parse(value))) throw new Error(`--as-of needs a date, got "${value ?? ""}"`);
      opts.asOf = value;
    }
    else if (argv[i] === "--cap") {
      // An unparsable cap would silently mean "no cap", so refuse it.
      const cap = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
      if (!Number.isFinite(cap) || cap < 0) throw new Error(`--cap needs a non-negative number of dollars, got "${value ?? ""}"`);
      opts.costCap = cap;
    }
    else if (argv[i] === "--exclude") opts.excludeStory = value;
    else if (argv[i] === "--repo") {
      if (!value) throw new Error("--repo needs a path to a git repo");
      opts.repo = value;
    }
    else if (argv[i] === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    else continue;
    i++;
  }
  return opts;
}

export async function run(argv, { analyze, log = console.log, root = process.cwd() } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    log(`${error.message}\nusage: seed-memory.mjs [--as-of D] [--cap 3] [--exclude S] [--repo P] [--dry-run]`);
    throw Object.assign(error, { exitCode: 2 });
  }
  const { repo, dryRun, ...analyzeOpts } = opts;
  const target = repo ?? root;
  const run = analyze ?? (await import("../server/repo-analyzer.ts")).analyze;
  log(dryRun ? "cost cap $0.00 (dry run, no model)" : `cost cap $${opts.costCap.toFixed(2)}`);
  // A dry run seeds into a temp folder with no corrections pass, so the repo is untouched and nothing is spent.
  const memoryRoot = dryRun ? mkdtempSync(join(tmpdir(), "seed-memory-dry-")) : undefined;
  let result;
  try {
    // analyze logs the cap itself; it was just printed, so drop that line.
    const quiet = (line) => (line.startsWith("cost cap ") ? undefined : log(line));
    result = await run(target, { ...analyzeOpts, ...(dryRun ? { memoryRoot, corrections: false } : {}), log: quiet });
  } finally {
    if (memoryRoot) rmSync(memoryRoot, { recursive: true, force: true });
  }
  if (dryRun) {
    log("dry run: nothing written");
    for (const folder of ["areas", "decisions", "notes"]) {
      const slugs = result.written.filter((id) => id.startsWith(`${folder}/`)).map((id) => id.slice(folder.length + 1));
      log(`${folder}: ${slugs.length}${folder === "areas" && slugs.length ? ` (${slugs.join(", ")})` : ""}`);
    }
    return result;
  }
  log(`written ${result.written.length}, removed ${result.removed.length}, skipped ${result.skipped.length}`);
  log(`spent $${result.spentUsd.toFixed(4)}`);
  if (result.stopped === "cap") log("stopped at cap");
  if (result.stopped === "error") log("stopped: error");
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run(process.argv.slice(2)).catch((error) => {
    process.exitCode = error.exitCode ?? 1;
    if (!error.exitCode) console.error(error);
  });
}
