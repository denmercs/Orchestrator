import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOrchestrator } from "./core.ts";
import { commandList, runCommand } from "./front.ts";
import type { Orchestrator } from "./types.ts";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

// The MCP adapter: one tool per command-table entry. Input is validated by the table (via runCommand), so CLI and MCP give the same text.
export function createMcpServer(orchestrator: Orchestrator): McpServer {
  const server = new McpServer({ name: "test-orchestrator", version });
  for (const command of commandList) {
    server.registerTool(command.name, { description: command.description, inputSchema: command.schema.shape }, async (input: unknown) => {
      const result = await runCommand(command, orchestrator, input);
      return { content: [{ type: "text" as const, text: result.text }], ...(result.isError ? { isError: true } : {}) };
    });
  }
  return server;
}

// Entry point: serve over stdio, rooted at the repo in the current directory. stdout carries only protocol.
export async function main(): Promise<void> {
  await createMcpServer(createOrchestrator({ root: process.cwd() })).connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
