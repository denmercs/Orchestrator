import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

function electronSpawn(exe, resourcesDir, args, env) {
  const nodeRunner = join(resourcesDir, "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
  const cliEntry = join(resourcesDir, "app.asar", "node_modules", "@getpaseo", "cli", "dist", "index.js");
  return {
    command: exe,
    args: ["--disable-warning=DEP0040", nodeRunner, "node-script", cliEntry, ...args],
    env: { ...env, ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" },
  };
}

function findOnPath(name, env, platform, exists) {
  const sep = env.OS_PATH_SEP || (platform === "win32" ? ";" : ":");
  const dirs = (env.PATH || env.Path || "").split(sep).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve how to invoke the Paseo CLI across macOS, Windows, and Linux.
 * Priority: PASEO_CLI > PASEO_EXE > `paseo` on PATH > platform app bundle.
 */
export function resolvePaseoSpawn(
  args,
  { env = process.env, platform = process.platform, exists = existsSync } = {},
) {
  if (env.PASEO_CLI?.trim()) {
    return { command: env.PASEO_CLI.trim(), args: [...args], env: { ...env } };
  }
  if (env.PASEO_EXE?.trim()) {
    const exe = env.PASEO_EXE.trim();
    const resourcesDir =
      platform === "darwin"
        ? join(dirname(exe), "..", "Resources")
        : join(dirname(exe), "resources");
    return electronSpawn(exe, resourcesDir, args, env);
  }
  const pathCandidates =
    platform === "win32"
      ? [
          findOnPath("paseo.cmd", env, platform, exists),
          findOnPath("paseo.exe", env, platform, exists),
          findOnPath("paseo", env, platform, exists),
        ]
      : [
          findOnPath("paseo", env, platform, exists),
          ...(platform === "darwin" ? ["/opt/homebrew/bin/paseo", "/usr/local/bin/paseo"] : ["/usr/local/bin/paseo"]),
        ];
  const cli = pathCandidates.find((candidate) => candidate && exists(candidate));
  if (cli) {
    return { command: cli, args: [...args], env: { ...env } };
  }
  if (platform === "darwin") {
    return electronSpawn(
      "/Applications/Paseo.app/Contents/MacOS/Paseo",
      "/Applications/Paseo.app/Contents/Resources",
      args,
      env,
    );
  }
  if (platform === "win32") {
    const root = join(env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Paseo");
    return electronSpawn(join(root, "Paseo.exe"), join(root, "resources"), args, env);
  }
  return { command: "paseo", args: [...args], env: { ...env } };
}
