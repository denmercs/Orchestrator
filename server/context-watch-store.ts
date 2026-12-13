import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ContextReading, WarningMemory } from "../shared/context-meter";

// The context watch's state on disk (see CONTEXT.md, "Context watch"), so a restart keeps each
// session's last reading, its warning memory and its pending fresh compacts.

export type StoredSession = {
  provider: string;
  reading: ContextReading | null;
  memory: WarningMemory;
  labels?: Record<string, string>;
  replay?: boolean;
  lastTurnId: string | null;
};

export type StoredPendingFresh = { used: number | null; trigger?: "auto"; fallback?: "fresh" };

export type ContextWatchSnapshot = {
  version: 1;
  sessions: Record<string, StoredSession>;
  pendingFresh: Record<string, StoredPendingFresh>;
  autoPending: string[];
};

export type ContextWatchStore = {
  load(): ContextWatchSnapshot;
  save(snapshot: ContextWatchSnapshot): void;
};

export const contextWatchFile = (home = homedir()) => join(home, ".orchestrator", "context-watch.json");

const empty = (): ContextWatchSnapshot => ({ version: 1, sessions: {}, pendingFresh: {}, autoPending: [] });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function storedSession(raw: unknown): StoredSession | null {
  if (!isRecord(raw) || typeof raw.provider !== "string" || !isRecord(raw.memory)) return null;
  const { memory } = raw;
  if (!Array.isArray(memory.warned) || !["normal", "remind", "ignore"].includes(String(memory.mode)) || !["armed", "sent", "skipped"].includes(String(memory.auto))) return null;
  if (raw.reading !== null && !isRecord(raw.reading)) return null;
  return raw as unknown as StoredSession;
}

function storedPending(raw: unknown): StoredPendingFresh | null {
  if (!isRecord(raw) || (raw.used !== null && typeof raw.used !== "number")) return null;
  return {
    used: raw.used,
    ...(raw.trigger === "auto" ? { trigger: "auto" as const } : {}),
    ...(raw.fallback === "fresh" ? { fallback: "fresh" as const } : {}),
  };
}

// The saved state; empty when the file is missing, and empty with a warning when it can't be read.
export function loadContextWatch(file: string): ContextWatchSnapshot {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return empty();
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw.version !== 1) throw new Error("not a version 1 file");
    const snapshot = empty();
    for (const [id, value] of Object.entries(isRecord(raw.sessions) ? raw.sessions : {})) {
      const session = storedSession(value);
      if (session) snapshot.sessions[id] = session;
    }
    for (const [id, value] of Object.entries(isRecord(raw.pendingFresh) ? raw.pendingFresh : {})) {
      const pending = storedPending(value);
      if (pending) snapshot.pendingFresh[id] = pending;
    }
    if (Array.isArray(raw.autoPending)) snapshot.autoPending = raw.autoPending.filter((id): id is string => typeof id === "string");
    return snapshot;
  } catch (cause) {
    console.warn(`orchestrator: context watch file ${file} ignored: ${cause instanceof Error ? cause.message : String(cause)}`);
    return empty();
  }
}

// Written to a temp file and renamed, so a crash never leaves half a file.
export function saveContextWatch(file: string, snapshot: ContextWatchSnapshot): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf8");
  renameSync(tmp, file);
}
