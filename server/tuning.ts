// Tuning file: .harness/memory/tuning.json, the settings the L3 tuner may change. Code bounds are the
// authority; the file's own min/max/step are informational. Only node:fs, node:path and MEMORY_DIR.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MEMORY_DIR } from "./memory";

export const TUNING_FILE = join(MEMORY_DIR, "tuning.json");

export type Tunable =
  | { kind: "int"; min: number; max: number; step: number; default: number }
  | { kind: "choice"; choices: readonly string[]; default: string }
  | { kind: "id" };

// Keys by name. `suffixes` makes the key `<name>.<suffix>`; `suffixes: "any"` takes any non-empty slug.
export type TunableSpec = { tunable: Tunable; suffixes?: readonly string[] | "any" };

const STEPS = ["plan", "implement", "review", "fix"] as const;

export const TUNABLES: Record<string, TunableSpec> = {
  reviewRounds: { tunable: { kind: "int", min: 1, max: 5, step: 1, default: 3 } },
  reviewMode: { tunable: { kind: "choice", choices: ["full", "light"], default: "full" }, suffixes: "any" },
  contextAct: { tunable: { kind: "int", min: 75, max: 95, step: 5, default: 85 }, suffixes: STEPS.slice(0, 3) },
  implementCycles: { tunable: { kind: "int", min: 1, max: 8, step: 1, default: 6 } },
  profile: { tunable: { kind: "id" }, suffixes: STEPS },
  profileHighRisk: { tunable: { kind: "id" }, suffixes: STEPS.slice(1) },
};

// Prefix match, case-sensitive: these are never tunable, in the reader or the writer.
export const PROTECTED = ["verify", "scopeCheck", "mergeGate", "secondReview", "severities", "costCap"] as const;

export function isProtected(key: string): boolean {
  return PROTECTED.some((prefix) => key.startsWith(prefix));
}

// The tunable a key names, or null when the key is unknown.
export function tunableFor(key: string): Tunable | null {
  const dot = key.indexOf(".");
  const name = dot < 0 ? key : key.slice(0, dot);
  const spec = Object.hasOwn(TUNABLES, name) ? TUNABLES[name] : undefined;
  if (!spec) return null;
  if (!spec.suffixes) return dot < 0 ? spec.tunable : null;
  if (dot < 0) return null;
  const suffix = key.slice(dot + 1);
  if (spec.suffixes === "any") return suffix !== "" ? spec.tunable : null;
  return spec.suffixes.includes(suffix) ? spec.tunable : null;
}

// Why `value` is not allowed for `key`, or null when it is.
export function tuningProblem(key: string, value: unknown): string | null {
  if (isProtected(key)) return "protected";
  const tunable = tunableFor(key);
  if (!tunable) return "unknown key";
  if (tunable.kind === "int") {
    if (typeof value !== "number" || !Number.isInteger(value)) return "not an integer";
    if (value < tunable.min || value > tunable.max) return `outside ${tunable.min}-${tunable.max}`;
    if ((value - tunable.min) % tunable.step !== 0) return `not a multiple of ${tunable.step} from ${tunable.min}`;
    return null;
  }
  if (tunable.kind === "choice") {
    return typeof value === "string" && tunable.choices.includes(value) ? null : `not one of ${tunable.choices.join(", ")}`;
  }
  return typeof value === "string" && value.trim() !== "" ? null : "not a non-empty string";
}

export type Tuning = { overrides: Record<string, number | string>; warnings: string[] };

// Valid in-bounds overrides plus one warning for everything ignored. A missing file is not a warning. A `holdout`
// arm reads defaults (nothing is read), so the tuner has a control group.
export function readTuning(root: string, arm?: string): Tuning {
  const result: Tuning = { overrides: {}, warnings: [] };
  if (arm === "holdout") return result;
  const file = join(root, TUNING_FILE);
  if (!existsSync(file)) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    result.warnings.push(`tuning file ${TUNING_FILE} is not valid JSON; ignored`);
    return result;
  }
  const settings = (parsed as { settings?: unknown } | null)?.settings;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    result.warnings.push(`tuning file ${TUNING_FILE} has no settings object; ignored`);
    return result;
  }
  for (const [key, entry] of Object.entries(settings)) {
    const plain = typeof entry === "object" && entry !== null && !Array.isArray(entry);
    const value = plain ? (entry as { value?: unknown }).value : undefined;
    const problem = isProtected(key)
      ? "protected"
      : !tunableFor(key)
        ? "unknown key"
        : !plain
          ? "not an object"
          : value === undefined
            ? null
            : tuningProblem(key, value);
    if (problem) result.warnings.push(`tuning ${key} ignored: ${problem}`);
    else if (value !== undefined) result.overrides[key] = value as number | string;
  }
  return result;
}

