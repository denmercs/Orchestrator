import { existsSync, readFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PLAIN_CAUSE, type BlockCause } from "../shared/block-cause";
import { clockTime } from "../shared/plan-usage";
import { runnableSlices, type Factory } from "../shared/factory";
import { cardKey, type BoardView, type ButtonView, type CardKind, type CardView, type LiveView, type RunningView, type StepName, type StoryRef } from "../shared/control-room";
import { storyCost, type TelemetryRow } from "./context-telemetry";
import { readVerifyRuns } from "./verify-store";
import { dirsIn, frontmatter, initiativeLoopState, initiativesDir, initiativeTitle, PHASE_FILE, PHASES_DIR, readStoryFiles } from "./harness-layout";
import { activePhase, initiativeAt, phaseHeld, readyStories, storyCap } from "./initiative-loop";
import { storyKey } from "./factory-layout";
import { storyGate, verifyChip, verifyFailedSentence } from "./control-room-verify";
import { COULDNT_RUN } from "./verify-gate";
import { mergeAllowed, type VerifyGate } from "../shared/verify";
import { PLAIN_SIGNAL } from "../shared/stuck";
import { phaseAccepted } from "./phase-acceptance";
import { baseBranch, conflictBlock, readFindings, roundLimitBlock } from "../shared/story-method";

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
  // Whether an outside pipeline's factory slice (`pipeline: external`) names the story file.
  external?: (storyPath: string) => boolean;
  // Whether a slice listed under a mission in the board's `factory` names the story file.
  listed?: (storyPath: string) => boolean;
  // The harness repo's factory, read once by the caller; null or absent when it has none.
  factory?: Factory | null;
  // The GitHub URL of each repo root, for PR links; a repo missing here gets a disabled link.
  repoUrls?: Record<string, string>;
  // The clock for `quiet`; tests inject one.
  now?: Date;
  // The loop's hold window: its label, and whether it is on now. Null when none is set.
  holdWindow?: { label: string; active: boolean } | null;
  // The Paseo parallel setting, the Control Room override over it (null when none), and the "don't ask again" boxes.
  parallelSetting?: number;
  parallelOverride?: number | null;
  autoConfirm?: BoardView["autoConfirm"];
};

// H1's kinds, in the order they show.
const ORDER: CardKind[] = ["plan", "cap", "round-limit", "pr-conflict", "second-review-stale", "ready-to-merge", "stuck", "step-blocked", "ci-gave-up", "verify-failed", "usage-pause", "new-story", "paused", "not-live"];

const KIND_LABEL: Partial<Record<CardKind, string>> = {
  plan: "Plan waiting",
  cap: "Cost cap reached",
  "round-limit": "Review round limit",
  "pr-conflict": "PR conflicts",
  "ready-to-merge": "Ready to merge",
  stuck: "Stuck",
  "step-blocked": "Step blocked",
  "ci-gave-up": "CI gave up",
  "verify-failed": "Verify failed",
  "second-review-stale": "Second Review stale",
  "usage-pause": "Usage pause",
  "new-story": "New story",
  paused: "Paused",
  "not-live": "Not live",
};

// Which card a story's state makes, or null: stuck → stuck; cost-cap → cap; ci → ci-gave-up; cost-cap-left → none;
// every other block kind (step, start, pr, none) → step-blocked.
// A usage pause whose reset has passed on a story that is neither blocked nor merged also makes a card.
export const pauseOver = (meta: Record<string, string>, now: number) =>
  meta.status !== "blocked" && meta.status !== "merged" && Date.parse(meta.paused_until ?? "") <= now;

// A green PR is ready to merge only when Verify allows its head (the commit Verify last named); an absent gate keeps the old rule.
// The second Review's hold is its own card, so this asks Verify alone.
const mergeReady = (gate: VerifyGate | undefined) => !gate?.configured || (gate.verifySha !== null && mergeAllowed({ ...gate, secondReview: null }, gate.verifySha).ok);

// The second Review holds the merge: high-risk files changed since it (or this head was not compared yet).
const secondHeld = (gate: VerifyGate | undefined) => !!gate?.secondReview && (gate.secondReview.stale === null || gate.secondReview.stale.length > 0);

// The plain words for a story's recorded block cause; null for none or one this build doesn't know.
export const causeWords = (cause: string | undefined) => (cause && cause in PLAIN_CAUSE ? PLAIN_CAUSE[cause as BlockCause] : null);

