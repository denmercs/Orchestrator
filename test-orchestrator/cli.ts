import { pathToFileURL } from "node:url";
import { createOrchestrator } from "./core.ts";
import { commandList, parseArgs, runCommand } from "./front.ts";
import type { Orchestrator } from "./types.ts";

// The terminal adapter: a loop over the command table. Prints the command's text.
// Exit codes: test 0 all pass, 1 failures; explain, flake-check and coverage 0 on an answer, 1 on unknown; 2 on a usage or config error.
export async function runCli(
  argv: string[],
  { orchestrator, write }: { orchestrator: Orchestrator; write: (text: string) => void },
): Promise<number> {
  const command = commandList.find((c) => c.cli === argv[0]);
  if (!command) {
    write(`${commandList.map((c) => c.usage).join("\n")}\n`);
    return 2;
  }
  const parsed = parseArgs(command, argv.slice(1));
  if (!parsed.ok) {
    write(`${parsed.message}\n${command.usage}\n`);
    return 2;
  }
  const result = await runCommand(command, orchestrator, parsed.input);
  write(`${result.text}\n`);
  return result.exitCode;
}

// Runs the CLI in the current directory; the bin file and the direct-run check below both call it.
export async function main(): Promise<void> {
  process.exitCode = await runCli(process.argv.slice(2), { orchestrator: createOrchestrator({ root: process.cwd() }), write: (t) => process.stdout.write(t) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
