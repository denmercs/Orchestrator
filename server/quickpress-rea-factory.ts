import { execFileSync, execSync } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, readFactory, sliceDir, writeSliceState } from "./factory-layout";
import { sliceRepoRoot } from "./factory-manager";
import { type PackGuardOutcome, type PackGuardPorts, packGuardGate } from "./factory-pack-guard";
import { resolveSliceRepo } from "./factory-repo";
import { toHuman } from "./factory-report";
import { sliceHarnessStateFile } from "./factory-slice-harness";
import { readMarker } from "../shared/story-method";
import { missionModelsApply } from "./mission-models";
import { frontmatter, writeFrontmatter } from "./harness-layout";

type QuickpressTickPorts = {
  steer?: (line: string, mission?: string) => Promise<unknown>;
  report?: (line: string, mission?: string) => Promise<unknown>;
  agents: {
    ref(id: string): {
      refresh(): Promise<{ agent: { status?: string } } | null>;
    };
  };
};

type QuickpressTickResult = { kind: "waiting"; slice: string; why: string };
import { REPO_PIPELINE_FILE, parseRepoPipeline } from "../shared/repo-pipeline";
import { checkReaEvidencePack, locateReaEvidencePack, reaWaiver } from "./quickpress-rea-pack-check";

export const QUICKPRESS_REA_MISSION = "quickpress-rea";
const DEFAULT_QA_FAIL_CAP = 3;
const DEFAULT_QA_SPAWN_CAP = 3;
const YARN_INSTALL_FLAGS = process.platform === "win32" ? "--frozen-lockfile --prefer-offline --ignore-scripts" : "--frozen-lockfile --prefer-offline";

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

function missionCap(root: string, field: string, fallback: number): number {
  const file = join(factoryDir(root), "missions", QUICKPRESS_REA_MISSION, "mission.md");
  const value = Number(frontmatter(readText(file))[field]);
  return Number.isInteger(value) && value >= 1 ? value : fallback;
}

export const quickpressReaMissionQaFailCap = (root: string): number => missionCap(root, "qa_fail_cap", DEFAULT_QA_FAIL_CAP);
export const quickpressReaMissionQaSpawnCap = (root: string): number => missionCap(root, "qa_spawn_cap", DEFAULT_QA_SPAWN_CAP);

/** quickpress-rea never spawns Fix CI for GitHub checks; local CI @ PR head is the ship gate. */
export function quickpressReaMissionMaxFixes(_root: string): number {
  return 0;
}

/** Writes `maxFixes: 0` into the product worktree so the initiative loop never spawns Fix CI there either. */
export function ensureQuickpressWorktreeMaxFixes(worktree: string, root: string): void {
  if (quickpressReaMissionMaxFixes(root) !== 0 || !worktree || !existsSync(worktree)) return;
  const file = join(worktree, REPO_PIPELINE_FILE);
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  let existing: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      existing = JSON.parse(readText(file)) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }
  if (existing.maxFixes === 0) return;
  writeFileSync(file, `${JSON.stringify({ ...existing, maxFixes: 0 }, null, 2)}\n`, "utf8");
}

function repoFactoryQaFailCap(worktree: string): number | null {
  const file = join(worktree, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return null;
  const { override } = parseRepoPipeline(readText(file));
  const cap = override?.factoryQaFailCap;
  return typeof cap === "number" && cap >= 1 ? cap : null;
}

export function resolveQuickpressQaFailCap(root: string, slice: FactorySlice): number {
  const repo = resolveSliceRepo(root, slice);
  const worktree = slice.state.worktree;
  if (repo.ok && worktree) {
    const fromRepo = repoFactoryQaFailCap(sliceRepoRoot(worktree, factoryDir(root)));
    if (fromRepo) return fromRepo;
  }
  return quickpressReaMissionQaFailCap(root);
}

function sliceFields(root: string, slice: FactorySlice): Record<string, string> {
  return frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));
}

function authoritativeAgentIds(fields: Record<string, string>): string[] {
  return Object.entries(fields)
    .filter(([key, value]) => key.startsWith("qa_agent_authoritative") && value.trim())
    .map(([, value]) => value.trim());
}

async function authoritativeQaLive(slice: FactorySlice, ports: QuickpressTickPorts, fields: Record<string, string>): Promise<boolean> {
  for (const id of authoritativeAgentIds(fields)) {
    const session = (await ports.agents.ref(id).refresh())?.agent;
    if (session?.status === "running" || session?.status === "initializing") return true;
  }
  return false;
}

