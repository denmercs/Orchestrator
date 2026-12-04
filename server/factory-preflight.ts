import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir } from "./factory-layout";
import { alsoReport } from "./factory-report";
import type { TickPaseo, TickResult } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// The setup check. Opt-in per mission: `preflight:` in mission.md lists the URLs the seats need (the preview site, the
// browser's debugging port), comma separated. Before a build or test seat starts, each must answer below HTTP 500 within a few
// seconds. A failing check starts no seat and spends no round: the slice waits with `setup_hold` naming what failed, the
// manager hears once per distinct failure (and the nudger tells the supervisor), and the hold clears itself on the first pass
// where every URL answers. `preflight: off` in a slice's state.md skips it for that slice.

export type Probe = (url: string) => Promise<string | null>;

const PROBE_TIMEOUT_MS = 5000;
const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const list = (value: string | undefined) => (value ?? "").split(",").map((part) => part.trim()).filter(Boolean);

export function preflightUrls(root: string, slice: FactorySlice): string[] {
  const own = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md"))).preflight;
  if (own === "off") return [];
  if (own) return list(own);
  return list(frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md"))).preflight);
}

// One URL: null when it answers below 500, else what went wrong.
export const httpProbe: Probe = async (url) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "manual" });
    return response.status < 500 ? null : `HTTP ${response.status}`;
  } catch (error) {
    const cause = error instanceof Error ? (error.name === "TimeoutError" ? `no answer in ${PROBE_TIMEOUT_MS / 1000}s` : error.message) : String(error);
    return cause;
  }
};

export async function preflightProblems(urls: string[], probe: Probe = httpProbe): Promise<string[]> {
  const problems: string[] = [];
  for (const url of urls) {
    const problem = await probe(url);
    if (problem) problems.push(`${url}: ${problem}`);
  }
  return problems;
}

// Before a seat starts in build or test. Null when the mission has no preflight or every URL answers.
export async function setupGate(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "steer" | "report" | "probe">,
): Promise<TickResult | null> {
  if (slice.state.phase !== "build" && slice.state.phase !== "test") return null;
  const urls = preflightUrls(root, slice);
  if (!urls.length) return null;
  const file = join(sliceDir(root, slice.mission, slice.id), "state.md");
  const fields = frontmatter(readText(file));
  const problems = await preflightProblems(urls, ports.probe ?? httpProbe);
  if (!problems.length) {
    if (fields.setup_hold) writeFrontmatter(file, { setup_hold: null, setup_since: null, setup_steered: null });
    return null;
  }
  const detail = problems.join("; ");
  const patch: Record<string, string> = { setup_hold: detail.slice(0, 300) };
  if (!fields.setup_since) patch.setup_since = new Date().toISOString();
  if (fields.setup_steered !== detail.slice(0, 300)) {
    const line = `Slice ${slice.id} is waiting on its setup, not its code: ${detail}. Get it answering (preview site, browser debugging port); no seat starts and no round is spent until it does.`;
    await ports.steer?.(line, slice.mission);
    await alsoReport(ports, line, slice.mission);
    patch.setup_steered = detail.slice(0, 300);
  }
  writeFrontmatter(file, patch);
  return { kind: "waiting", slice: slice.id, why: `setup check failed: ${detail}` };
}
