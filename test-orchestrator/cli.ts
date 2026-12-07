import { pathToFileURL } from "node:url";
import { createOrchestrator } from "./core.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Orchestrator } from "./types.ts";

const usage = "usage: testorch test";

// The terminal adapter: calls testChanges and prints summary.text. Exit codes: 0 all pass, 1 failures, 2 usage or config error.
export async function runCli(
  argv: string[],
  { orchestrator, write }: { orchestrator: Orchestrator; write: (text: string) => void },
): Promise<number> {
  if (argv[0] !== "test") {
    write(`${usage}\n`);
    return 2;
  }
  try {
    const summary = await orchestrator.testChanges();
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
