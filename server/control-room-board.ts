import { existsSync, readFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cardKey, type BoardView, type ButtonView, type CardKind, type CardView, type RunningView, type StepName, type StoryRef } from "../shared/control-room";
import { storyCost, type TelemetryRow } from "./context-telemetry";
import { dirsIn, frontmatter, initiativeLoopState, initiativesDir, initiativeTitle, PHASE_FILE, PHASES_DIR, readStoryFiles } from "./harness-layout";
import { storyCap } from "./initiative-loop";

// The Control Room's board view (see CONTEXT.md, "Control Room"): pure over story files plus injected readers.
// Only the story fields read below reach a view; raw frontmatter is never passed through.

export const OWNED_BY_FACTORY = "Owned by the factory; ask the manager.";
export const NOT_CONNECTED_REASON = "Not connected";
export const NO_PR_LINK = "No GitHub link for this PR";

export type BoardInputs = {
  // Repo roots that hold `.harness/initiatives/`.
  repos: string[];
  connected: boolean;
  rows: TelemetryRow[];
  // The base cost cap in dollars; a story's own `cost_cap_usd` wins.
  baseCap: number;
  // Whether a factory slice names the story file (by its path).
  adopted: (storyPath: string) => boolean;
  // The GitHub URL of each repo root, for PR links; a repo missing here gets a disabled link.
  repoUrls?: Record<string, string>;
  // The clock for `quiet`; tests inject one.
  now?: Date;
};

// H1's kinds, in the order they show.
const ORDER: CardKind[] = ["plan", "cap", "ready-to-merge", "stuck", "step-blocked", "ci-gave-up"];

const KIND_LABEL: Partial<Record<CardKind, string>> = {
  plan: "Plan waiting",
  cap: "Cost cap reached",
  "ready-to-merge": "Ready to merge",
  stuck: "Stuck",
  "step-blocked": "Step blocked",
  "ci-gave-up": "CI gave up",
};

// Which card a story's state makes, or null: stuck → stuck; cost-cap → cap; ci → ci-gave-up; cost-cap-left → none;
// every other block kind (step, retry-limit, start, pr, none) → step-blocked.
function kindOf(meta: Record<string, string>): CardKind | null {
  if (meta.status === "awaiting-approval") return "plan";
  if (meta.status === "pr-open" && meta.ci === "green") return "ready-to-merge";
  if (meta.status !== "blocked") return null;
  switch (meta.block_kind) {
    case "cost-cap-left":
      return null;
    case "cost-cap":
      return "cap";
    case "stuck":
      return "stuck";
    case "ci":
      return "ci-gave-up";
    default:
      return "step-blocked";
  }
}

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const phaseTitle = (dir: string, fallback: string) => frontmatter(readText(join(dir, PHASE_FILE))).title || fallback;

const money = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

function button(
  ref: StoryRef,
  action: ButtonView["action"],
  label: string,
  primary: boolean,
  extra: Record<string, unknown> = {},
): ButtonView {
  return { action, label, primary, confirm: null, disabled: null, input: { ...ref, ...extra } };
}

// These actions message or start an agent; leave and open-pr only touch files or the browser.
const NEEDS_PASEO = new Set<ButtonView["action"]>(["approve", "nudge", "restart", "retry"]);

