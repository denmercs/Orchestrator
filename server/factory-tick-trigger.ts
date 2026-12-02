// Request a factory tick from outside Paseo: the CLI or manager writes a file, the plugin polls it and runs
// `runFactoryTick` with a live Paseo handle (the same path as the 30s timer).
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { tickStartFile } from "./start-file";
import type { TickPaseo } from "./factory-tick";
import { runFactoryTick } from "./factory-tick";

export const FACTORY_TICK_FILE = join(homedir(), ".orchestrator", "factory-tick.json");

export const FACTORY_TICK_POLL_MS = 5_000;

export const factoryTickRequest = z.object({
  action: z.literal("tick"),
  repo: z.string().optional(),
});

export type FactoryTickRequest = z.infer<typeof factoryTickRequest>;

export async function runFactoryTickFromRequest(
  input: FactoryTickRequest,
  readRepo: () => Promise<string | null>,
  ports: TickPaseo,
): Promise<object> {
  const repo = input.repo?.trim() || (await readRepo());
  if (!repo) throw new Error("No harness repo configured");
  const result = await runFactoryTick(repo, ports);
  return { repo, result };
}

export const tickFactoryTickFile = (
  file: string,
  ready: () => boolean,
  readRepo: () => Promise<string | null>,
  ports: TickPaseo,
) => tickStartFile(file, factoryTickRequest, ready, (input) => runFactoryTickFromRequest(input, readRepo, ports));