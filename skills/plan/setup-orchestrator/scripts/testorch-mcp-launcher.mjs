// Starts the test orchestrator MCP server, or its CLI, from the installed Orchestrator plugin.
//   node testorch-mcp-launcher.mjs [--kit <Orchestrator checkout>]            the MCP server
//   node testorch-mcp-launcher.mjs --cli <testorch args> [--kit <checkout>]   the CLI, e.g. `--cli test`
// Setup copies this file to a fixed path and registers it, so the MCP config never holds a path that changes on
// `paseo plugin update`. Each start it finds the current checkout, builds it once if needed, and runs the server.
// Self-contained on purpose: it is copied out of the skill, so it imports nothing from the kit. stdout belongs to the
// MCP protocol, so every message goes to stderr.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Mirrors kitDir() in server/kit-source.ts: --kit, then config.json plugins.orchestrator.path, then the newest install.
export function resolveCheckout({ argv = [], env = process.env } = {}) {
  const at = argv.indexOf("--kit");
  if (at >= 0 && argv[at + 1]) return resolve(argv[at + 1]);
  const home = env.PASEO_HOME ?? join(homedir(), ".paseo");
  let configured;
  try {
    configured = JSON.parse(readFileSync(join(home, "config.json"), "utf8"))?.plugins?.orchestrator?.path;
  } catch {
    configured = undefined;
  }
  if (typeof configured === "string" && existsSync(join(configured, "skills"))) return configured;
  const root = join(home, "plugins", "orchestrator");
  const found = (existsSync(root) ? readdirSync(root) : [])
    .map((id) => join(root, id, "checkout"))
    .filter((dir) => existsSync(join(dir, "skills")))
    .sort((a, b) => statSync(join(b, "skills")).mtimeMs - statSync(join(a, "skills")).mtimeMs);
  return found[0] ?? null;
}

const pkgDir = (checkout) => join(checkout, "test-orchestrator");
const builtBin = (checkout) => join(pkgDir(checkout), "dist", "bin", "testorch-mcp.js");

const BINS = {
  mcp: { dist: "testorch-mcp.js", source: "mcp.ts" },
  cli: { dist: "testorch.js", source: "cli.ts" },
};

// The built bin when it exists, else the TypeScript source with a warning, else null. `bin` is "mcp" or "cli";
// `passArgs` go to the started entry after its file.
export function pickEntry(checkout, { warn = () => {}, bin = "mcp", passArgs = [] } = {}) {
  const { dist, source: sourceName } = BINS[bin];
  const built = join(pkgDir(checkout), "dist", "bin", dist);
  if (existsSync(built)) return { file: built, args: [], passArgs };
  const source = join(pkgDir(checkout), sourceName);
  if (!existsSync(source)) return null;
  warn(`testorch-mcp: ${built} is missing, running ${sourceName} instead (needs Node's TypeScript stripping)`);
  return { file: source, args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"], passArgs };
}

// Splits argv into the bin choice and the args for a CLI run; --kit and its value are the launcher's, not the CLI's.
function parseArgv(argv) {
  const at = argv.indexOf("--cli");
  if (at < 0) return { bin: "mcp", passArgs: [] };
  const passArgs = [];
  const rest = argv.slice(at + 1);
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--kit") i++;
    else passArgs.push(rest[i]);
  }
  return { bin: "cli", passArgs };
}

// stdout stays clean for the MCP protocol: child output goes to stderr.
function runToStderr(command, args, cwd) {
  return spawnSync(command, args, { cwd, stdio: ["ignore", 2, 2], shell: process.platform === "win32" && command === "npm" }).status ?? 1;
}

const failedMarker = (checkout) => join(pkgDir(checkout), ".testorch-prepare-failed");

// An installed checkout has no node_modules and no dist/. Builds it once; a failure only warns, leaves a marker so the
// next start skips the slow retry, and the caller falls back. Delete the marker to retry.
// Known risk: two hosts starting together after an update both build, and build.mjs clears dist/ first.
export function prepare(checkout, { run = runToStderr, warn = () => {} } = {}) {
  if (existsSync(builtBin(checkout)) || !existsSync(join(pkgDir(checkout), "build.mjs"))) return true;
  if (existsSync(failedMarker(checkout))) {
    warn(`testorch-mcp: an earlier build in ${pkgDir(checkout)} failed, not retrying (delete ${failedMarker(checkout)} to retry)`);
    return false;
  }
  warn(`testorch-mcp: first start of this install, building ${pkgDir(checkout)} (npm install, then build)`);
  const steps = [["npm", ["install"]], [process.execPath, ["build.mjs"]]];
  for (const [command, args] of steps) {
    if (run(command, args, pkgDir(checkout)) !== 0) {
      warn(`testorch-mcp: \`${[command === process.execPath ? "node" : command, ...args].join(" ")}\` failed in ${pkgDir(checkout)}`);
      try {
        writeFileSync(failedMarker(checkout), "");
      } catch {}
      return false;
    }
  }
  return true;
}

const runEntry = ({ file, args, passArgs = [] }) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [...args, file, ...passArgs], { stdio: "inherit" });
    child.on("error", () => done(1));
    child.on("exit", (code) => done(code ?? 1));
  });

export async function main(argv, { env = process.env, warn = (m) => console.error(m), run = runToStderr, start = runEntry } = {}) {
  const checkout = resolveCheckout({ argv, env });
  if (!checkout) {
    warn("testorch-mcp: no Orchestrator checkout found. Install the plugin (paseo plugin install), or add --kit <Orchestrator checkout> to this server's args.");
    return 1;
  }
  prepare(checkout, { run, warn });
  const { bin, passArgs } = parseArgv(argv);
  const entry = pickEntry(checkout, { warn, bin, passArgs });
  if (!entry) {
    const { dist, source } = BINS[bin];
    warn(`testorch-mcp: neither dist/bin/${dist} nor ${source} exists under ${pkgDir(checkout)}.`);
    return 1;
  }
  return start(entry);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
