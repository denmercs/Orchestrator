import { OrchestratorConfigError } from "./types.ts";
import type { Controls } from "./types.ts";

export const defaultControls: Controls = {
  seed: 1,
  clock: "2026-01-01T00:00:00.000Z",
  timeZone: "UTC",
  locale: "en-US",
  browser: "chromium",
  viewport: { width: 1280, height: 720 },
  allowHosts: ["localhost", "127.0.0.1", "[::1]"],
  runtimeErrors: "warn",
};

const fail = (message: string): never => {
  throw new OrchestratorConfigError(message);
};

// Defaults merged with the request's partial controls; a bad value throws before any runner starts.
export function resolveControls(partial: Partial<Controls> = {}): Controls {
  const controls: Controls = { ...defaultControls, ...partial };
  const { seed, clock, timeZone, locale, viewport, allowHosts, runtimeErrors } = controls;
  if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 32 - 1) fail(`seed must be an integer from 0 to ${2 ** 32 - 1}: ${seed}`);
  const instant = new Date(clock);
  if (typeof clock !== "string" || Number.isNaN(instant.getTime()) || instant.toISOString() !== clock) {
    fail(`clock must be an ISO instant like ${defaultControls.clock}: ${clock}`);
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    fail(`unknown time zone: ${timeZone}`);
  }
  try {
    if (Intl.getCanonicalLocales(locale).length !== 1) throw new RangeError();
  } catch {
    fail(`invalid locale: ${locale}`);
  }
  const size = (n: unknown) => Number.isInteger(n) && (n as number) > 0;
  if (!size(viewport?.width) || !size(viewport?.height)) fail(`viewport must be positive whole numbers: ${JSON.stringify(viewport)}`);
  if (!Array.isArray(allowHosts) || !allowHosts.length || allowHosts.some((h) => typeof h !== "string" || !h.trim())) {
    fail(`allowHosts must list at least one host: ${JSON.stringify(allowHosts)}`);
  }
  if (runtimeErrors !== "warn" && runtimeErrors !== "fail") fail(`runtimeErrors must be "warn" or "fail": ${JSON.stringify(runtimeErrors)}`);
  return controls;
}

// The e2e part (browser, viewport, hosts) shows only when an e2e adapter ran, so unit-only runs keep the short line.
export const controlsLine = ({ seed, clock, timeZone, locale, browser, viewport, allowHosts }: Controls, e2e = false): string =>
  `Pinned: seed ${seed} · clock ${clock} · TZ ${timeZone} · locale ${locale}` +
  (e2e ? ` · browser ${browser} · viewport ${viewport.width}x${viewport.height} · hosts ${allowHosts.join(",")}` : "");
