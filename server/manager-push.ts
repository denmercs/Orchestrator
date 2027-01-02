import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LoopHost, LoopSession } from "../shared/loop-host";
import type { CardKind } from "../shared/control-room";
import { causeWords, kindOf, pauseOver } from "./control-room-board";
import { factoryDir, readFactory } from "./factory/layout";
import { replaceSession, SYSTEM_TAG } from "./factory/manager";

// Manager push (see CONTEXT.md, "Manager push"): after each loop tick, every "needs you" event on a loop story goes to the
// factory manager of the story's repo as one `[system]` line, once. The story files are the state, so events are read
// from them, not from the code paths that wrote them; what was told is kept in a small JSON file so a restart doesn't
// resend it. No manager means nothing is sent, and a send that fails is logged and tried again on the next tick.

// The label that names a session as the manager for a repo: `loop-manager: <repo root>`. It wins over manager.md, so any
// session the human talks to can take the loop's lines (`paseo` agent labels).
export const LOOP_MANAGER_LABEL = "loop-manager";
// Sessions that run a story or slice step: never a manager, whatever manager.md or a label says.
const STEP_KINDS = new Set(["initiative-loop", "conflict-fixer", "factory-seat"]);
// The manager hears one summary line when it has heard nothing for this long while stories run.
export const HEARTBEAT_MS = 45 * 60_000;
// A merge older than this when first seen (a repo newly registered, or the first run) is history, not news.
const MERGED_NEWS_MS = 24 * 60 * 60_000;
// A send that hasn't answered by then counts as failed, so one stuck send can't hold the next ticks' pushes.
const SEND_TIMEOUT_MS = 20_000;
// A daemon read (the agent list, a session refresh) that hasn't answered by then fails the pass, which the next tick reruns.
const DAEMON_TIMEOUT_MS = 20_000;
// Story keys remembered per story; old ones fall off.
const KEEP_KEYS = 20;

export const managerPushFile = (home = homedir()) => join(home, ".orchestrator", "manager-push.json");

export type PushStory = { id: string; path: string; meta: Record<string, string> };
export type PushTarget = { root: string; slug: string; stories: PushStory[] };
export type PushEvent = { key: string; line: string };

type PushState = { sent: Record<string, string[]>; heard: Record<string, string> };

const RUNNING = new Set(["planning", "implementing", "reviewing", "fixing", "diagnosing"]);

// What the human can do about each "Needs you" card the board would show for a blocked story.
const NEXT: Partial<Record<CardKind, string>> = {
  cap: "raise the cap or leave it stopped.",
  "round-limit": "grant one more round or leave it blocked.",
  "pr-conflict": "the fixer tried twice and the PR still conflicts: resolve it by hand, run Fix conflicts again (Control Room) or pause the story.",
  stuck: "resume the agent, restart the step or pause the story.",
  "step-blocked": "retry or nudge it from the Control Room.",
  "ci-gave-up": "retry it or look at the PR.",
  "verify-failed": "open the Verify log or run Verify again.",
  "second-review-stale": "run the second Review again from the Control Room.",
};

const trimEnd = (text: string) => text.trim().replace(/[.\s]+$/, "");
const name = (slug: string, story: PushStory) => `${slug} ${story.id} (${story.meta.title || story.id})`;

