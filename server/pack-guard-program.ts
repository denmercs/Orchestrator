// The pack guard run, as a small Node program kept as source text (like the e2e runner in factory-e2e.ts) because the plugin
// ships as one CJS bundle: there is no script file to point a detached process at, so the tick starts `node -e <program>`.
//
// The program is plain CommonJS. It defines `runPackGuard` and `runJob`, and the launcher appends the call. It takes one JSON
// argument: { command, cwd, real, sliceDir, head, timeoutMs }, and runs the guard command twice from `cwd`, with the rest of
// the environment inherited:
//   1. PACK_EVIDENCE_DIR = the real evidence pack: must exit 0.
//   2. PACK_EVIDENCE_DIR = a fresh empty temp directory: must exit non-zero.
// It removes its temp directory, never touches the real evidence, and writes <sliceDir>/logs/pack-guard.json atomically:
//   { head, command, evidence?, started_at, finished_at, pid, status: "running" | "done", ok, problems, tails }
// The tick reads that file. A program that dies leaves status "running" with a dead pid, which the tick treats as stale.
//
// No backticks or dollar-brace in the source below: it sits inside a template literal.

export const RESULT_FILE = "logs/pack-guard.json";

export const PACK_GUARD_PROGRAM = String.raw`
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { exec } = require("node:child_process");
const EVIDENCE_ENV = "PACK_EVIDENCE_DIR";

// Runs the command in cwd with env added to the process environment. Replaceable in tests.
const runCommand = (command, cwd, timeoutMs, env) =>
  new Promise((resolve) => {
    exec(command, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: Object.assign({}, process.env, env) }, (error, stdout, stderr) => {
      const output = ((stdout || "") + "\n" + (stderr || "")).trim();
      if (!error) return resolve({ code: 0, output });
      resolve({ code: typeof error.code === "number" ? error.code : 1, output: output || error.message, timedOut: Boolean(error.killed) });
    });
  });

const tail = (text) => String(text || "").split(/\r?\n/).filter((line) => line.trim()).slice(-12).join("\n");

async function runPackGuard({ command, cwd, real, timeoutMs, run = runCommand, tmp = os.tmpdir() }) {
  const minutes = Math.round(timeoutMs / 60000);
  const tails = { with_evidence: "", without_evidence: "" };
  const withEvidence = await run(command, cwd, timeoutMs, { [EVIDENCE_ENV]: real });
  tails.with_evidence = tail(withEvidence.output);
  if (withEvidence.timedOut) return { ok: false, tails, problems: ["pack guard did not finish in " + minutes + " minutes with the evidence present (" + command + ")"] };
  if (withEvidence.code !== 0) {
    return { ok: false, tails, problems: ["pack guard fails with the evidence present (" + command + ", exit " + withEvidence.code + "):\n" + tails.with_evidence] };
  }
  const empty = fs.mkdtempSync(path.join(tmp, "pack-guard-empty-"));
  let without;
  try {
    without = await run(command, cwd, timeoutMs, { [EVIDENCE_ENV]: empty });
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
  tails.without_evidence = tail(without.output);
  if (without.timedOut) return { ok: false, tails, problems: ["pack guard did not finish in " + minutes + " minutes with an empty evidence directory (" + command + ")"] };
  if (without.code === 0) {
    return {
      ok: false,
      tails,
      problems: ["pack guard still passes with the evidence removed, so it does not test the evidence (" + command + "); read the evidence directory from " + EVIDENCE_ENV + " when it is set"],
    };
  }
  return { ok: true, tails, problems: [] };
}

// Atomic: the tick never reads a half-written file.
function writeResult(sliceDir, result) {
  const file = path.join(sliceDir, "logs", "pack-guard.json");
  fs.mkdirSync(path.join(sliceDir, "logs"), { recursive: true });
  const tmpFile = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmpFile, JSON.stringify(result, null, 2) + "\n", "utf8");
  fs.renameSync(tmpFile, file);
}

// Mark running, run both passes, write the result. A throw is a result too, never a silent exit.
async function runJob(job, run = runCommand) {
  const base = Object.assign({ head: job.head || "", command: job.command, started_at: new Date().toISOString(), pid: process.pid }, job.evidence ? { evidence: job.evidence } : {});
  writeResult(job.sliceDir, Object.assign({}, base, { status: "running", finished_at: null, ok: null, problems: [], tails: {} }));
  let outcome;
  try {
    outcome = await runPackGuard({ command: job.command, cwd: job.cwd, real: job.real, timeoutMs: job.timeoutMs, run });
  } catch (error) {
    outcome = { ok: false, tails: {}, problems: ["pack guard could not run: " + (error instanceof Error ? error.message : String(error))] };
  }
  writeResult(job.sliceDir, Object.assign({}, base, { status: "done", finished_at: new Date().toISOString() }, outcome));
  return outcome;
}
`;

// What \`node -e\` runs: the program, then the job from argv[1].
export const PACK_GUARD_RUNNER = `${PACK_GUARD_PROGRAM}
runJob(JSON.parse(process.argv[1])).then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });`;

// `evidence`: a fingerprint of the real evidence directory's listing, echoed into the result so a reused result is known
// to cover the same evidence.
export type GuardJob = { command: string; cwd: string; real: string; sliceDir: string; head: string; timeoutMs: number; evidence?: string };
export type GuardResult = { code: number; output: string; timedOut?: boolean };
export type GuardRun = (command: string, cwd: string, timeoutMs: number, env: Record<string, string>) => Promise<GuardResult>;
export type GuardOutcome = { ok: boolean; problems: string[]; tails: { with_evidence?: string; without_evidence?: string } };
export type GuardProgram = {
  runPackGuard(options: { command: string; cwd: string; real: string; timeoutMs: number; run?: GuardRun; tmp?: string }): Promise<GuardOutcome>;
  runJob(job: GuardJob, run?: GuardRun): Promise<GuardOutcome>;
  writeResult(sliceDir: string, result: Record<string, unknown>): void;
};

// The program's functions, loaded in-process (the tests' way to run its logic with an injected command runner).
export function loadPackGuardProgram(requireFn: (id: string) => unknown): GuardProgram {
  const mod = { exports: {} as GuardProgram };
  new Function("require", "module", "process", `${PACK_GUARD_PROGRAM}\nmodule.exports = { runPackGuard, runJob, writeResult };`)(requireFn, mod, process);
  return mod.exports;
}