export function buildCards(inputs: BoardInputs): CardView[] {
  const found: { card: CardView; at: string }[] = [];
  for (const repo of inputs.repos) {
    const root = initiativesDir(repo);
    for (const initiative of dirsIn(root)) {
      const phasesRoot = join(root, initiative, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        const phase = phaseTitle(join(phasesRoot, phaseDir), phaseDir);
        for (const file of readStoryFiles(join(phasesRoot, phaseDir))) {
          const meta = file.meta;
          const kind = kindOf(meta);
          if (!kind) continue;
          const ref: StoryRef = { repo, initiative, storyId: file.id };
          const pr = Number(meta.pr) > 0 ? Number(meta.pr) : null;
          const owned = inputs.adopted(file.path);
          const base = inputs.repoUrls?.[repo];
          const prUrl = pr !== null && base ? `${base.replace(/\/+$/, "")}/pull/${pr}` : null;
          let sentence: string;
          let cap: CardView["cap"] = null;
          let buttons: ButtonView[];
          if (kind === "plan") {
            sentence = "Plan is ready for approval.";
            buttons = [button(ref, "approve", "Approve plan", true)];
          } else if (kind === "cap") {
            const capUsd = storyCap(meta, inputs.baseCap);
            const spentUsd = storyCost(inputs.rows, { initiative, story: file.id }) ?? 0;
            cap = { spentUsd, capUsd, nextCapUsd: capUsd + inputs.baseCap };
            sentence = `Spent $${spentUsd.toFixed(2)} of $${money(capUsd)} cap.`;
            buttons = [button(ref, "leave", "Leave stopped", true)];
          } else if (kind === "ready-to-merge") {
            sentence = pr === null ? "The PR is green on the latest commit." : `PR #${pr} is green on the latest commit.`;
            buttons = [button(ref, "open-pr", "Review & merge", true, { pr, url: prUrl })];
          } else if (kind === "stuck") {
            sentence = "The agent stopped and is waiting.";
            buttons = [button(ref, "restart", "Restart from handoff", true), button(ref, "nudge", "Nudge", false)];
          } else if (kind === "step-blocked") {
            sentence = "A step stopped and needs a retry.";
            buttons = [button(ref, "retry", "Retry", true), button(ref, "nudge", "Nudge", false)];
          } else {
            sentence = pr === null ? "CI gave up on the pull request." : `CI gave up on PR #${pr}.`;
            buttons = [button(ref, "retry", "Retry", true), button(ref, "open-pr", "Open PR", false, { pr, url: prUrl })];
          }
          buttons = buttons.map((b) => ({
            ...b,
            disabled: owned
              ? OWNED_BY_FACTORY
              : !inputs.connected && NEEDS_PASEO.has(b.action)
                ? NOT_CONNECTED_REASON
                : b.action === "open-pr" && !b.input.url
                  ? NO_PR_LINK
                  : null,
          }));
          const at = meta.blocked_at || "";
          found.push({
            at,
            card: {
              key: cardKey(ref, kind),
              kind,
              kindLabel: KIND_LABEL[kind] ?? kind,
              story: { ...ref, title: meta.title || file.id, phase },
              since: at || null,
              sentence,
              cap,
              buttons,
              ownedByFactory: owned,
            },
          });
        }
      }
    }
  }
  // Kind order, then oldest blocked_at (none last), then file order.
  return found
    .map((item, i) => ({ ...item, i }))
    .sort(
      (a, b) =>
        ORDER.indexOf(a.card.kind) - ORDER.indexOf(b.card.kind) ||
        (a.at || "￿").localeCompare(b.at || "￿") ||
        a.i - b.i,
    )
    .map((item) => item.card);
}

const RUNNING = new Set(["planning", "implementing", "reviewing", "fixing", "diagnosing"]);
const STEP_OF: Record<string, StepName> = {
  planning: "plan",
  diagnosing: "plan",
  implementing: "implement",
  fixing: "implement",
  reviewing: "review",
  "pr-open": "pr",
};
const QUIET_MS = 10 * 60_000;

const mtimeMs = (file: string) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

// Newest mtime of the story file, the worktree's state file and its logs, or null when none exists.
function lastActivity(storyPath: string, worktree: string): number | null {
  const files = [storyPath];
  if (worktree) {
    const harness = join(worktree, ".harness");
    files.push(join(harness, "state.md"));
    const logs = join(harness, "logs");
    if (existsSync(logs)) files.push(...readdirSync(logs).map((name) => join(logs, name)));
  }
  const newest = Math.max(...files.map(mtimeMs));
  return newest > 0 ? newest : null;
}

