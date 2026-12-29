import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { recordDecision } from "./decision-log";
import { PLAIN_CAUSE, type BlockCause } from "../shared/block-cause";

// Alerts (see S4): a story that needs the person is sent to them once, through each adapter that is on. Built like the
// Manager push: the record is a small JSON file written temp-then-rename, so a restart doesn't resend; a send that fails
// is logged and tried again on the next call. Delivery is recorded per adapter, so a host success isn't sent again
// while ntfy retries.

// A send that hasn't answered by then counts as failed.
const SEND_TIMEOUT_MS = 20_000;
// Keys remembered per story; old ones fall off.
const KEEP_KEYS = 20;

export const alertsFile = (home = homedir()) => join(home, ".orchestrator", "alerts.json");

export type Alert = { key: string; title: string; body: string; story: string; storyId?: string };
export type AlertEvent = Alert & { ntfyBody: string };
export type AlertStory = { id: string; path: string; meta: Record<string, string> };

// The one thing that unblocks each cause, in the person's words.
const RETRY_ACTION = "Open the session, then Retry or Restart from the Control Room";
const ACTION: Partial<Record<BlockCause, string>> = {
  "cost-ceiling": "Raise the cap or leave it stopped",
  "second-review": "Read the second Review's findings and fix or override them",
  "same-test-failing": "Read the advisor's verdict (## Advisor in .harness/state.md), then Retry",
  guardrail: "Fix the rule violation named above, then Retry",
};
const EVIDENCE_MAX = 200;
// Only a story file under an initiative has an activity log to write to; a repo-breach alert has none.
const STORY_FILE = /[\\/]phases[\\/][^\\/]+[\\/]stories[\\/][^\\/]+\.md$/;
// A Windows (C:\x\y) or POSIX (/x/y) absolute path; ntfy gets only its last segment.
const ABSOLUTE_PATH = /(?<![\w.])(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|]+/g;
const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? "";

// The key an alert is remembered by: one per block of a story, so a re-block alerts again.
export const alertKey = (path: string, cause: string, blockedAt: string) => `${path}:${cause}:${blockedAt}`;

// The alerts a story calls for: only a blocked story with `alert` set (the block sites write it; other blocks never do).
// The host body carries the full link; the ntfy body names the story instead, so no token or path leaves the machine.
export function alertEvents(slug: string, story: AlertStory, link: string): AlertEvent[] {
  const { meta } = story;
  const cause = meta.alert as BlockCause | undefined;
  if (meta.status !== "blocked" || !cause) return [];
  const evidence = (meta.blocked_reason ?? "").split("\n")[0].trim().slice(0, EVIDENCE_MAX);
  const plain = PLAIN_CAUSE[cause] ?? cause;
  const head = [`${slug} ${story.id} — ${meta.title || story.id}`, evidence ? `${plain}: ${evidence}` : plain, ACTION[cause] ?? RETRY_ACTION];
  return [
    {
      key: alertKey(story.path, cause, meta.blocked_at ?? ""),
      title: `Orchestrator: ${story.id} needs you`,
      story: story.path,
      storyId: story.id,
      body: [...head, link].join("\n"),
      ntfyBody: [head[0], evidence ? `${plain}: ${evidence.replace(ABSOLUTE_PATH, basename)}` : plain, head[2], `Control Room: ${slug} / ${story.id}`].join("\n"),
    },
  ];
}

export type AlertTarget = { slug: string; stories: AlertStory[]; link: (story: AlertStory) => string };
// The repo-target breach events for the repos being swept; built by the caller from `breachEvents`.
export type BreachProducer = () => Promise<AlertEvent[]>;
export type Toast = { title: string; body: string; key: string };
type Adapter = "ntfy" | "host";
// sent[story][key] = the adapters that took it.
type AlertState = { sent: Record<string, Record<string, Adapter[]>> };

export type AlertsDeps = {
  file?: string;
  // The ntfy topic URL ("" = off) and whether the host notification is on; getters so settings changes apply.
  ntfy: () => string;
  host: () => boolean;
  // False when the repo's policy forbids a phone push for this alert: ntfy is skipped, the host alert still goes out.
  ntfyAllowed?: (alert: AlertEvent) => boolean | Promise<boolean>;
  fetch?: typeof fetch;
  notify: (toast: Toast) => unknown;
  sendMs?: number;
};

