import { pathToFileURL } from "node:url";
import { createOrchestrator } from "./core.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Orchestrator } from "./types.ts";

const usage = "usage: testorch test [--seed <n>]";

// `--seed <n>` or `--seed=<n>`: a whole number, or undefined when the arguments are not valid.
function parseSeed(args: string[]): { seed?: number } | undefined {
  if (args.length === 0) return {};
  const value = args[0] === "--seed" && args.length === 2 ? args[1] : args.length === 1 && args[0].startsWith("--seed=") ? args[0].slice(7) : undefined;
  return value !== undefined && /^\d+$/.test(value) ? { seed: Number(value) } : undefined;
}

// The terminal adapter: calls testChanges and prints summary.text. Exit codes: 0 all pass, 1 failures, 2 usage or config error.
export async function runCli(
  argv: string[],
  { orchestrator, write }: { orchestrator: Orchestrator; write: (text: string) => void },
): Promise<number> {
  const parsed = argv[0] === "test" ? parseSeed(argv.slice(1)) : undefined;
  if (!parsed) {
    write(`${usage}\n`);
    return 2;
  }
  try {
    const summary = parsed.seed === undefined ? await orchestrator.testChanges() : await orchestrator.testChanges({ controls: { seed: parsed.seed } });
    write(`${summary.text}\n`);
    return summary.failed > 0 ? 1 : 0;
  } catch (error) {
    if (!(error instanceof OrchestratorConfigError)) throw error;
    write(`${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2), { orchestrator: createOrchestrator({ root: process.cwd() }), write: (t) => process.stdout.write(t) });
}
