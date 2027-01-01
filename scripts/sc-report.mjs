// Prints the SC report for one repo (read only):
//   node --import ./test-support/register.mjs scripts/sc-report.mjs --repo <path>
import { pathToFileURL } from "node:url";

const USAGE = "usage: sc-report.mjs --repo <path>";

async function defaultRead(repo) {
  const { readLearningReport } = await import("../server/learning-report.ts");
  const { repoSource } = await import("../server/factory-memory.ts");
  const { utcToday } = await import("../server/veto-list.ts");
  return readLearningReport(repo, null, repoSource(), utcToday());
}

export async function run(argv, { read = defaultRead, log = console.log } = {}) {
  const at = argv.indexOf("--repo");
  const repo = at === -1 ? undefined : argv[at + 1];
  if (!repo) {
    log(USAGE);
    return 2;
  }
  const { scLines } = await import("../shared/learning-report.ts");
  for (const line of scLines((await read(repo)).sc)) log(line);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
}
