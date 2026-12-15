import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { CompatView } from "../shared/control-room";
import { installedPluginDir } from "./kit-source";
import { findPluginDir } from "./plugin-dir";
import { pathKey } from "./repo-picker";

export interface CompatCheck {
  id: string;
  label: string;
  weight: number;
  fix: string;
  pass: boolean;
  detail?: string;
}
export interface CompatRun {
  commit: string | null;
  score: number;
  checks: CompatCheck[];
}
type Stored = (CompatRun & { root: string; scoredAt: string }) | { error: string; at: string };

// No module-URL global: it is undefined in Paseo's CJS plugin bundle, so the plugin folder is found from __dirname.
const scoreScript = () => join(findPluginDir(typeof __dirname === "string" ? __dirname : process.cwd()) ?? installedPluginDir() ?? process.cwd(), "skills", "plan", "agent-compatibility", "scripts", "score.mjs");

// One file per repo: readable folder name plus a hash of the path key, so spellings of one path share a file.
export function compatKey(root: string): string {
  const hash = createHash("sha1").update(pathKey(root)).digest("hex").slice(0, 12);
  return `${basename(resolve(root)) || "repo"}-${hash}`;
}

export const compatFile = (dir: string, root: string): string => join(dir, `${compatKey(root)}.json`);

export function readCompat(dir: string, root: string): CompatView | null {
  let stored: Stored;
  try {
    stored = JSON.parse(readFileSync(compatFile(dir, root), "utf8"));
  } catch {
    return null;
  }
  if (!("checks" in stored) || !Array.isArray(stored.checks)) return null;
  const failing = stored.checks
    .filter((c) => !c.pass)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map((c) => ({ label: c.label, fix: c.fix }));
  return { score: stored.score, commit: stored.commit, failing };
}

// Scores the repo in a child Node process so a slow git grep never holds the server's event loop.
export function runScore(root: string): Promise<CompatRun> {
  return new Promise((done, fail) => {
    execFile(process.execPath, [scoreScript(), root, "--json"], { timeout: 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) return fail(new Error(stderr.trim() || error.message));
      try {
        done(JSON.parse(stdout));
      } catch {
        fail(new Error("score output was not JSON"));
      }
    });
  });
}

export type RecheckResult = { ok: true; view: CompatView } | { ok: false; reason: string };

// First-sight runs go through a small queue, so a first poll of many repos does not start a burst of git greps.
const FIRST_SIGHT_LIMIT = 2;

export function createCompatScorer(options: { dir: string; run?: (root: string) => Promise<CompatRun> }) {
  const run = options.run ?? runScore;
  const started = new Set<string>();
  const waiting: (() => void)[] = [];
  let active = 0;

  // Runs and stores one score. Never rejects: a run that throws, or a folder that can't be written, reads as "not scored".
  // Returns why it failed, or null.
  async function score(root: string): Promise<string | null> {
    let stored: Stored;
    try {
      stored = { ...(await run(root)), root, scoredAt: new Date().toISOString() };
    } catch (e) {
      stored = { error: e instanceof Error ? e.message : String(e), at: new Date().toISOString() };
    }
    try {
      mkdirSync(options.dir, { recursive: true });
      writeFileSync(compatFile(options.dir, root), JSON.stringify(stored, null, 2));
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    return "error" in stored ? stored.error : null;
  }

  async function queued(root: string): Promise<void> {
    if (active >= FIRST_SIGHT_LIMIT) await new Promise<void>((go) => waiting.push(go));
    active++;
    try {
      await score(root);
    } finally {
      active--;
      waiting.shift()?.();
    }
  }

  return {
    // Reads the stored file; an unseen root starts one background run (first sight) and reads as null.
    view(root: string): CompatView | null {
      const key = pathKey(root);
      if (!started.has(key) && !existsSync(compatFile(options.dir, root))) {
        started.add(key);
        void queued(root);
      }
      return readCompat(options.dir, root);
    },
    // Scores again now, and says why when it could not.
    async recheck(root: string): Promise<RecheckResult> {
      started.add(pathKey(root));
      const failure = await score(root);
      const view = readCompat(options.dir, root);
      return view ? { ok: true, view } : { ok: false, reason: failure ?? "The compatibility check failed to run." };
    },
  };
}
