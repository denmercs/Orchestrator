import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir } from "./factory-layout";
import { alsoReport } from "./factory-report";
import type { TickPaseo, TickResult } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { classifyFailure, shortError } from "./infra-error";

// Infra retries. Opt-in per mission: `infra_retry: on` in mission.md.
//
// A seat whose session failed on the provider or the network (a closed stream, a 429/5xx, an overloaded model) didn't
// fail its work: the same turn would likely pass again. Such a seat is not a stall. It gets "continue" sent to the same
// session first; if that won't send, or the seat is still errored at the next retry, a new seat starts. Neither counts
// toward `attempt`, the restart cap or a failed round: it counts `infra_retries` alone, with a backoff between retries.
// Over `infra_retry_cap` (default 5) in one phase and round the slice waits with `hold: infra`, which is a provider
// outage, not a stuck slice, and releases itself after INFRA_HOLD_MS.

export const INFRA_HOLD = "infra";
export const INFRA_RESUME = "Your last turn was cut off by a provider or network error, not by your work. Continue from .harness/state.md.";
const DEFAULT_INFRA_RETRY_CAP = 5;
// Before retry n (from 0): 0, then 1, 2, 4, 8 minutes, and 8 after that.
const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000];
export const INFRA_HOLD_MS = 30 * 60_000;

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const stateFile = (root: string, slice: FactorySlice) => join(sliceDir(root, slice.mission, slice.id), "state.md");
const missionMeta = (root: string, mission: string) => frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md")));
const count = (value: string | undefined) => Number(value) || 0;

export function infraRetryOn(root: string, mission: string): boolean {
  return (missionMeta(root, mission).infra_retry ?? "").trim() === "on";
}

function retryCap(root: string, mission: string): number {
  const n = Number(missionMeta(root, mission).infra_retry_cap);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_INFRA_RETRY_CAP;
}

// The retries count per phase and failed round, as the restart count does: a new round starts them clean.
const retryKey = (slice: FactorySlice, fields: Record<string, string>) => `${slice.state.phase}:${count(fields.failed_rounds)}`;

export type InfraStep = { kind: "done"; result: TickResult } | { kind: "replace" };

type Session = { status?: string; lastError?: string | null } | null | undefined;

// A dead seat's session: whether its failure was infra, and what to do. Null when the mission hasn't opted in or the
// failure isn't infra, so the tick replaces the seat as before. `replace` means start a new seat as an infra retry (no
// attempt, no restart counted); `done` is the tick's result (the same seat was resumed, or the slice waits).
export async function infraRetry(
  root: string,
  slice: FactorySlice,
  agentId: string,
  session: Session,
  ports: Pick<TickPaseo, "send" | "steer" | "report">,
  now: number,
): Promise<InfraStep | null> {
  if (!infraRetryOn(root, slice.mission) || session?.status !== "error") return null;
  if (classifyFailure(session.lastError) !== "infra") return null;
  const file = stateFile(root, slice);
  const fields = frontmatter(readText(file));
  const key = retryKey(slice, fields);
  const retries = fields.infra_key === key ? count(fields.infra_retries) : 0;
  const reason = shortError(session.lastError);
  const capN = retryCap(root, slice.mission);
  if (retries >= capN) {
    writeFrontmatter(file, { hold: INFRA_HOLD, infra_hold_at: new Date(now).toISOString(), infra_last: reason });
    const line =
      `Slice ${slice.id}: provider outage, not a stuck slice. ${retries} infra retries in ${slice.state.phase} failed (last: ${reason}). It waits ${INFRA_HOLD_MS / 60_000} minutes, then tries again.`;
    await Promise.resolve(ports.steer?.(line, slice.mission)).catch(() => undefined);
    await alsoReport(ports, line, slice.mission);
    return { kind: "done", result: { kind: "waiting", slice: slice.id, why: `provider outage after ${retries} infra retries (${reason})` } };
  }
  const after = Date.parse(fields.infra_retry_after ?? "");
  if (fields.infra_key === key && !Number.isNaN(after) && after > now) {
    return { kind: "done", result: { kind: "waiting", slice: slice.id, why: `infra retry ${retries + 1} after ${new Date(after).toISOString()} (${reason})` } };
  }
  writeFrontmatter(file, {
    infra_key: key,
    infra_retries: String(retries + 1),
    infra_retry_after: new Date(now + BACKOFF_MS[Math.min(retries, BACKOFF_MS.length - 1)]).toISOString(),
    infra_last: reason,
    infra_at: new Date(now).toISOString(),
  });
  // The same session first, once: it keeps the seat's context. A seat already sent one that is still errored is replaced.
  if (ports.send && fields.infra_sent !== agentId) {
    const sent = await ports.send(agentId, INFRA_RESUME).then(() => true, () => false);
    if (sent) {
      writeFrontmatter(file, { infra_sent: agentId });
      return { kind: "done", result: { kind: "alive", slice: slice.id, agent: agentId } };
    }
  }
  return { kind: "replace" };
}

// The first check after the stuck hold: a slice on `hold: infra` waits out INFRA_HOLD_MS, then is released with its
// infra retries counted from zero. Null when the slice isn't on an infra hold (or was just released).
export function infraHoldGate(root: string, slice: FactorySlice, now: number): TickResult | null {
  const file = stateFile(root, slice);
  const fields = frontmatter(readText(file));
  if (fields.hold !== INFRA_HOLD) return null;
  const since = Date.parse(fields.infra_hold_at ?? "");
  if (!Number.isNaN(since) && now - since < INFRA_HOLD_MS) {
    return { kind: "waiting", slice: slice.id, why: `provider outage (${fields.infra_last || "infra errors"}); it tries again after ${new Date(since + INFRA_HOLD_MS).toISOString()}` };
  }
  writeFrontmatter(file, { hold: null, infra_hold_at: null, infra_retries: null, infra_retry_after: null, infra_sent: null });
  return null;
}
