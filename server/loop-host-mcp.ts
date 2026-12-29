import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LoopHost, LoopSession, LoopTurnEnded } from "../shared/loop-host";
import { cliLoopHost } from "./loop-host-cli";

export type McpLoopHostOptions = {
  // Where the queue is kept, so a later process can pick it up.
  sessionsFile: string;
  // Worktrees go to <worktreesDir>/<repo folder>/<worktreeSlug>.
  worktreesDir: string;
  now?: () => Date;
};

// One step as the IDE agent receives it.
export type StepHandout = {
  sessionId: string;
  cwd: string;
  labels: Record<string, string>;
  prompt: string;
};

type SessionRecord = {
  id: string;
  title: string;
  labels: Record<string, string>;
  cwd: string;
  status: "idle" | "running" | "closed";
  // Prompts not yet handed out, oldest first.
  pending: string[];
  // The prompt last handed out, so a second ask gets the same step again.
  handedOut?: string;
  startedAt: string;
  runs: number;
};

// A LoopHost with no agent process: the IDE's own agent is the step runner.
// A prompt waits in the queue until take() hands it out; complete() reports the turn end the engine reconciles.
export function mcpLoopHost(options: McpLoopHostOptions): {
  host: LoopHost;
  sessionsFile: string;
  take(): StepHandout | null;
  handedOut(sessionId: string): StepHandout | null;
  complete(sessionId: string): LoopTurnEnded;
} {
  const now = options.now ?? (() => new Date());
  const sessions = new Map<string, SessionRecord>();
  const save = () => {
    mkdirSync(path.dirname(options.sessionsFile), { recursive: true });
    writeFileSync(options.sessionsFile, JSON.stringify({ sessions: [...sessions.values()] }, null, 2));
  };
  if (existsSync(options.sessionsFile)) {
    const stored = JSON.parse(readFileSync(options.sessionsFile, "utf8")) as { sessions?: SessionRecord[] };
    for (const record of stored.sessions ?? []) sessions.set(record.id, record);
  }

  // Worktrees are the CLI host's; its own sessions file is never written because it runs no steps.
  const worktrees = cliLoopHost({ roles: {}, sessionsFile: `${options.sessionsFile}.worktrees`, worktreesDir: options.worktreesDir }).host;

  const toSession = (record: SessionRecord): LoopSession => ({
    id: record.id,
    status: record.status,
    cwd: record.cwd,
    labels: record.labels,
    activeTurn: record.status === "running" ? { turnId: `${record.id}-${record.runs}`, startedAt: record.startedAt } : null,
  });
  const handout = (record: SessionRecord, prompt: string): StepHandout => ({
    sessionId: record.id,
    cwd: record.cwd,
    labels: record.labels,
    prompt,
  });
  const get = (agentId: string) => {
    const record = sessions.get(agentId);
    if (!record) throw new Error(`Unknown agent "${agentId}"`);
    return record;
  };

  const host: LoopHost = {
    ...worktrees,
    // A merged story's worktree is archived; its sessions go with it, so the queue file doesn't grow for ever.
    archiveStoryWorkspace: async (workspaceId) => {
      for (const [id, record] of sessions) if (record.cwd === workspaceId) sessions.delete(id);
      save();
      return worktrees.archiveStoryWorkspace(workspaceId);
    },
    listStepAgents: async () => [...sessions.values()].map(toSession),
    refreshSession: async (agentId) => {
      const record = sessions.get(agentId);
      return record ? toSession(record) : null;
    },
    sendToStep: async (agentId, text) => {
      get(agentId).pending.push(text);
      save();
    },
    startStepAgent: async (workspaceId, input) => {
      const record: SessionRecord = {
        id: randomUUID(),
        title: input.title,
        labels: input.labels,
        cwd: workspaceId,
        status: "idle",
        pending: [input.prompt],
        startedAt: now().toISOString(),
        runs: 0,
      };
      sessions.set(record.id, record);
      save();
      return { id: record.id };
    },
    timelineTail: async () => ({ entries: [], error: null }),
    readPlanUsage: async () => ({ providers: null, error: null }),
    readRunnerProfiles: async () => ({}),
  };

  return {
    host,
    sessionsFile: options.sessionsFile,
    take: () => {
      const record = [...sessions.values()].find((item) => item.pending.length > 0);
      if (!record) return null;
      const prompt = record.pending.join("\n\n");
      record.pending = [];
      record.handedOut = prompt;
      record.status = "running";
      record.runs += 1;
      record.startedAt = now().toISOString();
      save();
      return handout(record, prompt);
    },
    handedOut: (sessionId) => {
      const record = sessions.get(sessionId);
      return record?.status === "running" && record.handedOut !== undefined ? handout(record, record.handedOut) : null;
    },
    complete: (sessionId) => {
      const record = get(sessionId);
      record.status = "idle";
      save();
      return { agentId: sessionId, outcome: { kind: "completed" } };
    },
  };
}
