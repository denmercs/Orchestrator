import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { loadStepConfig } from "../agent-runner";
import { askUnavailable } from "../ask";
import { claudeCli, CLI_ENV, runClaudeWith } from "../claude-cli";
import { MODEL } from "../corrections";
import { createMemoryReplay, DEFAULT_COST_CAP_USD } from "../memory-replay";
import { MEMORY_ARMS } from "../replay";
import { must } from "../../shared/must";
import { readArms, readCorpus, readCostCap, readExperiment, readRunName, realReplayPorts, replayAgentConfig } from "../replay-start";
import { createRephrase, REPHRASE_TIMEOUT_MS } from "../rephrase";
import { type Notify, SlackDrawerPoller } from "../slack-drawer-poller";
import { readHoldout } from "../holdout";
import { readLearningReport } from "../learning-report";
import { repoSource } from "../factory-memory";
import { fileSource } from "../repo-targets";
import { readVetoList, utcToday, vetoCorrection } from "../veto-list";
import { holdoutRpc } from "../../shared/holdout";
import { learningReportRpc } from "../../shared/learning-report";
import { startMemoryReplay } from "../../shared/replay-rpc";
import { rephraseText } from "../../shared/rephrase";
import { dismissSlackItem, getSlackDrawer, refreshSlackDrawer } from "../../shared/slack-drawer";
import { vetoCorrectionRpc, vetoListRpc } from "../../shared/veto-list";
import type { RpcDeps } from "./deps";

export function registerSlackAndMemory(server: PluginServerContext, deps: RpcDeps) {
  const { handles, connection, readLoopSetting, readRunnerProfileId, testHooks } = deps;
  // The repo the running replay belongs to, so its Review follows that repo's agent-memory `models` setting.
  let replayRoot: string | null = null;
  const memoryReplay =
    testHooks.replay ??
    createMemoryReplay(
      realReplayPorts(
        () => handles.replay,
        (paseo) =>
          // The replayed Review runs on the Review step's default model, or Claude when agent-memory sets `models: claude`.
          replayAgentConfig(replayRoot, async () => loadStepConfig(paseo, await readLoopSetting(), "review", await readRunnerProfileId())),
      ),
    );
  let replaying = false;
  // The ⌘K RPC and the start file both start the replay here, so they make the same checks.
  const startReplay = async (input: RpcInput<typeof startMemoryReplay>, paseo: PluginHandlerContext["paseo"]) => {
    handles.replay = paseo;
    connection.rememberPaseo(paseo);
    if (replaying || memoryReplay.pendingAgents().length > 0) throw new Error("A memory replay is already running.");
    const corpus = readCorpus(input.root, input.controls);
    // The judge runs on the one-shot model (server/ask.ts); without one, every round would come back with no verdict.
    const unavailable = await (testHooks.askUnavailable ?? (() => askUnavailable()))();
    if (unavailable) throw new Error(`The replay judge can't run: ${unavailable} Then start the replay again.`);
    const costCap = input.costCap ?? readCostCap(input.root) ?? DEFAULT_COST_CAP_USD;
    // An experiment's arms and run name win over the arms file and the run-name file.
    const experiment = readExperiment(input.root);
    const arms = experiment?.arms ?? readArms(input.root)?.map((name) => must(MEMORY_ARMS.find((a) => a.name === name), `arm ${name}`));
    const run = experiment?.name ?? readRunName(input.root);
    const runDir = join(input.root, ".harness", "replay", run);
    replaying = true;
    replayRoot = input.root;
    void memoryReplay
      .replay(corpus, { run, root: input.root, runDir, costCap, arms, ...(experiment ? { experiment } : {}), ...(input.lostRounds ? { lostRounds: true } : {}) })
      .catch((error) => console.warn("orchestrator: memory replay failed", error))
      .finally(() => {
        replaying = false;
      });
    return { run, rounds: corpus.length, costCap, runDir };
  };
  // Slack drawer: polling starts on the first request, so it costs nothing until the drawer is opened.
  // Host notifications arrived in Paseo 0.19; older hosts simply get none.
  const hostNotify = (server as { notifications?: Notify }).notifications;
  const slackDrawer = new SlackDrawerPoller({ notify: hostNotify, ...testHooks.slackDrawer });
  server.handle(getSlackDrawer, async () => {
    await slackDrawer.ensureStarted();
    return slackDrawer.digest();
  });
  server.handle(refreshSlackDrawer, async () => {
    await slackDrawer.ensureStarted();
    return slackDrawer.refresh();
  });
  server.handle(dismissSlackItem, async ({ key }) => {
    await slackDrawer.ensureStarted();
    return slackDrawer.dismiss(key);
  });
  // Tighten for a Slack reply draft: a no-tools Haiku call, so it can never post to Slack.
  const rephrase = createRephrase(testHooks.rephraseAsk ?? claudeCli(runClaudeWith(CLI_ENV, REPHRASE_TIMEOUT_MS), MODEL));
  server.handle(rephraseText, async (input) => ({ text: await rephrase(input) }));
  // The weekly veto list: reads and writes correction notes under each repo's `.harness/memory/`, dated by the UTC day, like capture's stamps.
  server.handle(vetoListRpc, ({ repos }) => ({ items: readVetoList(repos, utcToday()) }));
  server.handle(vetoCorrectionRpc, ({ repo, id }) => vetoCorrection(repo, id, utcToday()));
  // The memory-vs-holdout comparison: read-only, from each repo's merged stories and the telemetry file.
  server.handle(holdoutRpc, ({ repos }) => readHoldout(repos, fileSource()));
  // The learning report: read-only, one per repo, from its tuning, telemetry, memory and veto files.
  server.handle(learningReportRpc, async ({ repos }) => ({
    repos: await Promise.all(repos.map(async (repo) => ({ repo, ...(await readLearningReport(repo, null, repoSource(), utcToday())) }))),
  }));
  server.handle(startMemoryReplay, (input, { paseo }) => startReplay(input, paseo));
  return { startReplay, memoryReplay, stop: () => slackDrawer.stop() };
}