function worktreeHead(worktree: string): string {
  if (!worktree || !existsSync(worktree)) return "";
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

// Nothing writes `head` into slice state, so without the worktree fallback every failure looked like a new HEAD.
function headOf(fields: Record<string, string>, slice: FactorySlice): string {
  return (fields.head || fields.commit || slice.state.head || "").trim() || worktreeHead(slice.state.worktree);
}

function qaFailuresBlocked(fields: Record<string, string>, cap: number): boolean {
  if (fields.qa_cap_hold === "on") return true;
  const streak = Number(fields.qa_fail_streak) || 0;
  return streak >= cap;
}

// After a factory Test seat turn ends, count failures on the same HEAD (slice `verdict`, not only worktree markers).
export async function quickpressOnQaTurnEnded(root: string, slice: FactorySlice, ports: QuickpressTickPorts): Promise<void> {
  if (slice.mission !== QUICKPRESS_REA_MISSION || slice.state.phase !== "test") return;
  const fields = sliceFields(root, slice);
  let verdict = (fields.verdict || "").trim();
  if (!verdict && slice.state.worktree) {
    const harness = readText(sliceHarnessStateFile(slice.state.worktree, slice.id, fields));
    const marker = readMarker(harness).marker;
    if (marker === "test-done" || marker === "test-failed") verdict = marker;
  }
  if (verdict !== "test-failed" && verdict !== "test-done") return;
  const head = headOf(fields, slice);
  const cap = resolveQuickpressQaFailCap(root, slice);
  const stateFile = join(sliceDir(root, slice.mission, slice.id), "state.md");
  if (verdict === "test-done") {
    writeFrontmatter(stateFile, {
      qa_fail_streak: "0",
      qa_fail_head: head,
      qa_cap_hold: null,
      qa_resume: null,
      verdict: "test-done",
    });
    return;
  }
  const priorHead = (fields.qa_fail_head || "").trim();
  const prior = Number(fields.qa_fail_streak) || 0;
  const streak = head && head === priorHead ? prior + 1 : 1;
  const patch: Record<string, string | number | null> = { qa_fail_streak: String(streak), qa_fail_head: head };
  if (streak >= cap) {
    patch.qa_cap_hold = "on";
    patch.qa_resume = null;
    writeSliceState(root, slice.mission, slice.id, { run: false });
    await toHuman(ports)?.(
      `QuickPress slice ${slice.id} hit QA fail cap (${streak}/${cap}) on HEAD ${head || "(unknown)"}. \`run: off\` until a new HEAD or \`qa_resume: on\` + \`run: on\` in slice state.`,
      slice.mission,
    );
  }
  writeFrontmatter(stateFile, patch);
}

// Tick Test seats started in this visit to `test` (keyed by `phase_since`), whatever ended them: verdict, stall or crash.
function qaSpawnsThisVisit(fields: Record<string, string>, slice: FactorySlice): number {
  return (fields.qa_spawn_key || "") === slice.state.phase_since ? Number(fields.qa_spawns) || 0 : 0;
}

// Called once a tick Test seat has started, so a failed start doesn't spend the budget.
export function quickpressNoteQaSpawn(root: string, slice: FactorySlice): void {
  if (slice.mission !== QUICKPRESS_REA_MISSION || slice.state.phase !== "test") return;
  const spawns = qaSpawnsThisVisit(sliceFields(root, slice), slice) + 1;
  writeFrontmatter(join(sliceDir(root, slice.mission, slice.id), "state.md"), { qa_spawns: String(spawns), qa_spawn_key: slice.state.phase_since });
}

// Block tick-spawned Test seats when authoritative QA is live, a cap fired, or run is off.
export async function quickpressQaSpawnGate(
  root: string,
  slice: FactorySlice,
  seat: string,
  ports: QuickpressTickPorts,
): Promise<QuickpressTickResult | null> {
  if (slice.mission !== QUICKPRESS_REA_MISSION || seat !== "qa" || slice.state.phase !== "test") return null;
  if (!slice.state.run) return { kind: "waiting", slice: slice.id, why: "run is off (QA cap or manager)" };
  const fields = sliceFields(root, slice);
  if (fields.hold === "stuck" || fields.escalated === "human") {
    return { kind: "waiting", slice: slice.id, why: fields.escalated === "human" ? "escalated to human" : "held as stuck (no Test seat)" };
  }
  const stateFile = join(sliceDir(root, slice.mission, slice.id), "state.md");
  const resumed = fields.qa_resume === "on";
  if (resumed) {
    writeFrontmatter(stateFile, { qa_resume: null, qa_cap_hold: null, qa_fail_streak: "0", qa_spawns: null, qa_spawn_key: null });
  } else if (fields.qa_cap_hold === "on") {
    return { kind: "waiting", slice: slice.id, why: "QA cap — set qa_resume: on and run: on, or push a new HEAD via fix round" };
  }
  const cap = resolveQuickpressQaFailCap(root, slice);
  if (!resumed && qaFailuresBlocked(fields, cap)) {
    writeSliceState(root, slice.mission, slice.id, { run: false });
    writeFrontmatter(stateFile, { qa_cap_hold: "on" });
    return { kind: "waiting", slice: slice.id, why: `QA fail cap (${cap} consecutive failures on the same HEAD)` };
  }
  const spawnCap = quickpressReaMissionQaSpawnCap(root);
  const spawns = resumed ? 0 : qaSpawnsThisVisit(fields, slice);
  if (spawns >= spawnCap) {
    writeSliceState(root, slice.mission, slice.id, { run: false });
    writeFrontmatter(stateFile, { qa_cap_hold: "on" });
    await toHuman(ports)?.(
      `QuickPress slice ${slice.id} hit the QA spawn cap (${spawns}/${spawnCap} Test seats in this test phase without leaving it). \`run: off\`; check the worktree \`## Status\` marker and proof.md, then set \`qa_resume: on\` + \`run: on\` in slice state.`,
      slice.mission,
    );
    return { kind: "waiting", slice: slice.id, why: `QA spawn cap (${spawnCap} Test seats in one test phase)` };
  }
  if (await authoritativeQaLive(slice, ports, fields)) {
    return { kind: "waiting", slice: slice.id, why: "authoritative QA seat is still running (no parallel tick Test)" };
  }
  for (const id of authoritativeAgentIds(fields)) {
    const session = (await ports.agents.ref(id).refresh())?.agent;
    if (session?.status === "running" || session?.status === "initializing") {
      return { kind: "waiting", slice: slice.id, why: "authoritative QA seat is still running (no parallel tick Test)" };
    }
  }
  return null;
}



export type QuickpressReaGatePorts = QuickpressTickPorts;

function rawSliceKind(root: string, mission: string, id: string): string {
  return (frontmatter(readText(join(sliceDir(root, mission, id), "state.md"))).kind || "").trim();
}

function sliceTicketOf(root: string, mission: string, id: string, fallback = ""): string {
  const fields = frontmatter(readText(join(sliceDir(root, mission, id), "state.md")));
  return (fields.ticket || fallback).trim();
}

function sliceEvidenceDir(root: string, mission: string, id: string, worktree: string): string {
  const fields = frontmatter(readText(join(sliceDir(root, mission, id), "state.md")));
  const ticket = (fields.ticket || "").trim();
  return locateReaEvidencePack(worktree || fields.worktree || "", ticket, (fields.evidence || fields.evidence_dir || "").trim());
}

function sliceIsDone(proof: string, ready: string): boolean {
  return proof.trim() !== "" && (ready === "review" || ready === "ci");
}

// Checker and test output goes to the slice's `logs/`; proof.md gets one short line per attempt, never the output itself.
function sliceLog(root: string, mission: string, id: string, name: string, text: string): string {
  const dir = join(sliceDir(root, mission, id), "logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text.endsWith("\n") ? text : `${text}\n`, "utf8");
  return `logs/${name}`;
}

function appendProofLine(root: string, mission: string, id: string, line: string): void {
  const file = join(sliceDir(root, mission, id), "proof.md");
  const prefix = existsSync(file) && readText(file).trim() && !readText(file).endsWith("\n") ? "\n" : "";
  appendFileSync(file, `${prefix}${line.replace(/\s+/g, " ").trim().slice(0, 300)}\n`, "utf8");
}

export const PROOF_MAX_LINES = 400;
export const PROOF_MAX_BYTES = 100 * 1024;
export const PROOF_TOO_LARGE = "proof-too-large";

export function proofTooLarge(file: string): { lines: number; bytes: number } | null {
  if (!existsSync(file)) return null;
  const bytes = statSync(file).size;
  const lines = bytes > PROOF_MAX_BYTES ? 0 : readText(file).split("\n").length;
  return bytes > PROOF_MAX_BYTES || lines > PROOF_MAX_LINES ? { lines, bytes } : null;
}

// A runaway proof.md (pasted logs feeding a loop) stops the slice instead of retrying: `run: off`, `hold: proof-too-large`,
// and the manager hears once. Trimming proof.md and setting `run: on` clears the hold on the next pass.
export async function quickpressProofGuard(root: string, slice: FactorySlice, ports: QuickpressTickPorts): Promise<QuickpressTickResult | null> {
  if (!quickpressReaGateApplies(root, slice)) return null;
  const stateFile = join(sliceDir(root, slice.mission, slice.id), "state.md");
  const held = sliceFields(root, slice).hold === PROOF_TOO_LARGE;
  const size = proofTooLarge(join(sliceDir(root, slice.mission, slice.id), "proof.md"));
  if (!size) {
    if (held) writeFrontmatter(stateFile, { hold: null });
    return null;
  }
  writeSliceState(root, slice.mission, slice.id, { run: false });
  if (!held) {
    writeFrontmatter(stateFile, { hold: PROOF_TOO_LARGE });
    const kb = Math.round(size.bytes / 1024);
    await toHuman(ports)?.(
      `QuickPress slice ${slice.id} stopped: proof.md is ${kb} KB (limit ${PROOF_MAX_LINES} lines / ${PROOF_MAX_BYTES / 1024} KB), likely pasted output. \`run: off\`, \`hold: ${PROOF_TOO_LARGE}\`. Trim proof.md, then set \`run: on\`.`,
      slice.mission,
    );
  }
  return { kind: "waiting", slice: slice.id, why: `proof.md too large (${PROOF_MAX_LINES} lines / ${PROOF_MAX_BYTES / 1024} KB limit)` };
}

// Extra seat-prompt lines for quickpress-rea slices: logs, not proof.md, hold command and checker output.
/** Gitignored env files Playwright reads: repo `.env` / `.env.e2e` and `quickpress-builder/.env.e2e` (Den 2026-12-08). */
const QUICKPRESS_ENV_REL = [".env", ".env.e2e", join("quickpress-builder", ".env.e2e")] as const;

/** Running `wp-env-*-<hash>-cli-1` for this worktree folder name, if Docker has one up. */
export function resolveQuickpressWorktreeWpCliContainer(
  worktree: string,
  exec: typeof execFileSync = execFileSync,
): string {
  if (!worktree) return "";
  const slug = basename(resolve(worktree));
  if (!slug) return "";
  try {
    const out = exec(
      "docker",
      ["ps", "--filter", `name=wp-env-${slug}`, "--filter", "status=running", "--format", "{{.Names}}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    const names = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.endsWith("-cli-1"));
    return names[0] ?? "";
  } catch {
    return "";
  }
}

const WP_CLI_ENV_KEY = "E2E_WP_CLI_CONTAINER=";

function writeE2eWpCliContainer(file: string, container: string): void {
  const lines = (existsSync(file) ? readText(file) : "").split(/\r?\n/);
  let found = false;
  const next = lines.map((line) => {
    if (!line.startsWith(WP_CLI_ENV_KEY)) return line;
    found = true;
    return `${WP_CLI_ENV_KEY}${container}`;
  });
  if (!found) next.push(`${WP_CLI_ENV_KEY}${container}`);
  writeFileSync(file, `${next.filter((line, i, arr) => line !== "" || i < arr.length - 1).join("\n")}\n`, "utf8");
}

/** Point gitignored `.env.e2e` files at this worktree's live wp-env cli container when Docker shows one. */
export function syncQuickpressWorktreeWpCliContainer(
  worktree: string,
  exec: typeof execFileSync = execFileSync,
): boolean {
  const container = resolveQuickpressWorktreeWpCliContainer(worktree, exec);
  if (!container || !worktree || !existsSync(worktree)) return false;
  let wrote = false;
  for (const rel of QUICKPRESS_ENV_REL) {
    if (!rel.endsWith(".env.e2e")) continue;
    const file = join(worktree, rel);
    if (!existsSync(file)) continue;
    writeE2eWpCliContainer(file, container);
    wrote = true;
  }
  return wrote;
}

function backfillEnvKey(srcFile: string, destFile: string, key: string): void {
  const prefix = `${key}=`;
  const srcLine = readText(srcFile).split(/\r?\n/).find((line) => line.startsWith(prefix));
  if (!srcLine) return;
  const destText = readText(destFile);
  if (destText.split(/\r?\n/).some((line) => line.startsWith(prefix))) return;
  const sep = destText && !destText.endsWith("\n") ? "\n" : "";
  writeFileSync(destFile, `${destText}${sep}${srcLine}\n`, "utf8");
}

function syncMissingPlugins(sourceRoot: string, worktree: string): void {
  const srcPlugins = join(sourceRoot, ".wp-env-data", "plugins");
  if (!existsSync(srcPlugins)) return;
  const destPlugins = join(worktree, ".wp-env-data", "plugins");
  let entries;
  try {
    entries = readdirSync(srcPlugins, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dest = join(destPlugins, entry.name);
    if (existsSync(dest)) continue;
    try {
      mkdirSync(destPlugins, { recursive: true });
      cpSync(join(srcPlugins, entry.name), dest, { recursive: true });
    } catch {
    }
  }
}

export function ensureQuickpressWorktreeEnvFiles(worktree: string, sourceRoot: string): void {
  if (!worktree || !sourceRoot || !existsSync(worktree) || !existsSync(sourceRoot)) return;
  if (resolve(sourceRoot) === resolve(worktree)) return;
  for (const rel of QUICKPRESS_ENV_REL) {
    const src = join(sourceRoot, rel);
    const dest = join(worktree, rel);
    if (!existsSync(src)) continue;
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    } else if (rel.endsWith(".env.e2e")) {
      backfillEnvKey(src, dest, "E2E_QB_POST_ID");
    }
  }
  syncMissingPlugins(sourceRoot, worktree);
  syncQuickpressWorktreeWpCliContainer(worktree);
}

/** Idempotent worktree bootstrap: gitignored env from mission repo + follow-up harness paths (factory reads `factory-slices/<id>/state.md`). */
export function ensureQuickpressWorktreeBootstrap(
  worktree: string,
  sliceId: string,
  followUpOf: string,
  sourceRoot?: string,
): void {
  if (!worktree || !existsSync(worktree)) return;
  if (sourceRoot) ensureQuickpressWorktreeEnvFiles(worktree, sourceRoot);
  else syncQuickpressWorktreeWpCliContainer(worktree);
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  if (!(followUpOf ?? "").trim()) return;
  const isolatedDir = join(worktree, ".harness", "factory-slices", sliceId);
  mkdirSync(isolatedDir, { recursive: true });
  const isolatedFile = join(isolatedDir, "state.md");
  const legacyFile = join(worktree, ".harness", "state.md");
  const isolatedStory = join(isolatedDir, "story.md");
  if (!existsSync(isolatedFile)) {
    writeFileSync(isolatedFile, "---\n---\n\n## Status\n\n", "utf8");
  }
  if (!existsSync(isolatedStory)) {
    writeFileSync(isolatedStory, `---\ntitle: ${sliceId}\nstatus: todo\nworktree: ${worktree}\n---\n\n`, "utf8");
  }
  if (existsSync(legacyFile)) {
    const legacyMarker = readMarker(readFileSync(legacyFile, "utf8")).marker;
    const isolatedMarker = readMarker(readFileSync(isolatedFile, "utf8")).marker;
    if (legacyMarker && !isolatedMarker) {
      copyFileSync(legacyFile, isolatedFile);
    }
  }
}

/** Monorepo worktrees need root + quickpress-builder node_modules before Implement (wp-scripts, jest, etc.). */
export function ensureQuickpressWorktreeDeps(worktree: string, sourceRoot?: string): void {
  if (!worktree || !existsSync(worktree)) return;
  if (sourceRoot) ensureQuickpressWorktreeEnvFiles(worktree, sourceRoot);
  const rootModules = join(worktree, "node_modules");
  const builderModules = join(worktree, "quickpress-builder", "node_modules");
  if (existsSync(rootModules) && existsSync(builderModules)) return;
  if (!existsSync(join(worktree, "package.json"))) return;
  execSync(`yarn install ${YARN_INSTALL_FLAGS}`, { cwd: worktree, stdio: "pipe", timeout: 20 * 60_000, windowsHide: true });
  if (existsSync(join(worktree, "quickpress-builder", "package.json"))) {
    execSync(`yarn install ${YARN_INSTALL_FLAGS}`, { cwd: join(worktree, "quickpress-builder"), stdio: "pipe", timeout: 20 * 60_000, windowsHide: true });
  }
}

const SETUP_SKIP = /\bsetup-skip\b/i;

/** QA lines tagged setup-skip (e.g. PHP on PC without WSL) are not story failures and do not spend a round. */
export function filterQuickpressTestFailures(root: string, slice: FactorySlice, failing: string): { failing: string; setupOnly: boolean } {
  if (!quickpressReaGateApplies(root, slice) || !failing.trim()) return { failing, setupOnly: false };
  const lines = failing.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const kept = lines.filter((line) => !SETUP_SKIP.test(line));
  const setupLines = lines.filter((line) => SETUP_SKIP.test(line));
  return { failing: kept.join("\n"), setupOnly: setupLines.length > 0 && kept.length === 0 };
}

export const WORKTREE_BOOTSTRAP_LINE =
  "Before the first `build-done` on a new worktree, run `yarn install` at the **repo root** and in `quickpress-builder/` so `node_modules` exists (the factory also runs this before Implement when missing).";
export const PC_PHP_SETUP_SKIP_LINE =
  "If the host cannot run PHP locally (e.g. Windows without WSL/bash or missing PHP/Composer): do **not** fail the story on `yarn test:php`. Record one QA line like `yarn test:php setup-skip (GitHub CI runs PHP)` — the plugin ignores setup-skip lines.";
export const POWERSHELL_E2E_LINE =
  "On Windows under PowerShell, yarn/playwright may print `NativeCommandError` on stderr while exiting 0. Judge browser checks **only** by process exit code and the Playwright result block (passed/failed counts), not stderr wrappers.";
export const GITHUB_ACTIONS_BILLING_LINE =
  "GitHub Actions billing/usage failures are **not** story regressions: **never** run Fix CI for red GH checks alone. This mission sets `max_fixes: 0`; ship when **local** `yarn ci:local` parity passes at the PR head (log under slice `logs/`), comment the SHA on the PR, then `gh pr merge --merge --match-head-commit <sha>` (**no** `--admin`).";

export const QUICKPRESS_PITFALLS_LINE =
  "QuickPress pre-review check: avoid HTML double-escaping, keep TS/PHP schema parity, and use `mb_strlen` instead of `strlen` for UTF-8 length checks.";
export const QUICKPRESS_WP_ENV_HANDOFF_LINE =
  "If `http://localhost:8888` `wp-env` is down/unmounted during Implement, do **not** set `implement-blocked`: run offline Jest/PHP/typecheck/lint/build, commit the Playwright spec, and write `implement-done` noting live `:8888` E2E is deferred to QA.";

export function quickpressSeatLines(slice: FactorySlice, seat = "", fullAtShip = false): string[] {
  if (!missionModelsApply(slice.mission)) return [];
  const ship = slice.state.kind === "ship";
  if (slice.mission !== QUICKPRESS_REA_MISSION) {
    return seat === "builder" ? [QUICKPRESS_WP_ENV_HANDOFF_LINE, QUICKPRESS_PITFALLS_LINE] : [];
  }
  const rib088 = slice.id?.includes("rib-088") ?? false;
  return [
    WORKTREE_BOOTSTRAP_LINE,
    PC_PHP_SETUP_SKIP_LINE,
    POWERSHELL_E2E_LINE,
    `Never paste command, test or checker output into \`proof.md\`. Save it under \`logs/\` in the slice folder (\`logs/test-<attempt>.log\`, \`logs/checker-<attempt>.log\`) and write one short summary line per attempt in \`proof.md\` that names the log. A proof.md over ${PROOF_MAX_LINES} lines stops the slice.`,
    "The only REA waiver is a `rea_waiver: yes` line with `rea_waiver_reason:` in the slice spec or state, and only Den writes it. Prose about waivers is not one.",
    ...(seat === "builder" ? [FORMAT_LINE, QUICKPRESS_WP_ENV_HANDOFF_LINE, QUICKPRESS_PITFALLS_LINE] : []),
    ...(seat === "builder" && reaScoutSliceKind(slice.state.kind)
      ? [PACK_RULES_LINE, PACK_GUARD_LINE, CAPTURE_STAMP_LINE, TOOL_RECORD_LINE]
      : []),
    ...(seat === "reviewer" && reaScoutSliceKind(slice.state.kind) ? [REVIEW_STAMP_LINE] : []),
    ...(seat === "builder" && ship ? [BUILDER_E2E_LINE, GITHUB_ACTIONS_BILLING_LINE] : []),
    ...(rib088 && (seat === "builder" || seat === "qa")
      ? [
          "RIB-088 rounds: run only `e2e/quick-builder.reference-import-navigation.spec.ts` plus cheap checks (`yarn lint`/`type-check`/`test` on touched files, or `yarn ci:local --only=lint,builder` without full suite).",
        ]
      : []),
    ...(seat === "qa" && ship ? [qaE2eLine(fullAtShip)] : []),
    ...(seat === "qa" || seat === "builder" || seat === "reviewer" ? [BROWSER_EVIDENCE_LINE, RUN_THE_APP_EVIDENCE_LINE] : []),
  ];
}

// The browser-test tiers. A round runs only what the story touches; the full suite runs once per PR.
export const BUILDER_E2E_LINE =
  "Browser tests in a build round: run only this story's own browser test (its spec file, or `-g` with its title) before `build-done`. Never run the full E2E suite or full `yarn ci:local` in a build round (QA runs them).";
export const qaE2eLine = (fullAtShip: boolean) =>
  `Browser tests in QA: run this story's browser tests plus the specs for the areas the change touches (the same file prefix: every \`quick-builder.inspector*\` spec for inspector work, \`quick-builder.reference-import-<element>*\` for an import, and so on). ${
    fullAtShip
      ? "Do not run the full suite: the plugin runs it once on the PR head at ship, in the background, and the PR waits for it."
      : "Run the full suite only when the spec asks for it."
  }`;

export const FORMAT_LINE =
  "Before you write `build-done`, run the repo's formatter and linter on every file you changed (in `quickpress-builder`: `npx biome check --write <files>`) and commit the result, so the changed-files check passes.";
export const PACK_RULES_LINE =
  "Before review the plugin checks the pack agrees with itself: every sign-off check marked pass cites an `ev_*` id (else mark it unknown with an `unk_*`), every cited `unk_*` is in `unknowns.json` and the Open unknowns count matches the ids listed, every cited facts file exists, every cited PNG is listed in `capture-viewports.json` with its real size, no unknown says a field was not written while a facts file stores a value for it, and no ran or pass claim lacks a real tool record behind it. `unknowns.json` (`[]` when none) and, with PNGs cited, `capture-viewports.json` are required, and the Open unknowns row states its count. Every file and key the spec's `## Pack must show` lists must be in the pack with a value, or named by an unknown; the plugin checks that for you, so no per-story pack spec file is needed. If the scout proves there is no gap (the spec's close-with-no-product case), write no pack: put a line `no-gap` in proof.md next to `build-done`, and cite the checks and logs that prove it; Review judges that claim.";
// Capture provenance: the helper ships in the `rea-capture` skill; the pack check enforces the stamps when the mission sets
// `capture_stamps: on` or the pack already has a capture-manifest.json.
export const CAPTURE_STAMP_LINE =
  "Write every facts `*.json` your capture script produces through the capture helper (the `rea-capture` skill: `.claude/skills/rea-capture/scripts/write-facts.mjs`, `writeFacts({ packDir, file, data, script })`; copy it next to your script if it is not on the import path). It writes the file and stamps it in `capture-manifest.json` with its sha256. Never type a facts file by hand or edit one after capture: re-run the capture. Write the exported `rea-evidence-bundle.json` through the same helper (`node write-facts.mjs <packDir> rea-evidence-bundle.json <export-script> < exported.json`). When the mission sets `capture_stamps: on`, or the pack has a `capture-manifest.json`, the pack check fails any cited facts file, and the bundle, with no matching stamp (`unknowns.json`, `capture-viewports.json` and `capture-manifest.json` are exempt).";
// Every scout before this line (Navigation, Typography, Spacing, Borders) spent its rounds on evidence marked done that was not:
// a correlate written as run when the CLI was missing, a compare written as "unchanged" when it errored, a pass with no capture.
export const TOOL_RECORD_LINE =
  "Write only what a tool actually did. A step that errored or whose command is missing did not run: write `invoked: false` with its error, and mark every sign-off row that rests on it unknown with an `unk_*` id; never write `invoked: true`, `ran: true` or a result status (`unchanged`, `pass`, `ok`) unless `record_evidence_id` names that run's `ev_*` record from the bundle, of that tool's operation. Never write a placeholder id (`ev_pending_*`). A sign-off row is pass only when its own capture exists: not when a cited facts file records `status: deferred`/`blocked`/`failed`, and D1 (meta vs the VF-REF-EDITOR copy) never while C1 (the editor capture) is not pass. The plugin's pack check fails each of these by name before review, so a round spent on them is wasted.";
export const REVIEW_STAMP_LINE =
  "A facts file the pack's `capture-manifest.json` does not list with a matching sha256 was typed or edited by hand, not captured: report it as typed, and do not count its values as captured behavior or accept a sign-off pass that rests on it.";
// The scout builder's own pack guard spec (a test in the target repo) once stayed green with evidence files missing, because it
// asserted constants. And a capture script once hardcoded the value it typed, so a set call that never applied still "captured".
export const PACK_GUARD_LINE =
  "If you write a pack guard spec in the target repo, it must read the evidence files and assert the captured field values from them, and it must fail when a cited evidence file is removed or a witness is blank; a spec that asserts constants stays green without the evidence and proves nothing. While a fact is still an open unknown, assert its sign-off cell is `unknown` and the `unk_*` id is cited. A capture script must record whether each set or type action actually applied by reading the value back from the page or store, and write that read-back into the facts file; never hardcode the value you typed. Write the command that runs the guard spec as `pack_guard: <command>` in the slice's state.md (it runs from the repo root). The guard spec must resolve its evidence directory from `process.env.PACK_EVIDENCE_DIR`, falling back to the normal pack path, e.g. `const dir = process.env.PACK_EVIDENCE_DIR ?? defaultPackDir;`. Before review the plugin runs the command once with `PACK_EVIDENCE_DIR` set to the real pack (it must pass) and once with it set to an empty temp directory (it must fail), and sends the pack back to you if either is wrong.";
export const BROWSER_EVIDENCE_LINE =
  "When a browser (Playwright) check fails, copy its error context and trace (`error-context.md`, `trace.zip`, and a DOM snapshot of the element it waited for) under `logs/` in the slice folder and name that file on the failing line, so the next round can see the cause instead of guessing.";
export const RUN_THE_APP_EVIDENCE_LINE =
  "For `run-the-app.mjs` journeys, write evidence under **the worktree repo root** `<worktree>/.harness/evidence/run-<slug>.json` with `\"ok\": true`. Run from the worktree root, or from `quickpress-builder/` with `--root ..` — never leave evidence only under `quickpress-builder/.harness/evidence/`.";

// REA scout slices: full scouts and supervisor follow-ups (`scout-fix`) that finish a proven pack.
export function reaScoutSliceKind(kind: string): boolean {
  const k = kind.trim();
  return k === "scout" || k === "scout-fix";
}

// An REA scout of the QuickPress mission: its build is evidence capture by the tick's builder seat, never the loop's Plan or
// Implement steps. Only explicit `kind: scout` or `kind: scout-fix` counts (a slice with no kind defaults to scout elsewhere).
export function isReaScout(root: string, slice: FactorySlice): boolean {
  return reaScoutSliceKind(rawSliceKind(root, slice.mission, slice.id)) && quickpressReaGateApplies(root, slice);
}

/** quickpress-rea build uses the factory builder seat (`build-done` + commit), not the initiative Implement step. Plan/Diagnose still use the loop. */
export function quickpressReaUsesBuildSeat(root: string, slice: FactorySlice, storyStep: string | undefined): boolean {
  if (!quickpressReaGateApplies(root, slice)) return false;
  if (isReaScout(root, slice)) return true;
  // A ship slice with no step yet starts Plan in the loop; only its Implement round moves to the builder seat.
  const step = (storyStep ?? "").trim();
  return step === "rea-scout" || step === "implement";
}

// A scout that proves there is no gap writes a `no-gap` line in proof.md. It has no evidence pack to check, so the pack
// check and pack guard skip it and Review judges the no-gap claim from proof.md and logs/.
export const SCOUT_NO_GAP = "no-gap";
export function scoutProvesNoGap(proof: string): boolean {
  return proof.replace(/\r\n/g, "\n").split("\n").some((line) => /^no-gap\b/i.test(line.trim().replace(/^[-*]\s*/, "").replace(/^`|`$/g, "")));
}

// The evidence pack problems of a scout, checked before its review starts. Empty when the pack passes.
export function reaScoutPackProblems(root: string, slice: FactorySlice): string[] {
  if (specOnlyReaFollowUp(root, slice)) return [];
  return checkSliceReaPack(root, slice.mission, slice.id, slice.state.worktree, sliceTicketOf(root, slice.mission, slice.id, slice.state.jira)).reasons;
}

// The pack guard check (server/factory-pack-guard.ts): the slice's `pack_guard:` command must pass with the evidence and fail without it.
// It runs in the background: the answer is "waiting" until the script has written its result, then the problems (empty when ok).
export async function reaScoutGuard(root: string, slice: FactorySlice, ports?: PackGuardPorts): Promise<PackGuardOutcome> {
  return packGuardGate(root, slice, sliceTicketOf(root, slice.mission, slice.id, slice.state.jira), headOf(sliceFields(root, slice), slice), ports);
}

// Mission-scoped: quickpress-rea only, unless a QuickPress repo sets factoryReaGate (not required; do not edit pipeline.json here).
export function quickpressReaGateApplies(root: string, slice: FactorySlice): boolean {
  if (slice.mission === QUICKPRESS_REA_MISSION) return true;
  const repo = resolveSliceRepo(root, slice);
  const worktree = slice.state.worktree;
  if (!repo.ok || !worktree) return false;
  const file = join(sliceRepoRoot(worktree, factoryDir(root)), REPO_PIPELINE_FILE);
  if (!existsSync(file)) return false;
  const { override } = parseRepoPipeline(readText(file));
  return override?.factoryReaGate === true;
}

export function checkSliceReaPack(root: string, mission: string, id: string, worktree: string, ticket = ""): ReturnType<typeof checkReaEvidencePack> {
  const packDir = sliceEvidenceDir(root, mission, id, worktree);
  const dir = sliceDir(root, mission, id);
  const meta = frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md")));
  return checkReaEvidencePack({
    packDir,
    captureStamps: (meta.capture_stamps ?? "").trim().toLowerCase() === "on",
    specText: readText(join(dir, "spec.md")),
    stateText: readText(join(dir, "state.md")),
  });
}

// (b) A non-scout slice in quickpress-rea will not start unless a done REA scout (pack check passing) is in its depends.
export async function quickpressReaStartGate(
  root: string,
  slice: FactorySlice,
  _seat: string,
  _ports: QuickpressReaGatePorts,
): Promise<QuickpressTickResult | null> {
  if (!quickpressReaGateApplies(root, slice)) return null;
  const kind = rawSliceKind(root, slice.mission, slice.id);
  if (reaScoutSliceKind(kind)) return null;
  const dir = sliceDir(root, slice.mission, slice.id);
  const specText = readText(join(dir, "spec.md"));
  if (/\bNo REA scout\b/i.test(specText)) return null;
  const own = reaWaiver([
    { label: "spec.md", text: readText(join(dir, "spec.md")) },
    { label: "state.md", text: readText(join(dir, "state.md")) },
  ]);
  if (own) return { kind: "waiting", slice: slice.id, why: `REA gate: ${own.source} declares rea_waiver: yes; Den decides, the gate does not skip the scout` };
  const factory = readFactory(root);
  const mission = factory.missions.find((item) => item.id === slice.mission);
  const depends = slice.state.depends;
  if (!depends.length) {
    return { kind: "waiting", slice: slice.id, why: "REA gate: non-scout slice has no depends entry for a done REA scout" };
  }
  const scoutIds: string[] = [];
  for (const id of depends) {
    const dep = mission?.slices.find((item) => item.id === id);
    if (!dep) continue;
    if (!reaScoutSliceKind(rawSliceKind(root, slice.mission, id))) continue;
    scoutIds.push(id);
    if (!sliceIsDone(dep.proof, dep.state.ready)) continue;
    const depFields = frontmatter(readText(join(sliceDir(root, slice.mission, id), "state.md")));
    if (depFields.rea_pack === "pass") return null;
    const pack = checkSliceReaPack(root, slice.mission, id, dep.state.worktree, sliceTicketOf(root, slice.mission, id));
    if (pack.ok) return null;
  }
  if (!scoutIds.length) {
    return { kind: "waiting", slice: slice.id, why: "REA gate: depends does not include an REA scout slice" };
  }
  return {
    kind: "waiting",
    slice: slice.id,
    why: `REA gate: scout ${scoutIds.join(", ")} is not done with a passing evidence pack`,
  };
}

// A short stable fingerprint of the failure reasons, so a repeat of the same failure is recognised.
function packSignature(reasons: string[]): string {
  let hash = 0;
  for (const char of [...reasons].sort().join("\n")) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  return (hash >>> 0).toString(16);
}

// Spec-only follow-ups (orchestrator mission scripts / mockup) reuse the parent E-002 pack and do not re-run the checker.
export function specOnlyReaFollowUp(root: string, slice: FactorySlice): boolean {
  const fields = sliceFields(root, slice);
  if (!(fields.follow_up_of ?? "").trim()) return false;
  const spec = readText(join(sliceDir(root, slice.mission, slice.id), "spec.md"));
  return /\bNo product code\b/i.test(spec);
}

// (a) A quickpress-rea scout/audit cannot move to ready: review unless the pack check passes.
export async function quickpressReaReviewGate(
  root: string,
  slice: FactorySlice,
  ports: QuickpressReaGatePorts,
): Promise<QuickpressTickResult | null> {
  if (!quickpressReaGateApplies(root, slice)) return null;
  const kind = rawSliceKind(root, slice.mission, slice.id);
  if (!reaScoutSliceKind(kind)) return null;
  const stateFile = join(sliceDir(root, slice.mission, slice.id), "state.md");
  if (specOnlyReaFollowUp(root, slice)) {
    writeFrontmatter(stateFile, { rea_pack: "inherit", rea_pack_sig: null });
    return null;
  }
  const pack = checkSliceReaPack(root, slice.mission, slice.id, slice.state.worktree, sliceTicketOf(root, slice.mission, slice.id, slice.state.jira));
  if (pack.ok) {
    writeFrontmatter(stateFile, { rea_pack: "pass", rea_pack_sig: null });
    return null;
  }
  // The same failure again is not a new attempt: no log, no proof line, no steer, so a waiting scout can't grow proof.md.
  const fields = sliceFields(root, slice);
  const sig = packSignature(pack.reasons);
  if (fields.rea_pack === "fail" && fields.rea_pack_sig === sig) {
    return { kind: "waiting", slice: slice.id, why: `REA pack check failed: ${pack.reasons[0] ?? "see logs/"}` };
  }
  const attempt = (Number(fields.rea_pack_attempt) || 0) + 1;
  const stamp = new Date().toISOString();
  const log = sliceLog(
    root,
    slice.mission,
    slice.id,
    `checker-${attempt}.log`,
    [`REA pack check, attempt ${attempt}, ${stamp}`, `pack: ${sliceEvidenceDir(root, slice.mission, slice.id, slice.state.worktree)}`, "", ...pack.reasons.map((reason) => `- ${reason}`)].join("\n"),
  );
  writeFrontmatter(stateFile, { rea_pack: "fail", rea_pack_sig: sig, rea_pack_attempt: String(attempt) });
  appendProofLine(root, slice.mission, slice.id, `REA pack check failed (attempt ${attempt}, ${stamp}): ${pack.reasons.length} problem(s); stays in review. See ${log}.`);
  await toHuman(ports)?.(
    `QuickPress slice ${slice.id} failed the REA evidence pack check (attempt ${attempt}) and was kept in scout/review. Details: ${log} in the slice folder.`,
    slice.mission,
  );
  return { kind: "waiting", slice: slice.id, why: `REA pack check failed: ${pack.reasons[0] ?? "see logs/"}` };
}
