import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createCompatScorer } from "../compat-score";
import { gateAct } from "../../shared/gates";
import { PLUGIN_ACTIONS, controlAct, controlBadge } from "../../shared/control-room";
import { contextAct } from "../../shared/context";
import { createGateActions, loopGatePort } from "../gate-actions";
import { paseoLoopHost } from "../loop-host-paseo";
import { readRegistry, initiativeLoopsFile } from "../initiative-loop";
import { initiativesDir, dirsIn } from "../harness-layout";
import { githubUrl } from "../harness-board";
import { coverageView } from "../coverage-reader";
import { createRerunRegistry } from "../coverage-rerun";
import { serveCoverage, startRerun } from "../coverage-snapshot";
import { startConsoleServer, type ConsoleServer } from "../console-server";
import { boardSignature, buildBoard, withLive } from "../control-room-board";
import { controlRoomFile as defaultControlRoomFile, loadControlRoomState, PREFERRED_PORT } from "../control-room-state";
import { withBoardSettings, withControlRoomSettings } from "../control-room-wiring";
import { findPluginDir, pluginWebDir } from "../plugin-dir";
import { installedPluginDir } from "../kit-source";
import { gitOrigin, liveRepos, liveStatus, normalizeRemote, pluginPort, pluginStamp, readLoadedRevision, storyLive, type PluginLoad } from "../plugin-live";
import { mergeNumstat, resolveLanded, worktreeNumstat } from "../landed";
import { resolveAgentLog, resolveStory } from "../story-view";
import { ACTIVITY_FILE, NOT_CONNECTED, dispatch, pluginOnlyContext, type CompatPort, type RerunPort } from "../control-actions";
import { buildRepoPicker, createRepoResolver, type PickerAgent } from "../repo-picker";
import { startInitiativeArchitect } from "../harness-architect";
import type { RepoPicker } from "../../shared/control-room";
import { activityFile, readActivity } from "../activity-log";
import { inHoldWindow } from "../usage-limit";
import { readTelemetry } from "../context-telemetry";
import { readFactory, sliceStories, storyKey } from "../factory/layout";
import { runnableSlices } from "../../shared/factory";
import type { RpcDeps } from "./deps";

