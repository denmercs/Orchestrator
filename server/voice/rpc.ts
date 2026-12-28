import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { RpcDeps } from "../rpc/deps";
import { voiceNudgeLive } from "../round-nudge";
import { loadDailyVerse } from "../today/bible-verse";
import { listMyWorkStories } from "../jira";
import { loadHarnessBoards } from "../harness-board";
import { askUnavailable, defaultAsk } from "../ask";
import { claudeCli, CLI_ENV, runClaudeWith } from "../claude-cli";
import { MODEL } from "../corrections";
import { factoryRepos } from "../factory-repos";
import { factoryStatus } from "../factory-status";
import { isDead } from "../factory-tick";
import { turnEvents } from "../turn-events";
import { createVoiceResume } from "./voice-resume";
import { createSpeakReplies, speakRoute } from "./speak-replies";
import { createTranscriber, realTranscribePorts } from "./voice-transcribe";
import { createWakeModelLoader, realWakeModelPorts } from "./voice-wake-models";
import { createLocalVoice, realLocalPorts } from "./voice-local";
import { createSpeaker, DEFAULT_REFERENCE_CLIP, resolveReferenceClip } from "./voice-speaker";
import { realSpeakerPorts } from "./voice-speaker-workers";
import { createVoiceHelper, paseoVoiceHelperPorts, VOICE_HELPER_CWD } from "./voice-helper";
import { createReplySummary } from "./reply-summary";
import { createVoiceInterpret } from "./voice-interpret";
import { createVoiceHub, realHubPorts } from "./voice-turns";
import { createMicOffGate } from "./mic-off-gate";
import { createSultiProvider, type SultiConnection } from "./sulti-provider";
import { ensureSulti } from "./sulti-session";
import { createSultiStrip } from "./sulti-strip";
import { createRephrase, REPHRASE_TIMEOUT_MS } from "./sulti-rephrase";
import { createSultiRouter, MAC_ROUTER, voiceSessionCreator } from "./sulti-router";
import { createMorningBrief, fetchWeather } from "../today/morning-brief";
import { attentionStories } from "../attention-sources";
import { attentionFor } from "../../shared/attention";
import { splitSessions, type VoiceEvent } from "../../shared/voice/voice-loop";
import { speakRepliesSet, speakRepliesState } from "../../shared/voice/speak-replies";
import { sultiPanelRead, sultiRephrase, sultiStripRead, sultiStripSend } from "../../shared/voice/sulti-strip";
import {
  transcribeVoice,
  voiceBrief,
  voiceEvents,
  voiceHelperStart,
  voiceHelperStop,
  voiceHelperSwitch,
  voiceInterpret,
  voiceSpeak,
  voiceStatus,
  voiceWakeModel,
} from "../../shared/voice/voice-rpc";

// The event both consumers accept: the hook passes the same `agent.turn_ended` event to each.
type TurnEnd = Parameters<typeof turnEvents>[0] & Parameters<ReturnType<typeof createSpeakReplies>["onTurnEnded"]>[0];

