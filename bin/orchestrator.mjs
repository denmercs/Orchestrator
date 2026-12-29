#!/usr/bin/env node
// `orchestrator loop`: the initiative loop over agent CLIs, with no Paseo. `orchestrator mcp`: the same loop for an IDE agent, over MCP. Runs from a checkout, loading the TypeScript through the repo's resolver.
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(join(root, "test-support", "resolve-ts.mjs")));
const { LOOP_USAGE, parseLoopArgs, runHeadless } = await import(pathToFileURL(join(root, "server", "headless-runner.ts")).href);

const { MCP_USAGE, parseMcpArgs, serveLoopMcp } = await import(pathToFileURL(join(root, "server", "loop-mcp.ts")).href);

const [command, ...rest] = process.argv.slice(2);
if (!command || command === "--help" || command === "-h" || command === "help") {
  console.log(LOOP_USAGE);
} else if (command === "mcp") {
  try {
    const args = parseMcpArgs(rest);
    if (args.help) console.log(MCP_USAGE);
    else await serveLoopMcp(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (command !== "loop") {
  console.error(`Unknown command ${command}\n\n${LOOP_USAGE}`);
  process.exitCode = 1;
} else {
  try {
    const args = parseLoopArgs(rest);
    if (args.help) console.log(LOOP_USAGE);
    else {
      const stop = new AbortController();
      process.on("SIGINT", () => stop.abort());
      await runHeadless({ ...args, log: (line) => console.log(line), signal: stop.signal });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