// The Control Room: the context and gate actions, the hold window, the repos it lists, the plugin's live and landed
// status, the board, the rerun registry and the loopback console server. Returns `stop`, which index.server.ts's cleanup calls.
export function registerControlRoom(server: PluginServerContext, deps: RpcDeps) {
  const { connection, contextWatch, initiativeLoop, readHarness, readLoopConfig, readLoopSetting, readCost } = deps;
  server.handle(contextAct, (input, { paseo }) => {
    connection.rememberPaseo(paseo);
    return contextWatch.act(input);
  });
  server.handle(gateAct, (input, { paseo }) => {
    // Restart goes through the context watch's fresh adapter, which uses this handle.
    connection.rememberPaseo(paseo);
    return createGateActions(loopGatePort(initiativeLoop, paseo, contextWatch)).act(input);
  });
  // Whether the loop's hold window is on now, read per action so a settings change counts.
  const holdWindowNow = async () => {
    const config = await readLoopConfig();
    return inHoldWindow(config.holdFrom, config.holdUntil, new Date());
  };
  // The hold window for the board: its label and whether it is on now; null when none is set.
  const holdWindowView = async () => {
    const config = await readLoopConfig();
    if (config.holdFrom === null || config.holdUntil === null || config.holdFrom === config.holdUntil) return null;
    const hour = (h: number) => `${h % 12 || 12} ${h < 12 ? "am" : "pm"}`;
    return {
      label: `${hour(config.holdFrom)} to ${hour(config.holdUntil)}`,
      active: inHoldWindow(config.holdFrom, config.holdUntil, new Date()),
    };
  };
  const roomFile = deps.controlRoom.roomFile ?? defaultControlRoomFile();
  // The Rerun tests action's port: one run per checkout, through the registry the coverage route also reads.
  const rerunPort: RerunPort = { start: async (r) => startRerun({ repos: await controlRepos(), registry: rerunRegistry, ...r }) };
  server.handle(controlAct, async (input, { paseo }) => {
    connection.rememberPaseo(paseo);
    return dispatch(
      input,
      withControlRoomSettings(
        {
          port: loopGatePort(initiativeLoop, paseo, contextWatch),
          loop: initiativeLoop,
          stateFile: roomFile,
          parallelSetting: async () => (await readLoopSetting()).parallel,
          loopHost: paseoLoopHost(paseo),
          connected: connection.connected,
          activityFile: deps.controlRoom.activityFile,
          listedRepos: controlRepos,
          holdWindow: await holdWindowNow(),
          rerun: rerunPort,
        },
        roomFile,
      ),
    );
  });
  // The Control Room: one loopback server, started the first time the badge asks, stopped by the cleanup below.
  let projectRoots: { at: number; roots: string[] } | null = null;
  let lastBoard: { signature: string; board: Awaited<ReturnType<typeof buildBoard>> } | null = null;
  // Every repo the Control Room knows: Paseo's projects, the registry and the harness repo, initiatives or not.
  const allRepos = async () => {
    if (deps.controlRoom.repos) return deps.controlRoom.repos();
    const roots = new Set<string>(readRegistry(deps.controlRoom.initiativeLoopsFile ?? initiativeLoopsFile()));
    const { repo } = await readHarness();
    if (repo) roots.add(repo);
    // Paseo's project roots change rarely: ask at most once every 30 s, like the connection probe.
    if (await connection.connected()) {
      if (!projectRoots || Date.now() - projectRoots.at > 30_000) {
        try {
          const listed = (await connection.paseo()?.projects.list()) as { projects?: { projectRootPath: string }[] } | undefined;
          projectRoots = { at: Date.now(), roots: (listed?.projects ?? []).map((project) => project.projectRootPath) };
        } catch {
          // The registry and the harness repo still list.
        }
      }
      for (const root of projectRoots?.roots ?? []) roots.add(root);
    }
    return [...roots];
  };
  // The repos whose initiatives the board, coverage, landed and story reads walk.
  const controlRepos = async () => {
    if (deps.controlRoom.repos) return deps.controlRoom.repos();
    return (await allRepos()).filter((root) => existsSync(initiativesDir(root)));
  };
  // The repo dropdown: Paseo's open agents are asked at most every 15 s; each agent cwd's repo is cached by the resolver.
  let heldAgents: { at: number; agents: PickerAgent[] } | null = null;
  const resolveRepo = createRepoResolver();
  // Agent-compatibility scores, one file per repo: the board reads them, the Re-check button rescores a listed repo.
  const scorer = createCompatScorer({ dir: deps.controlRoom.compat?.dir ?? join(homedir(), ".orchestrator", "compat"), run: deps.controlRoom.compat?.run });
  const compatPort: CompatPort = {
    recheck: async (repo) => {
      if (!(await allRepos()).includes(repo)) return { ok: false, reason: "That repo is not listed in the Control Room." };
      return scorer.recheck(repo);
    },
  };
  const repoPicker = async (): Promise<RepoPicker | undefined> => {
    try {
      let agents: PickerAgent[] = [];
      if (await connection.connected()) {
        if (!heldAgents || Date.now() - heldAgents.at > 15_000) {
          try {
            const listed = await connection.paseo()?.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } });
            heldAgents = { at: Date.now(), agents: (listed?.entries ?? []).map((entry) => entry.agent) };
          } catch {
            // The dropdown still lists every repo, none marked active.
          }
        }
        agents = heldAgents?.agents ?? [];
      }
      const { repo } = await readHarness();
      return await buildRepoPicker({ roots: await allRepos(), agents, resolveRepo, current: repo || null, compat: scorer.view });
    } catch {
      return undefined;
    }
  };
  // The plugin checkout and the revision it was at when this process loaded, read once at load. Never throws.
  const pluginLoad: Promise<PluginLoad> = (async () => {
    const dir = findPluginDir(typeof __dirname === "string" ? __dirname : process.cwd()) ?? installedPluginDir();
    if (!dir) return { dir: "", loaded: null, reason: "no plugin folder was found" };
    const read = await readLoadedRevision(dir);
    return "reason" in read ? { dir, loaded: null, reason: read.reason } : { dir, loaded: read.loaded };
  })().catch((error): PluginLoad => ({ dir: "", loaded: null, reason: String(error) }));
  // Board polling asks often; git runs again only when the checkout's HEAD or FETCH_HEAD or a story file changed.
  let heldLive: { stamp: string; value: Promise<Awaited<ReturnType<typeof liveStatus>>> } | null = null;
  const pluginLive = async () => {
    const plugin = await pluginLoad;
    const repos = await controlRepos();
    const stamp = `${plugin.dir ? await pluginStamp(plugin.dir) : "none"}|${boardSignature(repos, true)}`;
    if (heldLive?.stamp === stamp) return heldLive.value;
    const value = (async () => {
      try {
        return await liveStatus({ plugin, repos: await liveRepos(repos, gitOrigin) });
      } catch (error) {
        return await liveStatus({ plugin: { ...plugin, loaded: null, reason: String(error) }, repos: [] });
      }
    })();
    heldLive = { stamp, value };
    return value;
  };
  // A pull or fetch drops the held status.
  const pluginPortFor = pluginPort({ load: () => pluginLoad, live: pluginLive, changed: () => { heldLive = null; } });
  // Live for a merge commit, only for a repo whose origin is the plugin's own; no merge commit or no plugin
  // match is unknown, never guessed. Origins are cached for a minute, so a Landed read runs git once per repo.
  const originCache = new Map<string, { at: number; origin: Promise<string | null> }>();
  const originOf = (dir: string) => {
    const hit = originCache.get(dir);
    if (hit && Date.now() - hit.at < 60_000) return hit.origin;
    const origin = gitOrigin(dir);
    originCache.set(dir, { at: Date.now(), origin });
    return origin;
  };
  const commitLive = async (repo: string, commit: string | null): Promise<"live" | "not-live" | "unknown"> => {
    const plugin = await pluginLoad;
    if (!commit || !plugin.dir || !plugin.loaded) return "unknown";
    const [mine, theirs] = await Promise.all([originOf(plugin.dir), originOf(repo)]);
    if (!mine || !theirs || normalizeRemote(mine) !== normalizeRemote(theirs)) return "unknown";
    return (await storyLive(plugin.dir, plugin.loaded, commit)).state;
  };
  const controlBoard = async () => {
    const base = await baseBoard();
    const [live, picker] = await Promise.all([pluginLive(), repoPicker()]);
    return { ...withLive(base, live), ...(picker ? { picker } : {}) };
  };
  const baseBoard = async () => {
    const repos = await controlRepos();
    const connected = await connection.connected();
    // Rebuild only when a story, phase or worktree file, the connection or the minute changed.
    // The parallel override and the setting change the loop view without touching a story file.
    const controlState = loadControlRoomState(roomFile);
    const parallelSetting = (await readLoopSetting()).parallel;
    const signature = `${boardSignature(repos, connected)}|${parallelSetting}|${controlState.parallel}`;
    if (lastBoard?.signature === signature) return withBoardSettings(lastBoard.board, roomFile);
    const { repo } = await readHarness();
    const factory = repo ? readFactory(repo) : null;
    const { named, external: outside } = factory && repo ? sliceStories(factory, repo) : { named: new Set<string>(), external: new Set<string>() };
    const listed = new Set((factory ? runnableSlices(factory) : []).filter((slice) => slice.state.story).map((slice) => storyKey(slice.state.story, repo)));
    const repoUrls: Record<string, string> = {};
    for (const root of repos) repoUrls[root] = await githubUrl(root);
    const board = buildBoard({
      repos,
      connected,
      repoUrls,
      rows: await readTelemetry(),
      baseCap: await readCost.cap(),
      adopted: (path) => named.has(storyKey(path)),
      external: (path) => outside.has(storyKey(path)),
      listed: (path) => listed.has(storyKey(path)),
      factory,
      holdWindow: await holdWindowView(),
      parallelSetting,
      parallelOverride: controlState.parallel,
      autoConfirm: controlState.autoConfirm,
      now: new Date(),
    });
    lastBoard = { signature, board };
    return withBoardSettings(board, roomFile);
  };
  // One background `testorch test` run per checkout, started by the Rerun tests button.
  const rerunRegistry = createRerunRegistry({ spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, stdio: ["ignore", "ignore", "pipe"], shell: process.platform === "win32", windowsHide: true }) });
  const targets = deps.controlRoom.targets;
  let consoleServer: Promise<ConsoleServer> | null = null;
  const ensureConsoleServer = () => {
    consoleServer ??= startConsoleServer({
      port: deps.controlRoom.port ?? PREFERRED_PORT,
      stateFile: roomFile,
      // Paseo's CJS bundle has __dirname; the ES-module test run starts from the repo folder.
      webDir: pluginWebDir(typeof __dirname === "string" ? __dirname : process.cwd()),
      board: controlBoard,
      live: pluginLive,
      coverage: async (route, params) =>
        serveCoverage({ repos: await controlRepos(), route, params, registry: rerunRegistry }),
      // Only a listed repo is read, like api/landed: any other repo answers 404.
      targets: targets && (async (repo) => ((await controlRepos()).includes(repo) ? targets(repo) : null)),
      landed: async (params) =>
        resolveLanded({
          repos: await controlRepos(),
          repo: params.repo,
          initiative: params.initiative,
          phase: params.phase,
          q: params.q,
          // Live only for a repo whose origin is the plugin's own; no merge commit or no plugin match is unknown, never guessed.
          liveOf: commitLive,
        }),
      story: async (params) => {
        const repos = await controlRepos();
        const { id } = params;
        const needsYou = (await controlBoard()).needsYou;
        return resolveStory({
          repos,
          repo: params.repo,
          initiative: params.initiative,
          id,
          numstat: mergeNumstat,
          worktreeNumstat,
          // An open story with no snapshot yet shows its worktree's coverage on the file rows.
          liveCoverage: async (checkout, base) => (await coverageView({ checkout, base, source: "worktree" })).files,
          // Live only for a repo whose origin is the plugin's own; no merge commit or no plugin match is unknown, never guessed.
          live: commitLive,
          // The story's own lines from its initiative's activity file; resolveStory only reads this once repo, initiative and id are plain and listed.
          activity: () => readActivity([activityFile(join(initiativesDir(params.repo), params.initiative))], {}).filter((e) => e.story === id),
          card: (ref) => needsYou.find((c) => c.story?.repo === ref.repo && c.story.initiative === ref.initiative && c.story.storyId === ref.storyId) ?? null,
          telemetry: async (initiative, story) => (await readTelemetry()).filter((r) => (r.event === "step.end" || r.event === "turn" || r.event === "turn.stopped") && r.initiative === initiative && r.story === story),
        });
      },
      agentLog: async (params) => {
        const paseo = connection.paseo();
        return resolveAgentLog({
          repos: await controlRepos(),
          repo: params.repo,
          initiative: params.initiative,
          story: params.story,
          tail: paseo && (await connection.connected()) ?(agent, options) => paseoLoopHost(paseo).timelineTail(agent, options) : null,
        });
      },
      // Plan an initiative, from the empty-repo view: the same architecture step a new phase starts.
      planInitiative: async (input) => {
        const paseo = connection.paseo();
        if (!paseo || !(await connection.connected())) return { ok: false, error: NOT_CONNECTED, epic: null, agentId: null };
        return startInitiativeArchitect(paseo, input, await allRepos(), (repo) => deps.readLoopStepAgentConfig(paseo, repo, "plan"));
      },
      activity: async ({ who, limit }) => {
        // Every listed repo's initiative files plus the global file that holds H1-era and unlisted-repo lines.
        const files = [deps.controlRoom.activityFile ?? ACTIVITY_FILE];
        for (const repo of await controlRepos()) for (const slug of dirsIn(initiativesDir(repo))) files.push(activityFile(join(initiativesDir(repo), slug)));
        return readActivity(files, { who, limit });
      },
      act: async (input) => {
        // The server only starts from a handler that remembered a handle, so this is a guard.
        const paseo = connection.paseo();
        // The plugin actions are git only, so they run without Paseo.
        const action = (input as { action?: unknown } | null)?.action;
        if (typeof action === "string" && (PLUGIN_ACTIONS as readonly string[]).includes(action)) {
          return dispatch(
            input,
            pluginOnlyContext({
              plugin: pluginPortFor,
              rerun: rerunPort,
              compat: compatPort,
              connected: connection.connected,
              activityFile: deps.controlRoom.activityFile,
            }),
          );
        }
        if (!paseo) return { ok: false, error: "Not connected — open the Control Room from Paseo", state: null, agentId: null, undo: null, confirm: null };
        return dispatch(
          input,
          withControlRoomSettings(
            {
              port: loopGatePort(initiativeLoop, paseo, contextWatch),
              loop: initiativeLoop,
              stateFile: roomFile,
              parallelSetting: async () => (await readLoopSetting()).parallel,
              loopHost: paseoLoopHost(paseo),
              connected: connection.connected,
              activityFile: deps.controlRoom.activityFile,
              listedRepos: controlRepos,
              holdWindow: await holdWindowNow(),
            },
            roomFile,
          ),
        );
      },
    });
    consoleServer.catch(() => {
      consoleServer = null;
    });
    return consoleServer;
  };
  const stopConsoleServer = () => {
    const starting = consoleServer;
    consoleServer = null;
    void starting?.then((started) => started.stop()).catch(() => undefined);
  };
  server.handle(controlBadge, async (_input, { paseo }) => {
    connection.rememberPaseo(paseo);
    const [started, board] = await Promise.all([ensureConsoleServer(), controlBoard()]);
    return { url: started.url, needsYou: board.needsYou.length, running: board.running.length, connected: board.connected };
  });
  return { stop: stopConsoleServer };
}
