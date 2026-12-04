import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir } from "./factory-layout";
import { alsoReport } from "./factory-report";
import type { TickPaseo, TickResult } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// The setup check. Opt-in per mission: `preflight:` in mission.md lists the URLs the seats need (the preview site, the
// browser's debugging port), comma separated. Before a build or test seat starts, each must answer below HTTP 500 within a few
// seconds and its page must not carry a known broken-setup marker. A failing check starts no seat and spends no round: the slice waits with `setup_hold` naming what failed, the
// manager hears once per distinct failure (and the nudger tells the supervisor), and the hold clears itself on the first pass
// where every URL answers. `preflight: off` in a slice's state.md skips it for that slice.

// failText: marker strings that, found in the body of an answering page, mean the setup is broken (see DEFAULT_FAIL_TEXT).
export type Probe = (url: string, failText?: string[]) => Promise<string | null>;

// A page can answer 200 and still be broken (a theme with no stylesheet, a WordPress fatal). The body is read and these markers
// fail the check. A mission adds its own with `preflight_fail_text:` (comma separated) in mission.md; a slice's state.md can too.
export const DEFAULT_FAIL_TEXT = [
  "Stylesheet is missing",
  "There has been a critical error on this website",
  "Error establishing a database connection",
];
const BODY_LIMIT = 512 * 1024;

const PROBE_TIMEOUT_MS = 5000;
const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const list = (value: string | undefined) => (value ?? "").split(",").map((part) => part.trim()).filter(Boolean);

export function preflightUrls(root: string, slice: FactorySlice): string[] {
  const own = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md"))).preflight;
  if (own === "off") return [];
  if (own) return list(own);
  return list(frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md"))).preflight);
}

export function preflightFailText(root: string, slice: FactorySlice): string[] {
  const own = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md"))).preflight_fail_text;
  const mission = frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md"))).preflight_fail_text;
  return [...new Set([...DEFAULT_FAIL_TEXT, ...list(mission), ...list(own)])];
}

// One URL: null when it answers below 500, else what went wrong.
export const httpProbe: Probe = async (url, failText = DEFAULT_FAIL_TEXT) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "manual" });
    if (response.status >= 500) return `HTTP ${response.status}`;
    if (!failText.length) return null;
    const body = (await response.text()).slice(0, BODY_LIMIT).toLowerCase();
    const hit = failText.find((marker) => body.includes(marker.toLowerCase()));
    return hit ? `answers HTTP ${response.status} but the page says "${hit}"` : null;
  } catch (error) {
    const cause = error instanceof Error ? (error.name === "TimeoutError" ? `no answer in ${PROBE_TIMEOUT_MS / 1000}s` : error.message) : String(error);
    return cause;
  }
};

export async function preflightProblems(urls: string[], probe: Probe = httpProbe, failText: string[] = DEFAULT_FAIL_TEXT): Promise<string[]> {
  const problems: string[] = [];
  for (const url of urls) {
    const problem = await probe(url, failText);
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
  const problems = await preflightProblems(urls, ports.probe ?? httpProbe, preflightFailText(root, slice));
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