// Voice and Sulti: transcribe, the wake model, the interpret helper, the Speaker, Speak replies, the Mac's event poll,
// the Sulti strip and panel, the briefing and status. Owns the Speaker, the mic-off gate, the hub, the Sulti router and
// the Sulti provider, and fills `deps.voiceOut` so the initiative loop can publish through it. Returns what the turn
// and session hooks and the cleanup in index.server.ts still need.
export function registerVoice(server: PluginServerContext, deps: RpcDeps) {
  const { handles, voiceOut, voiceSetting, readHarness, connection } = deps;
  const transcribe = createTranscriber(realTranscribePorts());
  server.handle(transcribeVoice, (input) => transcribe(input));
  const loadWakeModel = createWakeModelLoader(realWakeModelPorts());
  server.handle(voiceWakeModel, ({ model }) => loadWakeModel(model));
  // Turn events, one source: the hub feeds the Mac's long poll and the Sulti router (see publishVoice).
  const voiceHub = createVoiceHub(deps.voice.hubPorts ?? realHubPorts());
  // Events go out in the order they came, even when a reply waits (up to ~3 s) on its summary.
  let publishChain: Promise<void> = Promise.resolve();
  const publishInOrder = (make: () => VoiceEvent[] | Promise<VoiceEvent[]>) => {
    publishChain = publishChain
      .then(async () => voiceOut.publish(await make()))
      .catch((error) => console.warn("orchestrator: voice publish failed", error));
  };
  // Voice is live when a phone router is awake or the Mac's loop was awake at a poll lately; a notice published to
  // neither would be lost, so `voiceNudgeLive` is what lets a nudge count as delivered.
  let lastAwakeMacPoll = 0;
  // Set on every turn event: the resume fires later, from a timer, after the event has gone.
  const voiceResume = createVoiceResume({
    send: async (agentId, text) => {
      if (handles.voice) await handles.voice.agents.ref(agentId).send(text);
    },
  });
  // The helper's ports read Paseo through this stand-in, which always points at the handle the last RPC gave.
  const helperCwd = deps.voice.helperCwd ?? VOICE_HELPER_CWD;
  const helperPorts = paseoVoiceHelperPorts(
    new Proxy({} as NonNullable<typeof handles.helper>, { get: (_target, key) => handles.helper![key as keyof typeof handles.helper] }),
    helperCwd,
  );
  const voiceHelper = createVoiceHelper(helperPorts);
  // A second small agent writes the spoken summary of each long reply; it lives and dies with the interpret helper.
  const replySummary = createReplySummary(helperPorts);
  // Turn ends carry no labels, so the helper is also known by its own folder: a turn that ends just
  // after voice turns off (the id already forgotten) must still stay telemetry only.
  const isHelper = (agent: { id: string; cwd: string }) =>
    agent.id === voiceHelper.agentId() || resolve(agent.cwd) === resolve(helperCwd);
  // One interpret service for the Mac's RPCs and Sulti: it owns the switch, the helper's lifecycle and the fallback.
  const voiceInterpretService = createVoiceInterpret({
    start: async () => {
      await mkdir(helperCwd, { recursive: true });
      // One read per start, so the helper and the summariser always share a provider; anything unreadable or unknown is Claude.
      const state = await voiceSetting.read().catch(() => null);
      const provider = state?.status === "ready" && state.values.provider === "cursor" ? "cursor" : "claude";
      await Promise.all([voiceHelper.start(provider), replySummary.start(provider).catch((error) => console.warn("orchestrator: reply summary start failed", error))]);
    },
    stop: async () => {
      await Promise.all([voiceHelper.stop(), replySummary.stop()]);
    },
    interpret: (req) => voiceHelper.interpret(req),
    agentId: () => voiceHelper.agentId(),
  });
  server.handle(voiceHelperStart, async (_input, { paseo }) => {
    handles.helper = paseo;
    await voiceInterpretService.start();
    return { ok: true };
  });
  server.handle(voiceHelperStop, async (_input, { paseo }) => {
    handles.helper = paseo;
    await voiceInterpretService.stop();
    return { ok: true };
  });
  server.handle(voiceHelperSwitch, (input, { paseo }) => {
    handles.helper = paseo;
    if (input.enabled !== undefined) voiceInterpretService.setEnabled(input.enabled);
    return { enabled: voiceInterpretService.enabled() };
  });
  server.handle(voiceInterpret, (input, { paseo }) => {
    handles.helper = paseo;
    return voiceInterpretService.interpret(input.transcript, { sessionId: input.sessionId, sessions: input.sessions });
  });
  // The Mac's voice target as its last events poll reported it: its replies are said by the Mac's loop, so they get a summary.
  let macTarget: string | null = null;
  // Whether the phone plays lines in the cloned voice (voice.phoneAudio) is read once and kept current.
  const voice = voiceSetting;
  let phoneAudio = false;
  let referenceClip = "";
  // Ignore me: closed until the saved value is known, open if it can't be read (see server/voice/mic-off-gate.ts).
  const micOffGate = createMicOffGate(() => voice.read());
  const syncVoice = (state: Awaited<ReturnType<typeof voice.read>>) => {
    phoneAudio = state.status === "ready" && state.values.phoneAudio;
    referenceClip = state.status === "ready" ? state.values.referenceClip : "";
    micOffGate.sync(state);
  };
  const offVoiceSettings = voice.subscribe(syncVoice);
  void voice.read().then(syncVoice, () => undefined);
  void micOffGate.start();
  // The Speaker: the one voice for the Mac (voice runner, Speak replies, Sulti) and the phone. Its workers start now, so the cloned voice is
  // warm at launch, and stop on cleanup. Until they are up it answers "loading" and the Mac falls back to `say`.
  const speakerPorts = (deps.voice.speakerPorts ?? realSpeakerPorts)(() =>
    resolveReferenceClip(referenceClip, existsSync, deps.voice.defaultReferenceClip ?? DEFAULT_REFERENCE_CLIP),
  );
  const speak = createSpeaker(speakerPorts);
  server.handle(voiceSpeak, (input) => speak(input));
  speakerPorts.start();
  // Spoken replies on the Mac: a switched-on session says the short line (or, in full mode, the whole message) of each completed reply.
  const localVoice = createLocalVoice((deps.voice.localPorts ?? realLocalPorts)(speak));
  const speakReplies = createSpeakReplies({ speak: (text) => localVoice.speak(text), hush: () => localVoice.hush() });
  server.handle(speakRepliesSet, async ({ agentId, mode }) => {
    await speakReplies.set(agentId, mode);
    return { ok: true };
  });
  server.handle(speakRepliesState, () => ({ modes: speakReplies.modes() }));
  // Sulti: a provider whose sessions route what you say (Paseo voice mode) to the target each router picks by voice.
  // Providers get no Paseo handle, so it uses the last one any event or RPC gave.
  const sultiPaseo = () => {
    const paseo = connection.paseo() ?? handles.pipeline ?? handles.voice ?? handles.helper;
    if (!paseo) throw new Error("Paseo isn't ready yet. Try again in a moment.");
    return paseo;
  };
  const liveAgents = async () => {
    const listed = await sultiPaseo().agents.list({ filter: { includeArchived: false }, page: { limit: 200 } });
    return listed.entries.map((entry) => entry.agent).filter((agent) => agent.status !== "closed" && !agent.archivedAt);
  };
  const sulti = createSultiRouter({
    sessions: async () => splitSessions(await liveAgents()),
    // "Status": the same live agents; the line itself is built in shared/voice/voice-status.ts.
    status: liveAgents,
    send: (sessionId, text) => sultiPaseo().agents.ref(sessionId).send(text, { activeTurnBehavior: "steer" }),
    interpreter: voiceInterpretService,
    create: voiceSessionCreator(sultiPaseo),
    // The Sulti session, the default target of a router that has none.
    sulti: async () => ensureSulti(sultiPaseo(), deps.voice.sultiHome),
    // "Where are we": a cheap one-shot over every factory's files, so no manager is woken. Null when there is no factory.
    factoryStatus: async () => {
      const { repo } = await readHarness();
      if (!repo) return null;
      return factoryStatus(factoryRepos(repo), {
        ask: defaultAsk(),
        unavailable: deps.testHooks.askUnavailable ?? (() => askUnavailable()),
        alive: async (id) => !isDead((await sultiPaseo().agents.ref(id).refresh())?.agent),
      });
    },
    // "Good morning, Sulti": weather, the verse, your Jira stories and the priority initiative, one beat at a time.
    brief: createMorningBrief({
      weather: () => fetchWeather(),
      verse: () => loadDailyVerse(),
      stories: () => listMyWorkStories(),
      attention: async (since) => {
        const { repo } = await readHarness();
        return repo ? attentionFor(attentionStories(repo), since) : [];
      },
      boards: async () => {
        const { repo } = await readHarness();
        return repo ? (await loadHarnessBoards([repo], await readHarness())).boards : [];
      },
    }),
  });
  // What each event says to the phone: the router steps it into every router's loop, and the open voice-mode
  // session says (or is owed) the lines. The Mac reads the same events from the hub.
  let sultiConnection: SultiConnection | null = null;
  // The initiative loop publishes through this bridge: the cost-cap notice, and the round 3 nudge, said only while someone is listening.
  voiceOut.bind({
    publish: (events) => {
      for (const event of events) {
        voiceHub.publish(event);
        void sulti
          .event(event)
          .then((byRouter) => Promise.all(Object.entries(byRouter).map(([routerId, lines]) => sultiConnection?.say(routerId, lines))))
          .catch((error) => console.warn("orchestrator: Sulti event failed", error));
      }
    },
    nudgeLive: (sessionId, _line, detail) => {
      if (!voiceNudgeLive(Date.now(), sulti.listening(), lastAwakeMacPoll)) return false;
      voiceOut.publish([{ type: "notice", kind: "roundCap", sessionId, ...(detail ? { detail } : {}) }]);
      return true;
    },
  });
  // The long poll (and brief/status below) leave their Paseo handle too, so the router can list sessions before any
  // turn event arrives.
  server.handle(voiceEvents, async ({ after, target, awake }, { paseo }) => {
    if (awake) lastAwakeMacPoll = Date.now();
    handles.helper = paseo;
    macTarget = target ?? null;
    // The Mac picks this session when it has no target; a Sulti that can't be made leaves the field null, never fails the poll.
    const sultiSession = await ensureSulti(paseo, deps.voice.sultiHome).catch((error) => {
      console.warn("orchestrator: Sulti session unavailable", error);
      return null;
    });
    return { ...(await voiceHub.read(after)), sultiSession, phoneActive: sultiConnection?.isActive(Date.now()) ?? false, voice: sultiConnection?.voiceState(Date.now()) ?? "unknown", settingsUnreadable: micOffGate.unreadable(), settingsChecking: micOffGate.checking() };
  });
  // The dashboard's Sulti strip: the Sulti session's latest reply, and typed text routed to it.
  const strip = createSultiStrip({
    sulti: () => ensureSulti(sultiPaseo(), deps.voice.sultiHome),
    timeline: async (id) =>
      (await sultiPaseo().agents.ref(id).timeline.refetch({ direction: "tail", limit: 200, projection: "projected" })).entries,
    route: sulti.route,
  });
  server.handle(sultiStripRead, async (_input, { paseo }) => {
    handles.helper = paseo;
    return strip.read();
  });
  server.handle(sultiPanelRead, async (_input, { paseo }) => {
    handles.helper = paseo;
    return strip.messages();
  });
  // Panel only: a no-tools Haiku call that never touches the Sulti session or the router.
  const rephrase = createRephrase(deps.voice.rephraseAsk ?? claudeCli(runClaudeWith(CLI_ENV, REPHRASE_TIMEOUT_MS), MODEL));
  server.handle(sultiRephrase, async (input) => ({ text: await rephrase(input) }));
  server.handle(sultiStripSend, async ({ text }, { paseo }) => {
    handles.helper = paseo;
    return strip.send(text);
  });
  // The Mac's "good morning": the same briefing as Sulti, under its own router id so its open briefing is the Mac's.
  server.handle(voiceBrief, async ({ text }, { paseo }) => {
    handles.helper = paseo;
    const briefed = await sulti.brief(MAC_ROUTER, text);
    return briefed && { spoken: briefed.spoken };
  });
  // The Mac's "status": the same line as Sulti says on the phone.
  server.handle(voiceStatus, async ({ text }, { paseo }) => {
    handles.helper = paseo;
    const answered = await sulti.status(MAC_ROUTER, text);
    return answered && { spoken: answered.spoken };
  });
  // Paseo 0.11.0+ only, like the usage source.
  const sultiProvider = createSultiProvider({
    route: sulti.route,
    warm: voiceInterpretService.warm,
    owe: sulti.owe,
    playbackEnded: sulti.playbackEnded,
    phoneAudio: () => phoneAudio,
    // voice.micOff: what Paseo voice mode heard is dropped before the router; the Mac shows what got through.
    muted: () => micOffGate.muted(),
    heard: (_routerId, text) => voiceHub.publish({ type: "heard", text }),
    // On the Mac Sulti speaks through the same Speaker; false (an empty line, or a Speaker still loading) lets Paseo's `speak` take it.
    localSpeak: async (text) => (text.trim() ? (await localVoice.speak(text)) !== "unavailable" : false),
  });
  server.registerProvider?.({
    ...sultiProvider,
    async connect(...args) {
      const connection = (await sultiProvider.connect(...args)) as SultiConnection;
      sultiConnection = connection;
      return connection;
    },
  });
  return {
    isHelper,
    // The resume for a finished turn (it waits for a quiet moment, then nudges the agent).
    onTurnEnded: (event: Parameters<typeof voiceResume.onTurnEnded>[0]) => voiceResume.onTurnEnded(event),
    // Speak the reply on one device only and publish the turn's events in order (see the comments inside).
    routeTurnEnded(event: TurnEnd) {
      // A session set to speak replies is heard on one device only. Phone active with voice.phoneAudio on: its reply goes through the
      // router as a watched reply (a `voice-line`), and the Mac stays quiet. Otherwise the Speaker plays it on the Mac and its reply is
      // kept from the Mac and Sulti, so it is never said twice.
      // A reply is never heard nowhere: if every phone loop is asleep it would drop the watched reply, so the Mac plays it instead.
      const picked = speakRoute({
        pill: speakReplies.has(event.agent.id),
        phoneActive: sultiConnection?.isActive(Date.now()) ?? false,
        phoneAudio,
      });
      const route = picked === "phone" && !sulti.listening() ? "mac" : picked;
      if (route !== "phone") speakReplies.onTurnEnded(event);
      const events = turnEvents(event, { watched: route === "phone" }).filter((e) => !(e.type === "reply" && route === "mac"));
      // Only a reply a loop will say gets a summary: watched, or from a phone router's or the Mac's target (a Mac-route reply is filtered above). Off or late, it goes without.
      publishInOrder(async () =>
        Promise.all(
          events.map(async (e) => {
            if (e.type !== "reply" || !(e.watched || sulti.speaks(e.sessionId) || e.sessionId === macTarget) || !voiceInterpretService.enabled()) return e;
            const summary = await replySummary.summarize(e.text).catch(() => null);
            return summary ? { ...e, summary } : e;
          }),
        ),
      );
    },
    onTurnStarted(agentId: string) {
      voiceResume.onTurnStarted(agentId);
      speakReplies.onTurnStarted(agentId);
    },
    publishInOrder,
    stop() {
      offVoiceSettings();
      micOffGate.stop();
      voiceResume.stop();
      speakerPorts.stop();
      void voiceInterpretService.stop().catch((error) => console.warn("orchestrator: voice helper stop failed", error));
    },
  };
}
