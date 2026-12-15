import type { PluginHandlerContext, PluginSettings } from "@getpaseo/plugin/server";
import type { loadRunnerConfig } from "../agent-runner";
import type { jiraBoardSettings, prodPulseSettings, voiceSettings } from "../../shared/settings";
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
import type { VoiceEvent } from "../../shared/voice/voice-loop";
import type { HubPorts } from "../voice/voice-turns";
import type { LocalPorts } from "../voice/voice-local";
import type { SpeakerPorts } from "../voice/voice-speaker";
import type { Ask } from "../claude-cli";
import type { CompatRun } from "../compat-score";

// The shared singletons `index.server.ts` builds once and hands to every `register<Area>(server, deps)`.
// Area files never build their own settings or loop: they read them from here.
export type PaseoHandle = PluginHandlerContext["paseo"];

// One mutable holder replacing the four `let …Paseo` variables: every module reads the handle the last event or RPC left.
export type Handles = {
  pipeline: PaseoHandle | null;
  voice: PaseoHandle | null;
  helper: PaseoHandle | null;
  replay: PaseoHandle | null;
};

export const createHandles = (): Handles => ({ pipeline: null, voice: null, helper: null, replay: null });

// Late-bound bridge to Voice: the initiative loop is built before voice but publishes through it, and
// `registerVoice` binds the real implementation, exactly as `publishVoice` is reassigned today.
export type VoiceOutImpl = {
  publish(events: VoiceEvent[]): void;
  nudgeLive(sessionId: string, line: string, detail?: string): boolean;
};
export type VoiceOut = VoiceOutImpl & { bind(impl: VoiceOutImpl): void };

export function createVoiceOut(): VoiceOut {
  let impl: VoiceOutImpl = { publish: () => undefined, nudgeLive: () => false };
  return {
    publish: (events) => impl.publish(events),
    nudgeLive: (sessionId, line, detail) => impl.nudgeLive(sessionId, line, detail),
    bind: (next) => {
      impl = next;
    },
  };
}

export type RpcDeps = {
  readPipelineValues: () => Promise<PipelineConfig | null>;
  // The pipeline settings when the Story pipeline is on, else null.
  readPipeline: () => Promise<PipelineConfig | null>;
  readAgentConfig: (paseo: Parameters<typeof loadRunnerConfig>[0]) => ReturnType<typeof loadRunnerConfig>;
  boardSettings: PluginSettings<typeof jiraBoardSettings.schema>;
  pulseSettings: PluginSettings<typeof prodPulseSettings.schema>;
  loop: ReturnType<typeof createLoopAdvance>;
  handles: Handles;
  voiceOut: VoiceOut;
  voiceSetting: PluginSettings<typeof voiceSettings.schema>;
  // Where Voice keeps its files and what tests stand in for: the helper folder, the Speaker and local playback workers, the hub timer, the Sulti home, the Rephrase model call.
  voice: {
    helperCwd?: string;
    speakerPorts?: (readClip: () => string | undefined) => SpeakerPorts & { start: () => void; stop: () => void };
    localPorts?: (render: LocalPorts["render"]) => LocalPorts;
    defaultReferenceClip?: string;
    hubPorts?: HubPorts;
    sultiHome?: string;
    rephraseAsk?: Ask;
  };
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
  };
};
