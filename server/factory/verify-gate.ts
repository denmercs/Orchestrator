import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../../shared/factory";
import { factoryDir, sliceDir } from "./layout";
import { frontmatter, writeFrontmatter } from "../harness-layout";
import type { VerifyJob } from "../../shared/verify";
import { GuardrailRefusal, commandViolation, slicePolicyPath } from "../guardrail-calls";
import { COULDNT_RUN, couldNotRun, repoVerify, verifyFailureReport, type VerifyDriver } from "../verify-gate";

// The factory's Verify step: a finished `ship` build runs the repo's own Verify program (the same one a story's PR gets)
// on the slice head before QA, so what QA reviews already passed the repo's lint and commands.
//
// - `verify_gate: off` in a slice's state.md or mission.md skips it; the slice wins over the mission.
// - A verify command the guardrail policy denies is never started: it throws `GuardrailRefusal`.
// - A repo with no `verify` block in `.orchestrator/pipeline.json` passes as `verify_result: no verify config`.

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const OFF = new Set(["off", "false", "0"]);

export type VerifyGatePorts = { driver: VerifyDriver; home?: string };

// Whether a switch is on for a slice: only `ship` slices have one, and only unless `<key>: off` (the slice's own setting first).
export function shipSwitchOn(root: string, slice: FactorySlice, key: string): boolean {
  if (slice.state.kind !== "ship") return false;
  const own = (frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")))[key] ?? "").trim().toLowerCase();
  const mission = (frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md")))[key] ?? "").trim().toLowerCase();
  return !OFF.has(own || mission);
}

const BASE = "origin/main";

// The problems Verify found on `head`, empty when the build may go on; `{ setup }` when a command hit its time limit (host, not
// code: no round is spent); null while its run is still going (the next tick polls
// it). The run is the story loop's own, detached, so a long test run never holds up the tick. One run per head: a passing head
// is not run again, an older head's job is cleaned up, and a lost runner is retried once.
export async function factoryVerifyStep(root: string, slice: FactorySlice, head: string, ports: VerifyGatePorts): Promise<string[] | { setup: string } | null> {
  if (slice.state.kind !== "ship") return [];
  const dir = sliceDir(root, slice.mission, slice.id);
  const state = join(dir, "state.md");
  const record = (result: string) => writeFrontmatter(state, { verify_result: result, verify_result_sha: head });
  if (!shipSwitchOn(root, slice, "verify_gate")) {
    record("off");
    return [];
  }
  const config = repoVerify(slice.state.worktree);
  if (!config) {
    record("no verify config");
    return [];
  }
  const meta = frontmatter(readText(state));
  if (meta.verify_result === "pass" && meta.verify_result_sha === head) return [];
  const { driver } = ports;
  const start = async () => {
    // A command the policy denies is never run: the caller blocks the slice on the refusal.
    if (ports.home) {
      const denied = await commandViolation(ports.home, slicePolicyPath(slice), [config.install, config.lint, ...config.commands].filter((cmd): cmd is string => Boolean(cmd)));
      if (denied) throw new GuardrailRefusal(denied);
    }
    const job: VerifyJob = { repo: slice.state.worktree, repoKey: root, sha: head, base: BASE, config: { ...config, scope: "off" }, storyId: slice.id, trigger: "factory" };
    const started = await driver.start(job);
    writeFrontmatter(state, { verify_job: "jobId" in started ? started.jobId : null, verify_job_sha: "jobId" in started ? head : null });
    return null;
  };
  const jobId = meta.verify_job;
  if (!jobId || meta.verify_job_sha !== head) {
    if (jobId) await driver.finish(jobId);
    writeFrontmatter(state, { verify_lost: null });
    return start();
  }
  const run = driver.read(jobId);
  if (run.state === "running") return null;
  if (run.state === "lost") {
    if (Number(meta.verify_lost) >= 1) {
      writeFrontmatter(state, { verify_job: null, verify_job_sha: null, verify_lost: null });
      return [`Verify could not finish: the runner exited without a result twice at ${head.slice(0, 7)}.`];
    }
    await start();
    writeFrontmatter(state, { verify_lost: 1 });
    return null;
  }
  const { result } = run;
  writeFrontmatter(state, { verify_job: null, verify_job_sha: null, verify_lost: null });
  try {
    const unrun = couldNotRun(result);
    if (unrun !== null) return [COULDNT_RUN + unrun];
    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(join(dir, "logs", "verify-gate.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
    // A time-limit kill is the host's fault, unless another row already failed for real (lint doesn't stop the run).
    const timedOut = result.commands.find((row) => row.exit === null);
    if (timedOut && !result.commands.some((row) => row.exit !== null && row.exit !== 0)) {
      record("timed out");
      return { setup: `\`${timedOut.cmd}\` ${result.reason ?? "timed out"}` };
    }
    record(result.ok ? "pass" : "fail");
    return result.ok ? [] : [verifyFailureReport({ ...result, storyId: slice.id, trigger: "factory", base: BASE, at: new Date().toISOString() })];
  } finally {
    await driver.finish(jobId);
  }
}
