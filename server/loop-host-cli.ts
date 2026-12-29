import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STEP_TIER } from "../shared/agent-profiles";
import type { LoopStep } from "../shared/initiative-loop";
import type { LoopHost, LoopSession, LoopTurnEnded, LoopWorkspace } from "../shared/loop-host";
import { RESUME_LINE } from "./initiative-loop/common";
import { AGENT_CLIS, type AgentCli, type AgentCliId, cliArgs, parseCliModel } from "./agent-clis";

// The CLI (`cli` or `cli/model`) that runs each role's steps; deep steps plan and review, fast steps implement.
export type CliRoles = { deep?: string; fast?: string };

export type CliLoopHostOptions = {
  roles: CliRoles;
  // Where session records are kept, so a later run can pick them up.
  sessionsFile: string;
  // Worktrees go to <worktreesDir>/<repo folder>/<worktreeSlug>.
  worktreesDir: string;
  spawn?: typeof nodeSpawn;
  now?: () => Date;
  // The CLI table; a test swaps rows for a fake CLI.
  clis?: Record<AgentCliId, AgentCli>;
};

// One step run, as kept in the sessions file.
type SessionRecord = {
  id: string;
  title: string;
  labels: Record<string, string>;
  cli: AgentCliId;
  model?: string;
  cwd: string;
  repoRoot: string;
  // Set when the CLI's table row can resume a session.
  resumeId?: string;
  status: "running" | "idle" | "error" | "closed";
  lastError?: string;
  startedAt: string;
  // Runs started so far for this record; the turn id counts them (step log numbers come from the folder).
  runs: number;
};

const STDERR_TAIL_LINES = 20;

const git = (repoRoot: string, args: string[]) =>
  execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// A LoopHost with no Paseo: git worktrees for workspaces, one child process per step.