type Settings = Record<string, Record<string, unknown>>;

// The file's settings object; an unreadable or misshapen file gives {} (the reader already ignores it, a write replaces it).
function readSettings(file: string): Settings {
  if (!existsSync(file)) return {};
  try {
    const existing = (JSON.parse(readFileSync(file, "utf8")) as { settings?: unknown } | null)?.settings;
    if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) return existing as Settings;
  } catch {
    // An unreadable file is replaced; the reader already ignores it.
  }
  return {};
}

function writeSettings(file: string, settings: Settings): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ settings }, null, 2)}\n`);
}

// Set one tunable. Throws on protected, unknown and out-of-bounds keys (so reviewRounds < 1 too). The file
// gets the code bounds, the new value and a history entry; other keys are kept as they are.
export function setTuning(root: string, key: string, value: number | string, why: string, now: string): void {
  const problem = tuningProblem(key, value);
  if (problem) throw new Error(`tuning ${key} refused: ${problem}`);
  const tunable = tunableFor(key) as Tunable;
  const file = join(root, TUNING_FILE);
  const settings = readSettings(file);
  const entry = settings[key] ?? {};
  const history = Array.isArray(entry.history) ? entry.history : [];
  const from = entry.value !== undefined && tuningProblem(key, entry.value) === null ? entry.value : tunable.kind === "id" ? null : tunable.default;
  const bounds = tunable.kind === "int" ? { default: tunable.default, min: tunable.min, max: tunable.max, step: tunable.step } : tunable.kind === "choice" ? { default: tunable.default } : {};
  settings[key] = { ...bounds, value, history: [...history, { at: now, from, to: value, why }] };
  writeSettings(file, settings);
}

// Put a promoted key back: `to` null clears the override (the step goes back to its default), else it is validated like
// setTuning. The history entry is marked `rollback: true` so the report and the promotion block can tell it from a change.
export function revertTuning(root: string, key: string, to: number | string | null, why: string, now: string): void {
  if (to !== null) {
    const problem = tuningProblem(key, to);
    if (problem) throw new Error(`tuning ${key} refused: ${problem}`);
  }
  const file = join(root, TUNING_FILE);
  const settings = readSettings(file);
  const { value: from, ...entry } = settings[key] ?? {};
  const history = Array.isArray(entry.history) ? entry.history : [];
  settings[key] = { ...entry, ...(to === null ? {} : { value: to }), history: [...history, { at: now, from: from ?? null, to, why, rollback: true }] };
  writeSettings(file, settings);
}

export type TuningHistoryEntry = { at: string; key: string; from: unknown; to: unknown; why: string; rollback?: true };

// Every well-formed history entry of a raw tuning file, with its key. `rollback` is only present when true.
export function tuningHistory(raw: unknown): TuningHistoryEntry[] {
  const settings = (raw as { settings?: unknown } | null | undefined)?.settings;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return [];
  return Object.entries(settings).flatMap(([key, entry]) => {
    const history = (entry as { history?: unknown } | null)?.history;
    if (!Array.isArray(history)) return [];
    return history
      .filter((h) => typeof h?.at === "string" && Number.isFinite(Date.parse(h.at)))
      .map((h) => ({ at: h.at as string, key, from: h.from, to: h.to, why: typeof h.why === "string" ? h.why : "", ...(h.rollback === true ? { rollback: true as const } : {}) }));
  });
}

// When `key` was last set (its newest history entry), or null when it never was.
export function tuningChangedAt(root: string, key: string): string | null {
  try {
    const settings = (JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")) as { settings?: Record<string, { history?: { at?: unknown }[] }> } | null)?.settings;
    const history = settings?.[key]?.history;
    const at = Array.isArray(history) ? history[history.length - 1]?.at : undefined;
    return typeof at === "string" ? at : null;
  } catch {
    return null;
  }
}

// The review-round limit for a repo: its tuned `reviewRounds` when valid, else `fallback` (the repo pipeline or host
// limit). Re-reads the file silently; warnings are raised once, at step start. A phase's own `retries` is applied by the caller.
export function tunedReviewRounds(root: string, fallback: number, arm?: string): number {
  const tuned = readTuning(root, arm).overrides.reviewRounds;
  return typeof tuned === "number" ? tuned : fallback;
}
