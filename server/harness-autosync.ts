import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { appendActivity } from "./activity-log";
import { installedPluginDir } from "./kit-source";
import { findPluginDir } from "./plugin-dir";

// Backs a repo's .harness up to the private state repo after a story merges, without holding up the loop:
// `request` only arms a timer. Merges within `delayMs` of each other share one sync; a sync asked for while one
// runs goes after it. The sync is `scripts/harness-sync.mjs sync` run in its own process, so its git work never
// blocks the plugin. A sync that fails is logged and written to each initiative's activity feed; it never fails
// the merge or the step. Only repos that have synced before (they have `.harness/.sync-base`) are synced: that is
// the opt-in, so a repo's state never goes to the state repo by surprise.

export const AUTOSYNC_DELAY_MS = 60_000;
export const BUSY_RETRY_MS = 2 * 60_000;
export const MAX_BUSY_RETRIES = 3;
// harness-sync.mjs exits with this when another sync holds the lock.
export const BUSY_EXIT_CODE = 75;
const RUN_TIMEOUT_MS = 10 * 60_000;

export type SyncRun = (repo: string) => Promise<{ busy: boolean }>;
type Timer = { unref?: () => unknown };

export type AutosyncDeps = {
  delayMs?: number;
  busyRetryMs?: number;
  run?: SyncRun;
  enabled?: (repo: string) => boolean;
  onFailure?: (repo: string, message: string, initiativeDirs: string[]) => void;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

export function createHarnessAutosync(deps: AutosyncDeps = {}) {
  const delayMs = deps.delayMs ?? AUTOSYNC_DELAY_MS;
  const busyRetryMs = deps.busyRetryMs ?? BUSY_RETRY_MS;
  const run = deps.run ?? runSyncScript;
  const enabled = deps.enabled ?? defaultEnabled;
  const onFailure = deps.onFailure ?? reportFailure;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));

  const pending = new Map<string, { timer: Timer; fire: () => void; dirs: Set<string>; busyTries: number }>();
  const running = new Map<string, Promise<void>>();

  function schedule(repo: string, dirs: Iterable<string>, ms: number, busyTries: number) {
    const entry = pending.get(repo);
    if (entry) clearTimer(entry.timer);
    const all = new Set([...(entry?.dirs ?? []), ...dirs]);
    const tries = Math.max(entry?.busyTries ?? 0, busyTries);
    const fire = () => {
      pending.delete(repo);
      void start(repo, all, tries);
    };
    const timer = setTimer(fire, ms);
    timer.unref?.();
    pending.set(repo, { timer, fire, dirs: all, busyTries: tries });
  }

  async function start(repo: string, dirs: Set<string>, busyTries: number) {
    const current = running.get(repo);
    if (current !== undefined) {
      // One sync per repo at a time: this one goes after it, and still picks up later requests.
      await current;
      schedule(repo, dirs, 0, busyTries);
      return;
    }
    const job = (async () => {
      try {
        const { busy } = await run(repo);
        if (busy && busyTries < MAX_BUSY_RETRIES) schedule(repo, dirs, busyRetryMs, busyTries + 1);
      } catch (error) {
        try {
          onFailure(repo, error instanceof Error ? error.message : String(error), [...dirs]);
        } catch {
          // Reporting is best effort.
        }
      }
    })();
    running.set(repo, job);
    try {
      await job;
    } finally {
      running.delete(repo);
    }
  }

  return {
    // Asks for a sync of `repo` soon. Never throws; returns whether one was armed.
    request(repo: string, initiativeDir?: string): boolean {
      try {
        if (!enabled(repo)) return false;
        schedule(repo, initiativeDir ? [initiativeDir] : [], delayMs, 0);
        return true;
      } catch {
        return false;
      }
    },
    // Test helper: runs every armed sync now and waits for all of them.
    async flush() {
      while (pending.size > 0 || running.size > 0) {
        for (const [, entry] of [...pending]) {
          clearTimer(entry.timer);
          entry.fire();
        }
        await Promise.all([...running.values()]);
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    pending: () => pending.size,
  };
}

function defaultEnabled(repo: string) {
  if (process.env.ORCHESTRATOR_HARNESS_AUTOSYNC === "off" || process.env.NODE_TEST_CONTEXT) return false;
  return existsSync(join(repo, ".harness", ".sync-base"));
}

// The sync script that ships with this plugin (the installed checkout carries scripts/).
export function syncScript(): string | null {
  const dir = findPluginDir(typeof __dirname === "string" ? __dirname : process.cwd()) ?? installedPluginDir();
  const script = dir ? join(dir, "scripts", "harness-sync.mjs") : null;
  return script && existsSync(script) ? script : null;
}

const nodeBinary = () => (basename(process.execPath).toLowerCase().startsWith("node") ? process.execPath : "node");

const runSyncScript: SyncRun = (repo) =>
  new Promise((resolve, reject) => {
    const script = syncScript();
    if (!script) return reject(new Error("scripts/harness-sync.mjs was not found in the plugin folder"));
    execFile(
      nodeBinary(),
      [script, "sync", "--harness", join(repo, ".harness")],
      { cwd: repo, timeout: RUN_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) return resolve({ busy: false });
        if (error.code === BUSY_EXIT_CODE) return resolve({ busy: true });
        reject(new Error(String(stderr).trim().split("\n").pop() || error.message));
      },
    );
  });

function reportFailure(repo: string, message: string, initiativeDirs: string[]) {
  console.warn(`orchestrator: harness backup of ${repo} failed: ${message}`);
  for (const dir of initiativeDirs) {
    appendActivity(dir, { at: new Date().toISOString(), who: "loop", text: `Harness backup failed: ${message}`, story: null, initiative: basename(dir) });
  }
}

export const harnessAutosync = createHarnessAutosync();

// Called when a story's PR merges: back the repo's .harness up shortly after.
export function requestHarnessSync(repo: string, initiativeDir?: string) {
  harnessAutosync.request(repo, initiativeDir);
}