// The events a story's frontmatter (and its current agent's session) shows now, each with the key that makes it distinct:
// a new block has a new `blocked_at`, a new PR a new number. Pure: the caller decides what was already told.
export function storyEvents(slug: string, story: PushStory, agent: LoopSession | undefined, now: number): PushEvent[] {
  const meta = story.meta;
  const who = name(slug, story);
  const events: PushEvent[] = [];
  if (meta.status === "blocked" && meta.waiting_on === "permission") {
    events.push({
      key: `permission:${meta.blocked_at ?? ""}`,
      line: `${who} is waiting on permission: ${trimEnd((meta.blocked_reason ?? "").replace(/^Waiting on permission:\s*/i, "").replace(/\s*Answer it in the session\.?$/i, ""))} — answer it in the session${meta.agent ? ` (agent ${meta.agent})` : ""}.`,
    });
  } else if (meta.status === "blocked") {
    // The board's own rule: a block it shows no card for (Leave stopped) or one the manager made (paused) is not news.
    const kind = kindOf(meta, now);
    const next = kind ? NEXT[kind] : undefined;
    if (next) {
      events.push({
        key: `blocked:${meta.block_kind ?? ""}:${meta.blocked_at ?? ""}`,
        line: `${who} blocked (${causeWords(meta.block_cause) ?? (meta.block_kind || "step")}): ${trimEnd(meta.blocked_reason || "no reason given")} — ${next}`,
      });
    }
  } else if (meta.status === "pr-open" && Number(meta.pr) > 0) {
    events.push({ key: `pr:${meta.pr}`, line: `${who} opened PR #${meta.pr} — CI is running; it needs you only if it blocks or waits for a merge.` });
  } else if (meta.status === "merged") {
    const at = Date.parse(meta.merged_at ?? "");
    if (at > now - MERGED_NEWS_MS) {
      events.push({ key: "merged", line: `${who} merged${Number(meta.pr) > 0 ? ` (PR #${meta.pr})` : ""} — nothing to do; the next ready story starts.` });
    }
  }
  if (meta.status === "todo" && meta.discovered_from === "subtraction-gate") {
    events.push({ key: "subtract-filed", line: `${who} was filed by the subtraction gate: the phase is over its line, and this story must merge net-negative.` });
  }
  if (agent && agent.status === "error" && meta.agent === agent.id && meta.status !== "merged") {
    events.push({
      key: `error:${agent.id}`,
      line: `${who} step agent ${agent.id} (${meta.step || meta.status || "step"}) errored${agent.lastError ? `: ${trimEnd(agent.lastError)}` : ""} — the loop retries it; open the session if it keeps failing.`,
    });
  }
  return events;
}

// A story that is running a step now, as the heartbeat names it.
export function runningStep(story: PushStory, now: number): string | null {
  const meta = story.meta;
  if (pauseOver(meta, now)) return null;
  if (RUNNING.has(meta.status ?? "")) return meta.step || meta.status;
  if (meta.status === "pr-open" && meta.ci !== "green") return `PR #${meta.pr || "?"} CI`;
  return null;
}

// Paths compare case-blind and slash-blind, so a label typed `c:/users/...` matches the repo's `C:\Users\...`.
const pathKey = (path: string) => resolve(path.replace(/\\/g, "/")).replace(/[\\/]+$/, "").toLowerCase();
const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);
const usable = (session: LoopSession | null | undefined): session is LoopSession =>
  session != null && !replaceSession(session) && !STEP_KINDS.has(session.labels?.kind ?? "");

// The manager session for a repo, or null when it has none. In order:
//   1. a live session labelled `loop-manager: <repo root>`;
//   2. the factory's manager, the id in `.harness/factory/manager.md`, while Paseo still has it (closed is fine: it resumes);
//   3. a live `kind: factory-manager` session (not a mission's) whose folder is the repo root, as `liveManagerFor` adopts.
// Never a story or slice step session, and never one it would have to create.
export async function findManager(
  root: string,
  agents: LoopSession[],
  host: Pick<LoopHost, "refreshSession">,
  daemonTimeoutMs = DAEMON_TIMEOUT_MS,
): Promise<string | null> {
  const labelled = agents.find((agent) => agent.labels?.[LOOP_MANAGER_LABEL] && samePath(agent.labels[LOOP_MANAGER_LABEL], root) && usable(agent));
  if (labelled) return labelled.id;
  if (!existsSync(factoryDir(root))) return null;
  const recorded = readFactory(root).manager.agent;
  if (recorded) {
    const session = agents.find((agent) => agent.id === recorded) ?? (await withTimeout(host.refreshSession(recorded), daemonTimeoutMs, "refreshSession"));
    if (usable(session)) return recorded;
  }
  const adopted = agents.find(
    (agent) => agent.labels?.kind === "factory-manager" && !agent.labels["factory-mission"] && agent.cwd && samePath(agent.cwd, root) && usable(agent),
  );
  return adopted?.id ?? null;
}

// The record, or null when there is none to trust (missing, or not JSON): the caller then seeds it from what is true now.
// TODO: prune `sent` entries for story files that no longer exist, and `heard` for managers long gone.
function readState(file: string): PushState | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PushState>;
    return { sent: parsed.sent ?? {}, heard: parsed.heard ?? {} };
  } catch (error) {
    console.warn("orchestrator: manager push record unreadable, seeding it afresh without sending", file, error);
    return null;
  }
}

// Written to a temp file and renamed over the record, so a crash mid-write never leaves half a file.
function writeState(file: string, state: PushState) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2), "utf8");
  renameSync(temp, file);
}

class Timeout extends Error {}