export function kindOf(meta: Record<string, string>, now: number, gate?: VerifyGate): CardKind | null {
  if (meta.status === "awaiting-approval") return "plan";
  if (meta.status === "pr-open" && meta.ci === "green" && mergeReady(gate)) return secondHeld(gate) ? "second-review-stale" : "ready-to-merge";
  // Verify failed at the head and Fix CI will not chase it: it gave up (blocked ci) or is off (skipped at that head).
  if (gate?.configured && gate.status === "failed" && meta.status === "pr-open" && meta.ci_fix === "skipped" && meta.fixed_sha === gate.verifySha) return "verify-failed";
  if (meta.status === "todo" && meta.discovered_from && !meta.discovered_seen && meta.hold?.trim().toLowerCase() !== "true") return "new-story";
  if (meta.status !== "blocked") return pauseOver(meta, now) ? "usage-pause" : null;
  switch (meta.block_kind) {
    case "cost-cap-left":
      return null;
    case "cost-cap":
      return "cap";
    case "step":
      return meta.step === "review" && roundLimitBlock(meta.blocked_reason ?? "") ? "round-limit" : "step-blocked";
    case "pr":
      return conflictBlock(meta.blocked_reason ?? "") ? "pr-conflict" : "step-blocked";
    case "stuck":
      return "stuck";
    case "ci":
      return gate?.configured && gate.status === "failed" ? "verify-failed" : "ci-gave-up";
    case "manager-pause":
      return "paused";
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
// A todo story's Resume now only clears the pause, so it works without Paseo.
const NEEDS_PASEO = new Set<ButtonView["action"]>(["approve", "nudge", "restart", "retry", "resume-stuck", "resume-paused", "resume-manager-pause", "raise-cap", "grant-round", "fix-conflicts", "merge", "second-review"]);

// The one card for merged stories the loaded plugin does not contain yet; null when live, unknown or nothing is behind.
// It has no story, and its buttons take no story ref: they only run git on the plugin checkout.
export function notLiveCard(live: LiveView | null | undefined): CardView | null {
  if (live?.state !== "behind" || live.notLive.length === 0) return null;
  const n = live.notLive.length;
  const plugin = (action: ButtonView["action"], label: string, primary: boolean): ButtonView => ({ action, label, primary, confirm: null, disabled: null, input: {} });
  return {
    key: "not-live",
    kind: "not-live",
    kindLabel: KIND_LABEL["not-live"] ?? "not-live",
    story: null,
    since: null,
    sentence: live.reloadNeeded
      ? `Pulled: reload the plugin in Paseo to run ${n} merged ${n === 1 ? "story" : "stories"}`
      : `${n} merged ${n === 1 ? "story is" : "stories are"} not running yet`,
    cause: null,
    cap: null,
    round: null,
    ownedByFactory: false,
    // Once pulled there is nothing left to pull; reloading in Paseo is the next step.
    buttons: live.reloadNeeded ? [plugin("show-changes", "Show changes", true)] : [plugin("update-plugin", "Update plugin…", true), plugin("show-changes", "Show changes", false)],
  };
}

// A board with the live view set and its Not live card (last) added, or removed when nothing is behind.
export function withLive(board: BoardView, live: LiveView | null | undefined): BoardView {
  const card = notLiveCard(live);
  return { ...board, live: live ?? null, needsYou: [...board.needsYou.filter((c) => c.kind !== "not-live"), ...(card ? [card] : [])] };
}

export function buildCards(inputs: BoardInputs): CardView[] {
  const now = (inputs.now ?? new Date()).getTime();
  const found: { card: CardView; at: string }[] = [];
  for (const repo of inputs.repos) {
    const root = initiativesDir(repo);
    for (const initiative of dirsIn(root)) {
      const phasesRoot = join(root, initiative, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        const phase = phaseTitle(join(phasesRoot, phaseDir), phaseDir);
        for (const file of readStoryFiles(join(phasesRoot, phaseDir))) {
          const meta = file.meta;
          const kind = kindOf(meta, now, storyGate(repo, meta));
          if (!kind) continue;
          const ref: StoryRef = { repo, initiative, storyId: file.id };
          const pr = Number(meta.pr) > 0 ? Number(meta.pr) : null;
          const owned = inputs.adopted(file.path);
          const base = inputs.repoUrls?.[repo];
          const prUrl = pr !== null && base ? `${base.replace(/\/+$/, "")}/pull/${pr}` : null;
          let sentence: string;
          let cap: CardView["cap"] = null;
          let round: CardView["round"] = null;
          let buttons: ButtonView[];
          if (kind === "plan") {
            sentence = "Plan is ready for approval.";
            buttons = [button(ref, "approve", "Approve plan", true)];
          } else if (kind === "cap") {
            const capUsd = storyCap(meta, inputs.baseCap);
            const spentUsd = storyCost(inputs.rows, { initiative, story: file.id, phase: phaseDir }) ?? 0;
            cap = { spentUsd, capUsd, nextCapUsd: capUsd + inputs.baseCap };
            sentence = `Spent $${spentUsd.toFixed(2)} of $${money(capUsd)} cap.`;
            buttons = [
              { ...button(ref, "raise-cap", `Raise cap to $${money(cap.nextCapUsd)}…`, true, { capUsd: cap.nextCapUsd }), confirm: "cap" },
              button(ref, "raise-cap", "Set custom cap…", false, { custom: true }),
              button(ref, "leave", "Leave stopped", false),
            ];
          } else if (kind === "round-limit") {
            const limit = roundLimitBlock(meta.blocked_reason ?? "");
            const blocking = limit?.blocking ?? 0;
            sentence = `Review still has ${blocking} blocking ${blocking === 1 ? "finding" : "findings"} after ${limit?.rounds ?? 0} rounds.`;
            const state = meta.worktree ? readText(join(meta.worktree, ".harness", "state.md")) : "";
            round = {
              findings: readFindings(state)
                .filter((f) => !f.done && f.severity === "blocking")
                .map((f) => f.text),
            };
            buttons = [
              { ...button(ref, "grant-round", "Grant one more round…", true), confirm: "round" },
              button(ref, "read-findings", "Read findings", false),
              button(ref, "leave-blocked", "Leave blocked", false),
            ];
          } else if (kind === "ready-to-merge") {
            sentence = pr === null ? "The PR is green on the latest commit." : `PR #${pr} is green on the latest commit.`;
            buttons = [
              { ...button(ref, "merge", "Merge…", true), confirm: "merge" },
              button(ref, "open-pr", "Open PR", false, { pr, url: prUrl }),
            ];
          } else if (kind === "second-review-stale") {
            const head = (meta.second_review_recheck_sha || meta.second_review_stale_sha || "").slice(0, 7);
            const open = button(ref, "open-pr", "Open PR", false, { pr, url: prUrl });
            const stale = storyGate(repo, meta).secondReview?.stale ?? null;
            const again = (primary: boolean) => button(ref, "second-review", "Run second Review", primary);
            if (meta.second_review_recheck) {
              sentence = `Second Review is running on ${head}`;
              buttons = [button(ref, "view-log", "View log", true, { agentId: meta.second_review_recheck }), open];
            } else if (Number(meta.second_review_findings) > 0) {
              const n = Number(meta.second_review_findings);
              sentence = `Second Review found ${n} ${n === 1 ? "issue" : "issues"} at ${head}`;
              const state = meta.worktree ? readText(join(meta.worktree, ".harness", "state.md")) : "";
              round = { findings: readFindings(state).filter((f) => !f.done).map((f) => f.text) };
              buttons = [button(ref, "read-findings", "Read findings", true), again(false), open];
            } else {
              sentence = stale === null ? "High-risk files not yet compared with the second Review" : `High-risk files changed since the second Review: ${stale.join(", ")}`;
              buttons = [again(true), open];
            }
          } else if (kind === "pr-conflict") {
            const base = baseBranch(meta.base);
            const open = button(ref, "open-pr", "Open PR", false, { pr, url: prUrl });
            if (meta.conflict_fixer) {
              sentence = "Fixing conflicts";
              // View log reads the story's agent through api/agent-log, so it needs Paseo like the other buttons.
              buttons = [button(ref, "view-log", "View log", true, { agentId: meta.conflict_fixer }), open, button(ref, "pause-story", "Pause story", false)];
            } else {
              sentence = pr === null ? `The PR conflicts with ${base}.` : `PR #${pr} conflicts with ${base}.`;
              buttons = [{ ...button(ref, "fix-conflicts", "Fix conflicts (agent)…", true), confirm: "conflict" }, open, button(ref, "pause-story", "Pause story", false)];
            }
          } else if (kind === "stuck") {
            const evidence = Object.hasOwn(PLAIN_SIGNAL, meta.stuck_signal) ? PLAIN_SIGNAL[meta.stuck_signal as keyof typeof PLAIN_SIGNAL] : "";
            sentence = evidence ? `The agent stopped and is waiting (${evidence}).` : "The agent stopped and is waiting.";
            buttons = [
              button(ref, "resume-stuck", "Resume agent", true),
              button(ref, "restart", "Restart step", false),
              button(ref, "pause-story", "Pause story", false),
            ];
          } else if (kind === "usage-pause") {
            sentence = `Paused for usage limit, reset at ${clockTime(new Date(meta.paused_until))}.`;
            const held = inputs.holdWindow?.active === true;
            buttons = [{ ...button(ref, "resume-paused", held ? "Resume now…" : "Resume now", true), confirm: held ? "hold" : null }];
          } else if (kind === "new-story") {
            sentence = `${meta.discovered_from === "acceptance" ? "Phase acceptance" : `Review of ${meta.discovered_from}`} filed ${file.id}: ${meta.title || file.id}.`;
            buttons = [button(ref, "keep-story", "Keep", true), button(ref, "hold-story", "Hold story", false)];
          } else if (kind === "paused") {
            sentence = "Paused at your request.";
            buttons = [button(ref, "resume-manager-pause", "Resume", true)];
          } else if (kind === "step-blocked") {
            const unrun = (meta.blocked_reason ?? "").startsWith(COULDNT_RUN);
            sentence = unrun ? meta.blocked_reason : "A step stopped and needs a retry.";
            buttons = [unrun ? button(ref, "rerun-verify", "Run Verify again", true) : button(ref, "retry", "Retry", true), button(ref, "nudge", "Nudge", false)];
          } else if (kind === "verify-failed") {
            const runs = readVerifyRuns(join(root, initiative), file.id);
            const failed = runs.find((r) => !r.ok && r.sha === meta.verify_sha) ?? runs.find((r) => !r.ok);
            sentence = failed ? verifyFailedSentence(failed) : "Verify failed.";
            buttons = [
              button(ref, "open-verify", "Open Verify log", true),
              button(ref, "rerun-verify", "Run Verify again", false),
              button(ref, "open-pr", "Open PR", false, { pr, url: prUrl }),
            ];
          } else {
            sentence = pr === null ? "CI gave up on the pull request." : `CI gave up on PR #${pr}.`;
            buttons = [button(ref, "retry", "Retry", true), button(ref, "open-pr", "Open PR", false, { pr, url: prUrl })];
          }
          buttons = buttons.map((b) => ({
            ...b,
            disabled: owned
              ? OWNED_BY_FACTORY
              : !inputs.connected && (b.action === "view-log" || NEEDS_PASEO.has(b.action)) && !(b.action === "resume-paused" && meta.status === "todo")
                  ? NOT_CONNECTED_REASON
                  : b.action === "open-pr" && !b.input.url
                    ? NO_PR_LINK
                    : null,
          }));
          const at = meta.blocked_at || (kind === "usage-pause" ? meta.paused_until : "") || "";
          found.push({
            at,
            card: {
              key: cardKey(ref, kind),
              kind,
              kindLabel: KIND_LABEL[kind] ?? kind,
              story: { ...ref, title: meta.title || file.id, phase },
              since: at || null,
              sentence,
              cause: meta.status === "blocked" ? causeWords(meta.block_cause) : null,
              cap,
              round,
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
          if (!running || pauseOver(meta, now)) continue;
          const last = lastActivity(file.path, meta.worktree || "");
          out.push({
            story: { repo, initiative, storyId: file.id, title: meta.title || file.id, phase },
            owner: inputs.adopted(file.path) ? "factory" : inputs.external?.(file.path) ? "external" : "loop",
            underMission: inputs.adopted(file.path) && inputs.listed?.(file.path) === true,
            step: STEP_OF[meta.status] ?? "implement",
            round: Number(meta.round) > 0 ? Number(meta.round) : 1,
            startedAt: meta.step_started_at || null,
            lastActivityAt: last === null ? null : new Date(last).toISOString(),
            quiet: last !== null && now - last > QUIET_MS,
            pr: Number(meta.pr) > 0 ? Number(meta.pr) : null,
            ci: meta.ci === "pending" || meta.ci === "green" || meta.ci === "failing" ? meta.ci : null,
            pauseAfterStep: meta.pause_after_step === "true",
            pausedUntil: Date.parse(meta.paused_until ?? "") > now ? meta.paused_until : null,
            ...verifyChip(meta, storyGate(repo, meta), repo),
          });
        }
      }
    }
  }
  return out;
}

// The factory missions with a runnable slice, each with those slices; an external slice is the other pipeline's, so it never shows here.
function buildFactory(factory: Factory | null | undefined): BoardView["factory"] {
  if (!factory) return [];
  const running = runnableSlices(factory);
  return factory.missions
    .map((mission) => ({
      id: mission.id,
      outcome: mission.outcome.split("\n")[0].trim(),
      slices: running.filter((slice) => slice.mission === mission.id).map((slice) => ({ id: slice.id, phase: slice.state.phase, seat: slice.state.seat })),
    }))
    .filter((mission) => mission.slices.length > 0);
}

// The stories an initiative could start in its active phase now (none in a held phase).
function readyCount(repo: string, slug: string, adopted: (path: string) => boolean): number {
  try {
    const init = initiativeAt(repo, slug);
    const { phaseDir, done } = activePhase(init);
    if (done || !phaseDir || phaseHeld(phaseDir)) return 0;
    const owned = new Set(readStoryFiles(phaseDir).filter((s) => adopted(s.path)).map((s) => storyKey(s.path)));
    return readyStories(init, phaseDir, owned).length;
  } catch {
    return 0;
  }
}

// The whole board. `live` is filled by the server once it knows what the plugin loaded.
export function buildBoard(inputs: BoardInputs): BoardView {
  const initiatives: BoardView["initiatives"] = [];
  let ready = 0;
  const phases: BoardView["phases"] = [];
  for (const repo of inputs.repos) {
    const root = initiativesDir(repo);
    for (const slug of dirsIn(root)) {
      const dir = join(root, slug);
      const loopState = initiativeLoopState(dir);
      initiatives.push({ repo, slug, title: initiativeTitle(dir), loop: loopState });
      if (loopState !== "done") ready += readyCount(repo, slug, inputs.adopted);
      const phasesRoot = join(dir, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        const epicDir = join(phasesRoot, phaseDir);
        const meta = frontmatter(readText(join(epicDir, PHASE_FILE)));
        const stories = readStoryFiles(epicDir);
        const merged = stories.filter((s) => s.meta.status === "merged").length;
        const active = stories.some((s) => RUNNING.has(s.meta.status) || s.meta.status === "pr-open");
        const held = phaseHeld(epicDir);
        phases.push({
          repo,
          initiative: slug,
          id: meta.phase || phaseDir.split("-")[0],
          dir: phaseDir,
          title: meta.title || phaseDir,
          merged,
          total: stories.length,
          legacyHold: held && meta.hold?.trim().toLowerCase() !== "true",
          state: phaseAccepted(epicDir) ? "done" : held ? "held" : active ? "active" : "todo",
        });
      }
    }
  }
  const needsYou = buildCards(inputs);
  const running = buildRunning(inputs);
  const now = (inputs.now ?? new Date()).getTime();
  // The loop-wide gate: the latest future pause no provider limit owns (see `advance`).
  let gate = 0;
  const usageResumable: StoryRef[] = [];
  for (const repo of inputs.repos) {
    const root = initiativesDir(repo);
    for (const initiative of dirsIn(root)) {
      const phasesRoot = join(root, initiative, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        for (const file of readStoryFiles(join(phasesRoot, phaseDir))) {
          const until = Date.parse(file.meta.paused_until ?? "");
          if (!file.meta.paused_for && until > now) gate = Math.max(gate, until);
          if (pauseOver(file.meta, now)) usageResumable.push({ repo, initiative, storyId: file.id });
        }
      }
    }
  }
  return {
    connected: inputs.connected,
    initiatives,
    phases,
    loop: { parallel: inputs.parallelOverride ?? inputs.parallelSetting ?? 0, parallelSetting: inputs.parallelSetting ?? 0, parallelOverride: inputs.parallelOverride ?? null, inFlight: running.length, ready, paused: initiatives.some((i) => i.loop !== "done") && !initiatives.some((i) => i.loop === "on"), holdWindow: inputs.holdWindow?.label ?? null, usagePausedUntil: gate ? new Date(gate).toISOString() : null, usageResumable },
    needsYou,
    running,
    factory: buildFactory(inputs.factory),
    live: null,
    autoConfirm: inputs.autoConfirm ?? { cap: false, round: false, parallel: false },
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