// Stories a loop is working on now: mid-step, or pr-open while CI has not passed.
export function buildRunning(inputs: BoardInputs): RunningView[] {
  const now = (inputs.now ?? new Date()).getTime();
  const out: RunningView[] = [];
  for (const repo of inputs.repos) {
    const root = initiativesDir(repo);
    for (const initiative of dirsIn(root)) {
      const phasesRoot = join(root, initiative, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        const phase = phaseTitle(join(phasesRoot, phaseDir), phaseDir);
        for (const file of readStoryFiles(join(phasesRoot, phaseDir))) {
          const meta = file.meta;
          const running = RUNNING.has(meta.status) || (meta.status === "pr-open" && meta.ci !== "green");
          if (!running) continue;
          const last = lastActivity(file.path, meta.worktree || "");
          out.push({
            story: { repo, initiative, storyId: file.id, title: meta.title || file.id, phase },
            step: STEP_OF[meta.status] ?? "implement",
            round: Number(meta.round) > 0 ? Number(meta.round) : 1,
            startedAt: meta.step_started_at || null,
            lastActivityAt: last === null ? null : new Date(last).toISOString(),
            quiet: last !== null && now - last > QUIET_MS,
            pr: Number(meta.pr) > 0 ? Number(meta.pr) : null,
            ci: meta.ci === "pending" || meta.ci === "green" || meta.ci === "failing" ? meta.ci : null,
            pauseAfterStep: false,
          });
        }
      }
    }
  }
  return out;
}

// The whole board. `live` is filled by the server once it knows what the plugin loaded.
export function buildBoard(inputs: BoardInputs): BoardView {
  const initiatives: BoardView["initiatives"] = [];
  const phases: BoardView["phases"] = [];
  for (const repo of inputs.repos) {
    const root = initiativesDir(repo);
    for (const slug of dirsIn(root)) {
      const dir = join(root, slug);
      initiatives.push({ repo, slug, title: initiativeTitle(dir), loop: initiativeLoopState(dir) });
      const phasesRoot = join(dir, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        const epicDir = join(phasesRoot, phaseDir);
        const meta = frontmatter(readText(join(epicDir, PHASE_FILE)));
        const stories = readStoryFiles(epicDir);
        const merged = stories.filter((s) => s.meta.status === "merged").length;
        const active = stories.some((s) => RUNNING.has(s.meta.status) || s.meta.status === "pr-open");
        phases.push({
          repo,
          initiative: slug,
          id: meta.phase || phaseDir.split("-")[0],
          title: meta.title || phaseDir,
          merged,
          total: stories.length,
          state: stories.length > 0 && merged === stories.length ? "done" : active ? "active" : "todo",
        });
      }
    }
  }
  const needsYou = buildCards(inputs);
  const running = buildRunning(inputs);
  return {
    connected: inputs.connected,
    initiatives,
    phases,
    loop: { parallel: 0, inFlight: running.length, ready: 0, paused: false, holdWindow: null, usagePausedUntil: null },
    needsYou,
    running,
    live: null,
    autoConfirm: { cap: false, round: false, parallel: false },
  };
}

// A cheap fingerprint of what the board is built from: every initiative, phase and story file's mtime, plus each
// running story's worktree files, the connection and the minute (quiet and ages move with the clock). When it is
// unchanged the last board is still right, so the server skips the rebuild and its telemetry read.
export function boardSignature(repos: string[], connected: boolean, now: Date = new Date()): string {
  const parts: string[] = [connected ? "on" : "off", String(Math.floor(now.getTime() / 60_000))];
  for (const repo of repos) {
    const root = initiativesDir(repo);
    for (const initiative of dirsIn(root)) {
      parts.push(`${join(root, initiative)}:${mtimeMs(join(root, initiative, "initiative.md"))}`);
      const phasesRoot = join(root, initiative, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        parts.push(`${phaseDir}:${mtimeMs(join(phasesRoot, phaseDir, PHASE_FILE))}`);
        for (const file of readStoryFiles(join(phasesRoot, phaseDir))) {
          parts.push(`${file.path}:${mtimeMs(file.path)}:${lastActivity(file.path, file.meta.worktree || "") ?? 0}`);
        }
      }
    }
  }
  return parts.join("|");
}
