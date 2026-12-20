// The context meter: turns what a session reports into a context reading (see CONTEXT.md,
// "Context meter"). Pure and provider-blind: no UI, host-plugin or schema imports, and no
// `provider === …` branches. The input types are structural so the host's ProviderUsage,
// ProviderCommand and timeline items fit without an import.

export type Level = "ok" | "amber" | "red" | "unknown";
export type Capability = "full" | "partial" | "basic";
export type CompactStrategy = "native" | "fresh";

export type ContextSnapshot = {
  usage: { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null;
  commands: { name: string }[];
};

// Absolute token counts, as the pill and the story panel show them.
export type Thresholds = { amber: number; red: number };

// A step's policy: warn and act as a percent of the session's window, and what act does.
export type StepPolicy = { warn: number; act: number; mode: "compact" | "fresh" };

// The step's policy, and `default`'s for a session that reports no window. `actTokens` caps act at a token count
// whatever the window (a factory manager's), with warn capped at the same share of it.
export type MeterPolicy = { step: StepPolicy; fallback: StepPolicy; actTokens?: number };

export const FALLBACK_WINDOW = 200_000;

// A factory manager compacts in place by this many tokens, on any window.
export const MANAGER_ACT_TOKENS = 100_000;

// Loop steps cap compaction at this many tokens so 1M-window sessions stay bounded (200k-window 85% = 170k is unaffected).
export const STEP_ACT_TOKENS = 180_000;

// Percent of the window as tokens: the step's of `max`, else the fallback's of 200k, then capped by `actTokens`.
export function thresholdsFor(policy: MeterPolicy, max: number | null): Thresholds {
  const { warn, act } = max === null ? policy.fallback : policy.step;
  const window = max ?? FALLBACK_WINDOW;
  const red = (window * act) / 100;
  const amber = (window * warn) / 100;
  const cap = policy.actTokens;
  if (cap === undefined || cap >= red) return { amber, red };
  return { amber: Math.min(amber, (cap * warn) / act), red: cap };
}

export type ContextReading = {
  used: number | null;
  max: number | null;
  level: Level;
  capability: Capability;
  strategy: CompactStrategy;
};

export function readContext(snapshot: ContextSnapshot, policy: MeterPolicy): ContextReading {
  const used = snapshot.usage?.contextWindowUsedTokens ?? null;
  // A window of 0 is no window: as a max it would make every reading red.
  const reported = snapshot.usage?.contextWindowMaxTokens ?? null;
  const max = reported !== null && reported > 0 ? reported : null;
  // Exact name match: `autocompact` and friends are not the native compact command.
  const hasCompact = snapshot.commands.some((command) => command.name === "compact");
  const thresholds = thresholdsFor(policy, max);
  const level: Level =
    used === null ? "unknown" : used >= thresholds.red ? "red" : used >= thresholds.amber ? "amber" : "ok";
  const capability: Capability = used === null ? "basic" : hasCompact ? "full" : "partial";
  return { used, max, level, capability, strategy: hasCompact ? "native" : "fresh" };
}

// Per-session warning memory. The caller records each warning it raises; S2's watch resets
// memory after a detected compaction so warnings re-arm.
export type WarningMemory = {
  warned: ("amber" | "red")[];
  mode: "normal" | "remind" | "ignore";
  // Auto-compact: armed until one is started ("sent") or the user opts the session out ("skipped").
  auto: "armed" | "sent" | "skipped";
};

export type Warning = { level: "amber" | "red" };

// Once per level: amber, then red. Remind waits for red; Ignore stays silent.
export function nextWarning(memory: WarningMemory, reading: ContextReading): Warning | null {
  if (memory.mode === "ignore") return null;
  if (reading.level !== "amber" && reading.level !== "red") return null;
  if (reading.level === "amber" && memory.mode === "remind") return null;
  return memory.warned.includes(reading.level) ? null : { level: reading.level };
}

// What act % does: the step's mode, and `fallback` when `compact` had to start fresh because the
// session has no `/compact`. `reading.strategy` is capability only, so a manual Compact ignores the mode.
export function actStrategy(
  mode: StepPolicy["mode"],
  reading: ContextReading,
): { strategy: CompactStrategy; fallback: boolean } {
  if (mode === "fresh") return { strategy: "fresh", fallback: false };
  return reading.strategy === "native"
    ? { strategy: "native", fallback: false }
    : { strategy: "fresh", fallback: true };
}

export type AutoCompactGuards = {
  enabled: boolean;
  running: boolean;
  pendingPermissions: boolean;
  completed: boolean;
  replay: boolean;
};

// Compact on its own once per red crossing, only when nothing else is going on in the session.
export function shouldAutoCompact(memory: WarningMemory, reading: ContextReading, guards: AutoCompactGuards): boolean {
  if (reading.level !== "red" || memory.mode === "ignore" || memory.auto !== "armed") return false;
  return guards.enabled && !guards.running && !guards.pendingPermissions && guards.completed && !guards.replay;
}

// A timeline item as the meter sees it. Only `compaction` items matter; S2's watch passes just
// the items it has not seen yet.
export type CompactionItem = { type: string; status?: string; preTokens?: number };

export type Compaction = { kind: "native" | "inferred"; preTokens: number | null };

// A completed `compaction` item is native. Without one, a drop to under half the previous
// reading is inferred (an auto-compact the session did not report).
export function detectCompaction(
  prev: ContextReading | null,
  next: ContextReading,
  items: readonly CompactionItem[],
): Compaction | null {
  const item = items.find((i) => i.type === "compaction" && i.status === "completed");
  if (item) return { kind: "native", preTokens: item.preTokens ?? prev?.used ?? null };
  if (prev?.used == null || next.used === null) return null;
  return next.used < prev.used / 2 ? { kind: "inferred", preTokens: prev.used } : null;
}
