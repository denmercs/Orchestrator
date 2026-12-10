import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type ControlRoomState = {
  version: 1;
  port: number;
  token: string;
  autoConfirm: { cap: boolean; round: boolean; parallel: boolean };
  parallel: number | null;
};

export const PREFERRED_PORT = 47615;
export const controlRoomFile = (home = homedir()) => join(home, ".orchestrator", "control-room.json");

const bool = (value: unknown) => value === true;

// The documented keys only, or null when the file is not a version-1 state with a usable token and port.
function parse(text: string): ControlRoomState | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || raw.version !== 1) return null;
  const { token, port, parallel } = raw;
  if (typeof token !== "string" || !/^[0-9a-f]{48}$/.test(token)) return null;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) return null;
  const auto = (raw.autoConfirm ?? {}) as Record<string, unknown>;
  return {
    version: 1,
    port,
    token,
    autoConfirm: { cap: bool(auto.cap), round: bool(auto.round), parallel: bool(auto.parallel) },
    parallel: typeof parallel === "number" && Number.isInteger(parallel) && parallel > 0 ? parallel : null,
  };
}

function write(file: string, state: ControlRoomState) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

// Reads the state, creating it (new token, preferred port) when it is missing, corrupt or another version.
export function loadControlRoomState(file = controlRoomFile()): ControlRoomState {
  try {
    const state = parse(readFileSync(file, "utf8"));
    if (state) return state;
  } catch {
    // missing or unreadable: start fresh
  }
  const fresh: ControlRoomState = {
    version: 1,
    port: PREFERRED_PORT,
    token: randomBytes(24).toString("hex"),
    autoConfirm: { cap: false, round: false, parallel: false },
    parallel: null,
  };
  write(file, fresh);
  return fresh;
}

// Turns one auto-confirm switch on or off, keeping the token, port and the other switches.
export function saveAutoConfirm(file: string, kind: "cap" | "round", on: boolean) {
  const state = loadControlRoomState(file);
  write(file, { ...state, autoConfirm: { ...state.autoConfirm, [kind]: on } });
}

// Remembers the port the server actually bound, keeping the token.
export function savePort(file: string, port: number) {
  write(file, { ...loadControlRoomState(file), port });
}

// Sets the parallel override (1 to 4), or clears it with null so the Paseo setting applies again.
export function saveParallel(file: string, parallel: number | null) {
  if (parallel !== null && (!Number.isInteger(parallel) || parallel < 1 || parallel > 4)) {
    throw new Error("parallel must be a whole number from 1 to 4, or null");
  }
  write(file, { ...loadControlRoomState(file), parallel });
}

// The loop config the loop, the factory and the board all read: the override wins over the Paseo setting.
export function withParallelOverride<T extends { parallel: number }>(config: T, override: number | null): T {
  return override === null ? config : { ...config, parallel: override };
}
