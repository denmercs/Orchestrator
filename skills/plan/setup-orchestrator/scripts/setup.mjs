// Wires a repo for the Orchestrator: kit links, MCP entry, model profiles, starter pipeline, optional tools.
//   node setup.mjs [--repo D] [--host claude|cursor|both] [--profile phase=profile]... [--kit D] [--home D]
// Never prompts: the agent asks the human (see SKILL.md) and passes the answers as flags.
// Prints one line per step: done, unchanged, skipped <why> or missing <what>.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepare as prepareCheckout, resolveCheckout } from "./testorch-mcp-launcher.mjs";

// Mirrors DEFAULT_UI_GLOBS in shared/runtime-evidence.ts (a test keeps them equal; this file stays self-contained).
const UI_GLOBS = [
  "**/*.{tsx,jsx,css,scss,html,vue,svelte}",
  "**/*.{ios,android,native}.{js,jsx,ts,tsx}",
  "ios/**/*.{storyboard,xib}",
  "ios/**/*.xcassets/**",
  "android/app/src/main/res/**",
];

// <kit>/skills/plan/setup-orchestrator/scripts/setup.mjs -> <kit>, following symlinks from a linked skill.
const KIT_DEFAULT = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "..", "..", "..");
const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const PIPELINE_FILE = join(".orchestrator", "pipeline.json");

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function depsOf(repo) {
  const pkg = readJson(join(repo, "package.json")) ?? {};
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
}

function pickRules(deps) {
  const rules = [];
  if (deps.has("typescript")) rules.push("typescript-ai-rules");
  if (deps.has("react")) rules.push("react-patterns", "frontend-engineering", "frontend-testing");
  if (["express", "fastify", "koa", "hono", "@nestjs/core"].some((d) => deps.has(d))) rules.push("backend-engineering");
  return rules;
}

const PHASES = ["plan", "implement", "review", "done"];

// Turns ["plan=opus-high"] into { plan: "opus-high" }. The factory manager's model lives in manager.md, never here,
// and Sonnet is never a manager model (mirrors bannedManagerModel in server/factory-manager.ts).
function parseProfiles(raw) {
  const profiles = {};
  for (const item of raw ?? []) {
    const at = item.indexOf("=");
    const phase = item.slice(0, at).trim();
    const value = item.slice(at + 1).trim();
    if (at < 1 || !value) return { error: `--profile needs <phase>=<profile>, got "${item}"` };
    if (phase === "manager") return { error: "refusing a manager profile: the factory manager model lives in manager.md, and is never Sonnet" };
    if (!PHASES.includes(phase)) return { error: `unknown phase "${phase}", use one of: plan, implement, review, done` };
    profiles[phase] = value;
  }
  return { profiles };
}

function modelsStep(ctx) {
  const entries = Object.entries(ctx.profiles);
  if (!entries.length) return { status: "unchanged", text: "no --profile given, phases keep the host's models" };
  if (!existsSync(join(ctx.repo, PIPELINE_FILE))) return { status: "done", text: `wrote ${entries.map(([p, v]) => `${p}=${v}`).join(", ")} into the starter ${PIPELINE_FILE}` };
  const have = readJson(join(ctx.repo, PIPELINE_FILE))?.phases ?? {};
  const todo = entries.filter(([p, v]) => have[p]?.profile !== v);
  if (!todo.length) return { status: "unchanged", text: `${PIPELINE_FILE} already has these profiles` };
  const lines = todo.map(([p, v]) => `phases.${p}.profile = "${v}"`).join("; ");
  return { status: "skipped", text: `${PIPELINE_FILE} exists and is never edited, add by hand: ${lines}` };
}