// poll() reaps children that exited into turn ends; running() counts live children.
export function cliLoopHost(options: CliLoopHostOptions): {
  host: LoopHost;
  poll(): LoopTurnEnded[];
  running(): number;
} {
  // Known worktrees by folder (the workspace id), with the repo each came from.
  const known = new Map<string, { repoRoot: string }>();
  // Live children by worktree folder.
  const live = new Map<string, number>();
  const clis = options.clis ?? AGENT_CLIS;
  const now = options.now ?? (() => new Date());
  const spawn = options.spawn ?? nodeSpawn;
  const sessions = new Map<string, SessionRecord>();
  // Turn ends not yet handed out by poll().
  const ended: LoopTurnEnded[] = [];

  const save = () => writeFileSync(options.sessionsFile, JSON.stringify({ sessions: [...sessions.values()] }, null, 2));

  // Restart: a run recorded as running has lost its child, so it is closed; its worktree is known again.
  if (existsSync(options.sessionsFile)) {
    const stored = JSON.parse(readFileSync(options.sessionsFile, "utf8")) as { sessions?: SessionRecord[] };
    for (const record of stored.sessions ?? []) {
      sessions.set(record.id, record.status === "running" ? { ...record, status: "closed" } : record);
      if (existsSync(record.cwd)) known.set(record.cwd, { repoRoot: record.repoRoot });
    }
    save();
  }

  const toSession = (record: SessionRecord): LoopSession => ({
    id: record.id,
    status: record.status,
    cwd: record.cwd,
    labels: record.labels,
    ...(record.lastError ? { lastError: record.lastError } : {}),
    activeTurn: record.status === "running" ? { turnId: `${record.id}-${record.runs}`, startedAt: record.startedAt } : null,
  });

  // deep/fast role by the step's tier; with no role set, the config's provider is the `cli/model`.
  const pickCli = (labels: Record<string, string>, provider: string) => {
    const tier = STEP_TIER[labels["loop-step"] as LoopStep];
    const spec = (tier && options.roles[tier]) || provider;
    const picked = parseCliModel(spec);
    if (!picked) throw new Error(`Unknown agent CLI "${spec}"`);
    return picked;
  };

  // Texts sent while a child was running, by session id; the next run takes them all.
  const queued = new Map<string, string[]>();

  // A run of an existing session: resume it when the CLI can, else a fresh run told where to carry on from.
  const followUpRun = (record: SessionRecord, text: string) => {
    record.runs += 1;
    record.status = "running";
    record.startedAt = now().toISOString();
    delete record.lastError;
    if (clis[record.cli].resume) runChild(record, text, true);
    else runChild(record, `${text}\n\n${RESUME_LINE}`, false);
  };

  const runChild = (record: SessionRecord, prompt: string, followUp: boolean) => {
    const step = record.labels["loop-step"] ?? "step";
    const logsDir = path.join(record.cwd, ".harness", "logs");
    mkdirSync(logsDir, { recursive: true });
    // The next number after the step's highest log, so runs never overwrite each other.
    const taken = readdirSync(logsDir).flatMap((name) => {
      const match = name.startsWith(`${step}-`) ? /^-(\d+)\.log$/.exec(name.slice(step.length)) : null;
      return match ? [Number(match[1])] : [];
    });
    const log = createWriteStream(path.join(logsDir, `${step}-${Math.max(0, ...taken) + 1}.log`));
    const row = clis[record.cli];
    const child = spawn(row.command, cliArgs(record.cli, { prompt, model: record.model, resumeId: record.resumeId, followUp }, clis), {
      cwd: record.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    live.set(record.cwd, (live.get(record.cwd) ?? 0) + 1);
    const stderrLines: string[] = [];
    child.stdout?.on("data", (chunk) => log.write(chunk));
    child.stderr?.on("data", (chunk) => {
      log.write(chunk);
      stderrLines.push(...String(chunk).split("\n").filter(Boolean));
      stderrLines.splice(0, Math.max(0, stderrLines.length - STDERR_TAIL_LINES));
    });
    let finished = false;
    const finish = (code: number | null, spawnError?: string) => {
      if (finished) return;
      finished = true;
      log.end();
      live.set(record.cwd, Math.max(0, (live.get(record.cwd) ?? 1) - 1));
      const tail = spawnError ?? (stderrLines.join("\n") || `exited with code ${code}`);
      if (code === 0) {
        record.status = "idle";
        delete record.lastError;
        ended.push({ agentId: record.id, outcome: { kind: "completed" } });
      } else {
        record.status = "error";
        record.lastError = tail;
        ended.push({ agentId: record.id, outcome: { kind: "failed", message: tail } });
      }
      // Text queued while this run was live starts the next run; this run's own turn end was reported above.
      const waiting = queued.get(record.id);
      if (waiting?.length) {
        queued.delete(record.id);
        followUpRun(record, waiting.join("\n\n"));
      }
      save();
    };
    child.on("error", (error) => finish(null, error.message));
    child.on("close", (code) => finish(code));
  };

  const host: LoopHost = {
    listStepAgents: async () => [...sessions.values()].map(toSession),
    refreshSession: async (agentId) => {
      const record = sessions.get(agentId);
      return record ? toSession(record) : null;
    },
    sendToStep: async (agentId, text) => {
      const record = sessions.get(agentId);
      if (!record) throw new Error(`Unknown agent "${agentId}"`);
      if (record.status === "running") {
        queued.set(agentId, [...(queued.get(agentId) ?? []), text]);
        return;
      }
      followUpRun(record, text);
      save();
    },
    startStepAgent: async (workspaceId, input) => {
      const picked = pickCli(input.labels, input.config.provider);
      const record: SessionRecord = {
        id: randomUUID(),
        title: input.title,
        labels: input.labels,
        cli: picked.cli,
        ...(picked.model ? { model: picked.model } : {}),
        cwd: workspaceId,
        repoRoot: known.get(workspaceId)?.repoRoot ?? workspaceId,
        status: "running",
        startedAt: now().toISOString(),
        runs: 1,
      };
      if (clis[picked.cli].resume) record.resumeId = record.id;
      sessions.set(record.id, record);
      runChild(record, input.prompt, false);
      save();
      return { id: record.id };
    },
    timelineTail: async () => ({ entries: [], error: null }),
    refreshStoryWorkspace: async (workspaceId) => (existsSync(workspaceId) ? { directory: workspaceId } : null),
    createStoryWorkspace: async (input) => {
      const folder = path.join(options.worktreesDir, path.basename(input.repoRoot), input.worktreeSlug);
      if (!existsSync(folder)) {
        mkdirSync(path.dirname(folder), { recursive: true });
        const branchExists = (() => {
          try {
            git(input.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${input.branchName}`]);
            return true;
          } catch {
            return false;
          }
        })();
        git(
          input.repoRoot,
          branchExists
            ? ["worktree", "add", folder, input.branchName]
            : ["worktree", "add", "-b", input.branchName, folder, input.baseBranch],
        );
      }
      known.set(folder, { repoRoot: input.repoRoot });
      return { id: folder, directory: folder };
    },
    adoptStoryWorkspace: async (input) => {
      // The repo this worktree belongs to: the parent of the shared .git folder.
      if (!known.has(input.directory)) {
        try {
          const common = git(input.directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
          known.set(input.directory, { repoRoot: path.dirname(common) });
        } catch {
          // Not a git checkout: left unknown.
        }
      }
      return { id: input.directory, directory: input.directory };
    },
    listProjects: async () => [],
    listWorkspaces: async (): Promise<LoopWorkspace[]> =>
      [...known].map(([folder, { repoRoot }]) => ({
        id: folder,
        directory: folder,
        projectRootPath: repoRoot,
        busy: (live.get(folder) ?? 0) > 0,
      })),
    archiveStoryWorkspace: async (workspaceId) => {
      const repoRoot = known.get(workspaceId)?.repoRoot ?? workspaceId;
      try {
        // No --force: a tree with changes stays.
        git(repoRoot, ["worktree", "remove", workspaceId]);
        known.delete(workspaceId);
      } catch {
        // Left in place.
      }
    },
    readPlanUsage: async () => ({ providers: null, error: null }),
    readRunnerProfiles: async () => ({}),
  };

  return {
    host,
    poll: () => ended.splice(0),
    running: () => [...live.values()].reduce((sum, count) => sum + count, 0),
  };
}
