import { readFileSync } from "node:fs";
import { join } from "node:path";

export type RerunStatus = { state: "idle" } | { state: "running" } | { state: "failed"; exitCode: number | null; reason: string };
export type RerunStart = { ok: true } | { ok: false; reason: string };

type Child = {
  stderr?: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "close", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
};
export type RerunSpawn = (cmd: string, args: string[], opts: { cwd: string }) => Child;

/** One background `testorch test` run per checkout; a second start while one runs is refused. */
export function createRerunRegistry(deps: { spawn: RerunSpawn }) {
  const runs = new Map<string, RerunStatus>();

  function hasScript(checkout: string): boolean {
    try {
      const pkg = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
      return typeof pkg?.scripts?.testorch === "string";
    } catch {
      return false;
    }
  }

  function status(checkout: string): RerunStatus {
    return runs.get(checkout) ?? { state: "idle" };
  }

  function start(checkout: string, base: string): RerunStart {
    if (status(checkout).state === "running") return { ok: false, reason: "A test run is already running in this checkout" };
    if (!hasScript(checkout)) return { ok: false, reason: "This checkout has no testorch script" };
    let lastLine = "";
    const settle = (next: RerunStatus) => { if (status(checkout).state === "running") runs.set(checkout, next); };
    const child = deps.spawn("npm", ["run", "testorch", "--", "test", "--base", base], { cwd: checkout });
    runs.set(checkout, { state: "running" });
    child.stderr?.on("data", (chunk) => {
      const lines = String(chunk).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length) lastLine = lines[lines.length - 1];
    });
    child.on("error", (err) => settle({ state: "failed", exitCode: null, reason: err.message }));
    child.on("close", (code) => settle(code === 0 ? { state: "idle" } : { state: "failed", exitCode: code, reason: lastLine }));
    return { ok: true };
  }

  return { start, status, hasScript };
}