// The commands a repo's Verify runs, from its package.json scripts: test, then typecheck, then lint. Null when there is
// no usable test script. testorch ({ launcher, kit? }) swaps the test command for the testorch CLI when the repo has Vitest or Jest.
function verifyCommands(repo, testorch) {
  const scripts = readJson(join(repo, "package.json"))?.scripts ?? {};
  const pm = existsSync(join(repo, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(repo, "yarn.lock")) ? "yarn" : "npm";
  const run = (name) => (pm === "npm" ? `npm run ${name}` : `${pm} ${name}`);
  if (typeof scripts.test !== "string" || /no test specified/.test(scripts.test)) return null;
  const deps = depsOf(repo);
  const unit = testorch && (deps.has("vitest") || deps.has("jest"));
  const commands = [unit ? `node "${testorch.launcher}" --cli test${testorch.kit ? ` --kit "${testorch.kit}"` : ""}` : `${pm} test`];
  if (scripts.typecheck) commands.push(run("typecheck"));
  if (scripts.lint) commands.push(run("lint"));
  return commands;
}

function pipelineStep(ctx) {
  const file = join(ctx.repo, PIPELINE_FILE);
  if (existsSync(file)) return { status: "unchanged", text: `${PIPELINE_FILE} exists, left alone` };
  const starter = { rules: pickRules(depsOf(ctx.repo)), testingSkill: true, uiGlobs: [...UI_GLOBS] };
  const commands = verifyCommands(ctx.repo, ctx.testorch);
  if (commands) starter.verify = { commands };
  ctx.verifyWritten = Boolean(commands);
  if (Object.keys(ctx.profiles).length) starter.phases = Object.fromEntries(Object.entries(ctx.profiles).map(([phase, profile]) => [phase, { profile }]));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(starter, null, 2)}\n`);
  return { status: "done", text: `wrote starter ${PIPELINE_FILE}` };
}

function verifyStep(ctx) {
  if (ctx.verifyWritten) return { status: "done", text: `wrote verify.commands into the starter ${PIPELINE_FILE}` };
  const commands = verifyCommands(ctx.repo, ctx.testorch);
  if (!commands) return { status: "missing", text: "no test script in package.json, add a `test` script so Verify has a command to run" };
  if (readJson(join(ctx.repo, PIPELINE_FILE))?.verify) return { status: "unchanged", text: `${PIPELINE_FILE} already has a verify block` };
  return { status: "skipped", text: `${PIPELINE_FILE} exists and is never edited, add by hand: "verify": { "commands": ${JSON.stringify(commands)} }` };
}

const MCP_FILES = { claude: ".mcp.json", cursor: join(".cursor", "mcp.json") };
const SERVER = "test-orchestrator";
const HOST_HINT = "rerun with --host claude|cursor|both";

function detectHost(host, env) {
  if (host) return host === "both" ? ["claude", "cursor"] : [host];
  // Claude Code sets CLAUDECODE itself; Cursor's variables leak into its integrated terminal, so Claude Code wins.
  if (env.CLAUDECODE === "1") return ["claude"];
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return ["cursor"];
  return [];
}

// --kit, then the installed plugin checkout (config.json or the newest install, as the launcher resolves it), then the
// checkout this script sits in. selfKit null turns that last one off. Returns null when none is found.
export function findKit(opts, env = process.env, selfKit = KIT_DEFAULT) {
  if (opts.kit) return resolve(opts.kit);
  const installed = resolveCheckout({ argv: [], env });
  if (installed) return installed;
  // A copied skill sits inside the target repo, which is no kit: only a checkout holding the kit counts.
  const self = selfKit ? resolve(selfKit) : null;
  return self && existsSync(join(self, "skills")) && existsSync(join(self, "test-orchestrator", "mcp.ts")) ? self : null;
}

// Copies the launcher to <home>/.orchestrator/testorch-mcp.mjs, a path setup owns, only when its bytes differ.
function installLauncher(home) {
  const source = join(SCRIPTS, "testorch-mcp-launcher.mjs");
  const target = join(home, ".orchestrator", "testorch-mcp.mjs");
  if (existsSync(target) && readFileSync(target).equals(readFileSync(source))) return { target, changed: false };
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  return { target, changed: true };
}

async function mcpStep(ctx) {
  if (ctx.host && !["claude", "cursor", "both"].includes(ctx.host)) return { status: "skipped", text: `unknown host "${ctx.host}", ${HOST_HINT}` };
  const hosts = detectHost(ctx.host, ctx.deps.env ?? process.env);
  if (!hosts.length) return { status: "skipped", text: `host unknown, ${HOST_HINT}` };
  const mcpScript = join(ctx.kit, "test-orchestrator", "mcp.ts");
  if (!existsSync(mcpScript)) return { status: "skipped", text: `no test-orchestrator/mcp.ts under ${ctx.kit}, pass --kit <Orchestrator checkout>` };
  // The installed plugin has no node_modules and no dist/: build it now, so the first MCP start is fast.
  await (ctx.deps.prepare ?? ((kit) => prepareCheckout(kit, { warn: console.error })))(ctx.kit);
  const launcher = installLauncher(ctx.home ?? ctx.deps.home ?? homedir());
  // Without --kit the launcher resolves the installed checkout itself on every start; with it, it is pinned.
  const entry = { command: "node", args: [launcher.target, ...(ctx.pinned ? ["--kit", ctx.kit] : [])] };
  const registered = { launcher: launcher.target, ...(ctx.pinned ? { kit: ctx.kit } : {}) };
  const notes = launcher.changed ? [`installed ${launcher.target}`] : [];
  let status = launcher.changed ? "done" : "unchanged";
  for (const host of hosts) {
    const rel = MCP_FILES[host];
    const file = join(ctx.repo, rel);
    let json = {};
    if (existsSync(file)) {
      json = readJson(file);
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        notes.push(`${rel} is not valid JSON, left untouched`);
        status = "skipped";
        continue;
      }
    }
    if (json.mcpServers?.[SERVER]) {
      notes.push(`${rel} already has ${SERVER}`);
      // Only an entry that runs this launcher counts as registered; any other value is left alone and not used.
      if (json.mcpServers[SERVER].args?.includes(launcher.target)) ctx.testorch = registered;
      continue;
    }
    json.mcpServers = { ...json.mcpServers, [SERVER]: entry };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
    notes.push(`added ${SERVER} to ${rel}`);
    ctx.testorch = registered;
    if (status === "unchanged") status = "done";
  }
  return { status, text: notes.join("; ") };
}

// Runs link-kit.mjs from the kit (it does the linking; this only reports). Lines that say linked or removed stale are changes.
async function kitStep(ctx) {
  let link = ctx.deps.link;
  if (!link) {
    const script = join(ctx.kit, "scripts", "link-kit.mjs");
    if (!existsSync(script)) return { status: "skipped", text: `no scripts/link-kit.mjs under ${ctx.kit}, pass --kit <Orchestrator checkout>` };
    link = (await import(pathToFileURL(script).href)).run;
  }
  const out = [];
  const argv = ["--kit", ctx.kit, ...(ctx.home ? ["--home", ctx.home] : [])];
  try {
    link(argv, { log: (line) => out.push(line) });
  } catch (error) {
    return { status: "skipped", text: `link-kit failed: ${error.message}` };
  }
  const changed = out.filter((l) => /^(linked|removed stale) /.test(l)).length;
  return changed ? { status: "done", text: `${changed} link(s) changed` } : { status: "unchanged", text: "kit links already in place" };
}

function onPath(name) {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) for (const ext of exts) if (existsSync(join(dir, name + ext))) return join(dir, name + ext);
  return null;
}

// Optional verification tools. Installs nothing; a missing one only prints what it is for and how to get it.
function toolsStep(ctx) {
  const deps = depsOf(ctx.repo);
  const which = ctx.deps.which ?? onPath;
  const mcpFiles = Object.values(MCP_FILES).map((rel) => readJson(join(ctx.repo, rel)));
  const hasDevtools = mcpFiles.some((json) => Object.keys(json?.mcpServers ?? {}).some((name) => /chrome-devtools/i.test(name)));
  const hasPlaywright = deps.has("playwright") || deps.has("@playwright/test") || readdirSync(ctx.repo).some((f) => /^playwright\.config\./.test(f));
  const hasDevice = deps.has("agent-device") || Boolean(which("maestro") || which("agent-device"));
  const tools = [
    [hasDevtools, "Chrome DevTools MCP", "lets the agent drive a real browser and read console and network", 'add a "chrome-devtools" server running `npx chrome-devtools-mcp@latest` to your MCP file'],
    [hasPlaywright, "Playwright", "runs browser tests and records evidence", "npm i -D @playwright/test && npx playwright install"],
    [hasDevice, "agent-device or Maestro", "drives iOS and Android apps for mobile evidence", "npm i -g agent-device, or Maestro: curl -fsSL https://get.maestro.mobile.dev | bash"],
    [deps.has("fast-check"), "fast-check", "property-based tests for logic with many inputs", "npm i -D fast-check"],
  ];
  return tools.map(([ok, name, purpose, install]) => (ok ? { status: "ok", text: `${name} found` } : { status: "missing", text: `${name}: ${purpose}. Install: ${install}` }));
}

// opts: { repo }. deps: { env, which, link, prepare, home, selfKit, log }. Returns { lines, changed, exitCode }.
export async function setup(opts, deps = {}) {
  const parsed = parseProfiles(opts.profiles);
  if (parsed.error) return { lines: [], changed: false, exitCode: 1, error: parsed.error };
  const env = deps.env ?? process.env;
  const kit = findKit(opts, env, "selfKit" in deps ? deps.selfKit : KIT_DEFAULT);
  if (!kit) {
    const plugin = join(env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugins", "orchestrator");
    return { lines: [], changed: false, exitCode: 1, error: `no Orchestrator kit found. Install the plugin (expected under ${plugin}) or pass --kit <Orchestrator checkout>.` };
  }
  const ctx = { ...opts, profiles: parsed.profiles, repo: resolve(opts.repo ?? process.cwd()), kit, pinned: Boolean(opts.kit) || !resolveCheckout({ argv: [], env }), deps };
  const lines = [{ step: "kit", ...(await kitStep(ctx)) }, { step: "mcp", ...(await mcpStep(ctx)) }, { step: "models", ...modelsStep(ctx) }, { step: "pipeline", ...pipelineStep(ctx) }, { step: "verify", ...verifyStep(ctx) }, ...toolsStep(ctx).map((l) => ({ step: "tools", ...l }))];
  const changed = lines.some((l) => l.status === "done");
  return { lines, changed, exitCode: 0 };
}

const USAGE = `Usage: node setup.mjs [--repo D] [--host claude|cursor|both] [--profile <phase>=<profile>]... [--kit D] [--home D]
  Wires a repo for the Orchestrator: links the kit, registers the test-orchestrator MCP server, writes a starter
  .orchestrator/pipeline.json (never overwrites one), and checks optional tools. Safe to run again.
  --profile   plan, implement, review or done = a Paseo profile id or name (repeatable)
  --host      which MCP file to write; needed only when the host cannot be told from the environment`;

export function parseArgs(argv) {
  const opts = { profiles: [] };
  const flags = new Set(["repo", "host", "profile", "kit", "home"]);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--help" || argv[i] === "-h") return { help: true };
    const name = argv[i].replace(/^--/, "");
    if (!argv[i].startsWith("--") || !flags.has(name)) throw new Error(`unknown argument ${argv[i]}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    if (name === "profile") opts.profiles.push(value);
    else opts[name] = value;
  }
  return opts;
}

export async function main(argv, { log = console.log, error = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    error(`${e.message}\n${USAGE}`);
    return 1;
  }
  if (opts.help) {
    log(USAGE);
    return 0;
  }
  const result = await setup(opts);
  if (result.exitCode) {
    error(result.error);
    return result.exitCode;
  }
  for (const { step, status, text } of result.lines) log(`${step}: ${status} ${text}`.replace(/\s+$/, ""));
  log(result.changed ? "done" : "nothing changed");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
