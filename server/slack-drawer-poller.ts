// Slack drawer poller: runs the read-only Slack check every POLL_MINUTES during work hours and keeps the
// latest list in memory. It starts on the first drawer request, so a host that never opens the drawer
// (and the server tests) never spends a run. Only message keys are written to disk, never summaries.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type Digest, type SlackItem, itemKey } from "../shared/slack-drawer";
import { type RunCli, runClaudeWith } from "./claude-cli";
import {
  type WorkHours,
  buildClaudeArgs,
  buildPrompt,
  isWorkTime,
  newItems,
  notificationText,
  parseCliOutput,
  pruneKeys,
  withoutDismissed,
} from "./slack-drawer";

export const POLL_MINUTES = 10;
export const LOOKBACK_HOURS = 24;
export const WORK_HOURS: WorkHours = { startHour: 8, endHour: 18, weekdaysOnly: true };
const RUN_TIMEOUT_MS = 180_000;
const MAX_KEYS = 500;

const StoreSchema = z.object({
  seen: z.array(z.string()).default([]),
  dismissed: z.array(z.string()).default([]),
  // False until the first successful check, which records messages without notifying.
  primed: z.boolean().default(false),
});
export type SlackDrawerStore = z.infer<typeof StoreSchema>;
const emptyStore = (): SlackDrawerStore => ({ seen: [], dismissed: [], primed: false });

export const DEFAULT_STORE_FILE = join(homedir(), ".orchestrator", "slack-drawer.json");

export async function loadStore(file: string): Promise<SlackDrawerStore> {
  try {
    const parsed = StoreSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : emptyStore();
  } catch {
    return emptyStore();
  }
}

export async function saveStore(data: SlackDrawerStore, file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(data), { mode: 0o600 });
}

/** Paseo 0.19+ host notifications. Older hosts have none, so the drawer just skips them. */
export interface Notify {
  send(input: { title: string; body: string; key?: string }): Promise<unknown>;
}

export interface SlackDrawerDeps {
  run?: RunCli;
  storeFile?: string;
  notify?: Notify;
  now?: () => Date;
}

export class SlackDrawerPoller {
  private items: SlackItem[] = [];
  private status: Digest["status"] = "idle";
  private fetchedAt: string | null = null;
  private error: string | null = null;
  private costUsd: number | null = null;
  private store: SlackDrawerStore = emptyStore();
  private running: Promise<Digest> | null = null;
  private started: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly run: RunCli;
  private readonly storeFile: string;
  private readonly now: () => Date;
  private readonly deps: SlackDrawerDeps;

  // Plain fields, not parameter properties: the test runner strips types and cannot compile those.
  constructor(deps: SlackDrawerDeps = {}) {
    this.deps = deps;
    this.run = deps.run ?? runClaudeWith({ MAX_THINKING_TOKENS: "0" }, RUN_TIMEOUT_MS);
    this.storeFile = deps.storeFile ?? DEFAULT_STORE_FILE;
    this.now = deps.now ?? (() => new Date());
  }

  /** Starts polling once. Every RPC calls this, so opening the drawer is what turns the poller on. */
  ensureStarted(): Promise<void> {
    this.started ??= (async () => {
      this.store = await loadStore(this.storeFile);
      if (isWorkTime(this.now(), WORK_HOURS)) void this.refresh();
      else this.status = "paused";
      this.timer = setInterval(() => {
        if (isWorkTime(this.now(), WORK_HOURS)) void this.refresh();
        else if (this.status !== "running") this.status = "paused";
      }, POLL_MINUTES * 60_000);
    })();
    return this.started;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  digest(): Digest {
    return {
      status: this.status,
      items: withoutDismissed(this.items, new Set(this.store.dismissed)),
      fetchedAt: this.fetchedAt,
      error: this.error,
      costUsd: this.costUsd,
    };
  }

  /** Runs one check. A check already in flight is shared, not repeated. */
  refresh(): Promise<Digest> {
    this.running ??= this.runOnce().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async dismiss(key: string): Promise<Digest> {
    if (!this.store.dismissed.includes(key)) {
      this.store.dismissed = pruneKeys([...this.store.dismissed, key], MAX_KEYS);
      await saveStore(this.store, this.storeFile);
    }
    return this.digest();
  }

  private async runOnce(): Promise<Digest> {
    this.status = "running";
    try {
      const run = parseCliOutput(await this.run(buildClaudeArgs(), buildPrompt(this.now(), LOOKBACK_HOURS)));
      const firstRun = !this.store.primed;
      const fresh = withoutDismissed(newItems(run.items, new Set(this.store.seen)), new Set(this.store.dismissed));

      this.items = run.items;
      this.costUsd = run.costUsd;
      this.fetchedAt = this.now().toISOString();
      this.error = null;
      this.status = "ok";
      this.store.primed = true;
      this.store.seen = pruneKeys([...this.store.seen, ...run.items.filter((item) => item.needsReply).map(itemKey)], MAX_KEYS);
      await saveStore(this.store, this.storeFile);

      // The first run would announce a whole day of messages at once, so it stays quiet.
      const note = firstRun ? null : notificationText(fresh);
      if (note && this.deps.notify) {
        await this.deps.notify
          .send({ ...note, key: `slack-drawer-${fresh.map(itemKey).join(",")}`.slice(0, 200) })
          .catch((error: unknown) => console.warn("orchestrator: slack drawer notification failed", error));
      }
    } catch (error) {
      this.status = "error";
      this.error = error instanceof Error ? error.message.split("\n")[0].slice(0, 300) : String(error);
      console.warn(`orchestrator: slack drawer check failed: ${this.error}`);
    }
    return this.digest();
  }
}
