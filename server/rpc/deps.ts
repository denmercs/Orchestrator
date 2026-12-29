import type { PluginHandlerContext, PluginSettings } from "@getpaseo/plugin/server";
import type { loadRunnerConfig } from "../agent-runner";
import type { jiraBoardSettings, prodPulseSettings } from "../../shared/settings";
import type { PipelineConfig } from "../../shared/pipeline";
import type { createMemoryReplay } from "../memory-replay";
import type { createControlRoomConnection } from "../control-room-connection";
import type { createLoopAdvance } from "../loop-advance";
import type { createContextWatch } from "../context-watch";
import type { SlackDrawerDeps } from "../slack-drawer-poller";
import type { ContextConfig } from "../../shared/context";
import type { LoopConfig } from "../../shared/initiative-loop";
import type { LoopStep } from "../../shared/story-method";
import type { RepoTargetsView } from "../../shared/control-room";
import type { createInitiativeLoop, ReadCost } from "../initiative-loop";
import type { createLoopTrees } from "../loop-trees";
import type { Ask } from "../claude-cli";
import type { GuardrailPorts } from "../guardrail-calls";
import type { CompatRun } from "../compat-score";

// The shared singletons `index.server.ts` builds once and hands to every `register<Area>(server, deps)`.
// Area files never build their own settings or loop: they read them from here.
export type PaseoHandle = PluginHandlerContext["paseo"];

// One mutable holder replacing the `let …Paseo` variables: every module reads the handle the last event or RPC left.
export type Handles = {
  pipeline: PaseoHandle | null;
  replay: PaseoHandle | null;
};

export const createHandles = (): Handles => ({ pipeline: null, replay: null });

export type RpcDeps = {
  readPipelineValues: () => Promise<PipelineConfig | null>;
  // The pipeline settings when the Story pipeline is on, else null.
  readPipeline: () => Promise<PipelineConfig | null>;
  readAgentConfig: (paseo: Parameters<typeof loadRunnerConfig>[0]) => ReturnType<typeof loadRunnerConfig>;
  boardSettings: PluginSettings<typeof jiraBoardSettings.schema>;
  pulseSettings: PluginSettings<typeof prodPulseSettings.schema>;
  loop: ReturnType<typeof createLoopAdvance>;
  handles: Handles;
  connection: ReturnType<typeof createControlRoomConnection>;
  contextWatch: ReturnType<typeof createContextWatch>;
  readPolicy: () => Promise<ContextConfig>;
  // The Paseo loop setting alone (no Control Room override); the memory replay reads the Review step from it.
  readLoopSetting: () => Promise<LoopConfig>;
  readRunnerProfileId: () => Promise<string>;
  readInitials: () => Promise<string | null>;
  readHarness: () => Promise<{ repo: string; epic: string }>;
  // The loop setting with the Control Room's parallel override applied (the board and hold window read it).
  readLoopConfig: () => Promise<LoopConfig>;
  readCost: ReadCost;
  // The org policy for Factory slices and the Story pipeline: its home and where a block's alert goes. Absent: nothing there is guarded.
  guardrails?: GuardrailPorts;
  // Where the Control Room keeps its files and which repos it lists; tests move or stub them.
  controlRoom: {
    roomFile?: string;
    activityFile?: string;
    port?: number;
    repos?: () => Promise<string[]>;
    initiativeLoopsFile?: string;
    // The memoised repo targets the Control Room's api/targets reads.
    targets?: (repo: string) => Promise<RepoTargetsView>;
    // Where the agent-compatibility scores are stored (default ~/.orchestrator/compat) and the run that scores a repo; tests stub both.
    compat?: { dir?: string; run?: (root: string) => Promise<CompatRun> };
  };
  readLoopStepAgentConfig: (paseo: Parameters<typeof loadRunnerConfig>[0], repo: string, step: LoopStep) => ReturnType<typeof loadRunnerConfig>;
  initiativeLoop: ReturnType<typeof createInitiativeLoop>;
  // The per-repo loop trees (one store, shared with the loop through `readSaved`).
  loopTrees: ReturnType<typeof createLoopTrees>;
  // What `contribute(server, deps)` was given by tests: stand-ins for the replay runner, the model check and the Slack drawer.
  testHooks: {
    replay?: ReturnType<typeof createMemoryReplay>;
    askUnavailable?: () => Promise<string | null>;
    slackDrawer?: SlackDrawerDeps;
    rephraseAsk?: Ask;
  };
};