// The record, or null when there is none to trust (missing, or not JSON): the pass then seeds it from what is true now.
function readState(file: string): AlertState | null {
  if (!existsSync(file)) return null;
  try {
    return { sent: (JSON.parse(readFileSync(file, "utf8")) as Partial<AlertState>).sent ?? {} };
  } catch (error) {
    console.warn("orchestrator: alerts record unreadable, seeding it afresh without sending", file, error);
    return null;
  }
}

// Written to a temp file and renamed over the record, so a crash mid-write never leaves half a file.
function writeState(file: string, state: AlertState) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2), "utf8");
  renameSync(temp, file);
}

const withTimeout = <T>(work: Promise<T>, ms: number, what: string) =>
  new Promise<T>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`${what}: no answer in ${ms / 1000}s`)), ms);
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

export type Alerts = ReturnType<typeof createAlerts>;

export function createAlerts(deps: AlertsDeps) {
  const file = deps.file ?? alertsFile();
  const sendMs = deps.sendMs ?? SEND_TIMEOUT_MS;
  const doFetch = deps.fetch ?? fetch;

  async function send(alert: AlertEvent): Promise<void> {
    const url = deps.ntfy().trim();
    const enabled: Adapter[] = [];
    const phoneBarred = Boolean(url) && (await deps.ntfyAllowed?.(alert)) === false;
    if (url && !phoneBarred) enabled.push("ntfy");
    if (deps.host()) enabled.push("host");
    const state = readState(file) ?? { sent: {} };
    let story = state.sent[alert.story];
    if (story == null) {
      story = {};
      state.sent[alert.story] = story;
    }
    const done = new Set(story[alert.key] ?? []);
    const todo = enabled.filter((adapter) => !done.has(adapter));
    if (!todo.length) return;
    for (const adapter of todo) {
      try {
        if (adapter === "ntfy") {
          const response = await withTimeout(doFetch(url, { method: "POST", headers: { Title: alert.title }, body: alert.ntfyBody }), sendMs, "ntfy");
          if (!response.ok) throw new Error(`ntfy answered ${response.status}`);
        } else {
          await withTimeout(Promise.resolve(deps.notify({ title: alert.title, body: alert.body, key: alert.key })), sendMs, "host notification");
        }
        done.add(adapter);
      } catch (error) {
        console.warn(`orchestrator: alert ${adapter} send failed, will retry`, alert.key, error);
      }
    }
    if (!done.size) return;
    // The first delivery of a story's alert is a decision: one line with the key, so the record says it was sent.
    if (alert.storyId && !(alert.key in story) && STORY_FILE.test(alert.story)) {
      recordDecision({ path: alert.story, id: alert.storyId }, { kind: "alert", text: `Alert sent for ${alert.storyId}: ${alert.key}`, by: "policy", why: phoneBarred ? "the story is blocked and needs a person; phone push skipped by the repo's rule" : "the story is blocked and needs a person" });
    }
    delete story[alert.key];
    story[alert.key] = [...done];
    for (const key of Object.keys(story).slice(0, -KEEP_KEYS)) delete story[key];
    try {
      writeState(file, state);
    } catch (error) {
      console.warn("orchestrator: alerts record not written", file, error);
    }
  }

  let running: Promise<void> | null = null;

  async function pass(targets: AlertTarget[], breaches?: BreachProducer) {
    const events = targets.flatMap((target) => target.stories.flatMap((story) => alertEvents(target.slug, story, target.link(story))));
    // Breach events (see S11) ride the same record; their `story` is the repo path, so their keys never meet a story's.
    // A producer that fails costs only this pass's breach events.
    if (breaches) {
      try {
        events.push(...(await breaches()));
      } catch (error) {
        console.warn("orchestrator: breach alerts unavailable this pass", error);
      }
    }
    // No record to trust: what is blocked now counts as told, so a first run or a lost file is no burst.
    if (readState(file) === null) {
      const state: AlertState = { sent: {} };
      for (const event of events) {
        let sent = state.sent[event.story];
        if (sent == null) {
          sent = {};
          state.sent[event.story] = sent;
        }
        sent[event.key] = ["ntfy", "host"];
      }
      writeState(file, state);
      return;
    }
    for (const event of events) await send(event);
  }

  return {
    send,
    // Starts a pass and returns at once-ish (a pass already running makes it a no-op); it never rejects, so the tick is safe.
    schedule(targets: AlertTarget[], breaches?: BreachProducer): Promise<void> {
      if (running !== null) return running;
      running = pass(targets, breaches)
        .catch((error) => console.warn("orchestrator: alerts pass failed", error))
        .finally(() => {
          running = null;
        });
      return running;
    },
    settled(): Promise<void> {
      return running ?? Promise.resolve();
    },
  };
}