const withTimeout = <T>(work: Promise<T>, ms: number, what: string) =>
  new Promise<T>((done, fail) => {
    const timer = setTimeout(() => fail(new Timeout(`${what}: no answer in ${ms / 1000}s`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        done(value);
      },
      (error) => {
        clearTimeout(timer);
        fail(error);
      },
    );
  });

export type ManagerPush = ReturnType<typeof createManagerPush>;

export type ManagerPushTimeouts = { sendMs?: number; daemonMs?: number };

// The push the loop calls after each tick. `schedule` starts a pass and returns at once (a pass already running makes
// it a no-op), so the tick never waits on a send; `settled` is the running pass, for tests.
// Every daemon call and send in a pass has a timeout, so a pass always ends.
export function createManagerPush(stateFile: string = managerPushFile(), clock: () => number = Date.now, timeouts: ManagerPushTimeouts = {}) {
  const sendMs = timeouts.sendMs ?? SEND_TIMEOUT_MS;
  const daemonMs = timeouts.daemonMs ?? DAEMON_TIMEOUT_MS;
  let running: Promise<void> | null = null;
  // A send that timed out may still land (a closed manager resuming slowly): it is "maybe delivered". Its manager gets
  // nothing more until it settles, and a late delivery is recorded on the next pass, so the line never goes twice.
  const inFlight = new Map<string, Promise<void>>();
  const late: { manager: string; path: string | null; key: string | null; at: number }[] = [];

  const record = (state: PushState, path: string | null, key: string | null) => {
    if (path && key) state.sent[path] = [...(state.sent[path] ?? []), key].slice(-KEEP_KEYS);
  };

  async function pass(host: LoopHost, targets: PushTarget[]) {
    if (!targets.length && !late.length) return;
    const now = clock();
    const stored = readState(stateFile);
    const seeding = stored === null;
    const state: PushState = stored ?? { sent: {}, heard: {} };
    const before = seeding ? "" : JSON.stringify(state);
    for (const item of late.splice(0)) {
      record(state, item.path, item.key);
      state.heard[item.manager] = new Date(item.at).toISOString();
    }
    const agents = await withTimeout(host.listStepAgents(), daemonMs, "listStepAgents");
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    // One manager per repo, looked up once; repos that share one are summed for its heartbeat.
    const managers = new Map<string, string | null>();
    const work = new Map<string, { events: { path: string; event: PushEvent }[]; running: string[] }>();
    for (const target of targets) {
      if (!managers.has(target.root)) {
        let manager: string | null = null;
        try {
          manager = await findManager(target.root, agents, host, daemonMs);
        } catch (error) {
          // One repo whose manager can't be read doesn't stop the others.
          console.warn("orchestrator: manager push couldn't find the manager", target.root, error);
        }
        managers.set(target.root, manager);
      }
      const manager = managers.get(target.root);
      if (!manager) continue;
      const bag = work.get(manager) ?? { events: [], running: [] };
      work.set(manager, bag);
      for (const story of target.stories) {
        const told = new Set(state.sent[story.path] ?? []);
        for (const event of storyEvents(target.slug, story, story.meta.agent ? byId.get(story.meta.agent) : undefined, now)) {
          if (!told.has(event.key)) bag.events.push({ path: story.path, event });
        }
        const step = runningStep(story, now);
        if (step) bag.running.push(`${target.slug} ${story.id} ${step}`);
      }
    }
    for (const [manager, bag] of work) {
      // A manager seen for the first time starts its quiet clock now, so a restart doesn't open with a heartbeat.
      state.heard[manager] ??= new Date(now).toISOString();
      // No record to trust: what is true now counts as told, so a first run or a lost file is no burst.
      if (seeding) {
        for (const { path, event } of bag.events) record(state, path, event.key);
        continue;
      }
      if (inFlight.has(manager)) continue;
      const send = async (line: string, path: string | null, key: string | null) => {
        const delivery = host.sendToStep(manager, `${SYSTEM_TAG} ${line}`, { activeTurnBehavior: "steer" });
        try {
          await withTimeout(delivery, sendMs, "send");
        } catch (error) {
          if (error instanceof Timeout) {
            inFlight.set(
              manager,
              delivery
                .then(
                  () => void late.push({ manager, path, key, at: clock() }),
                  () => undefined,
                )
                .finally(() => inFlight.delete(manager)),
            );
          }
          throw error;
        }
        state.heard[manager] = new Date(clock()).toISOString();
        record(state, path, key);
      };
      try {
        for (const { path, event } of bag.events) await send(event.line, path, event.key);
        const quiet = now - Date.parse(state.heard[manager]);
        if (bag.running.length && quiet >= HEARTBEAT_MS) {
          await send(`Loop heartbeat: ${bag.running.length} running — ${bag.running.join("; ")}.`, null, null);
        }
      } catch (error) {
        // Unrecorded, so the next tick tries again (after a timed-out send settles); the other managers still get theirs.
        console.warn("orchestrator: manager push couldn't reach the manager", manager, error);
      }
    }
    if (JSON.stringify(state) !== before) writeState(stateFile, state);
  }

  return {
    schedule(host: LoopHost, targets: PushTarget[]): Promise<void> {
      if (running !== null) return running;
      running = pass(host, targets)
        .catch((error) => console.warn("orchestrator: manager push pass failed", error))
        .finally(() => {
          running = null;
        });
      return running;
    },
    settled(): Promise<void> {
      return running ?? Promise.resolve();
    },
    // Resolves once every timed-out send has settled, for tests.
    async drained(): Promise<void> {
      await Promise.all([...inFlight.values()]);
    },
  };
}
