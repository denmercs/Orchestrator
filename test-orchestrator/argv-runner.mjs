// Starts a package's bin with an argv read from a JSON file, so a long filter list never rides the command line.
// Usage: node argv-runner.mjs <package> <argv file>, run from the repo root.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [pkg, argvFile] = process.argv.slice(2);

// package.json of `pkg` as seen from the cwd. `exports` can hide it from require.resolve, so fall back to walking node_modules.
const manifestPath = () => {
  try {
    return createRequire(join(process.cwd(), "noop.js")).resolve(`${pkg}/package.json`);
  } catch {}
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", pkg, "package.json");
    if (existsSync(candidate)) return candidate;
    if (dir === parse(dir).root) return undefined;
  }
};

const manifest = manifestPath();
if (!manifest) {
  console.error(`argv-runner: cannot find package "${pkg}" from ${process.cwd()}`);
  process.exit(1);
}
const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
const rel = typeof bin === "string" ? bin : bin?.[pkg] ?? Object.values(bin ?? {})[0];
if (!rel) {
  console.error(`argv-runner: package "${pkg}" declares no bin`);
  process.exit(1);
}
const binPath = resolve(dirname(manifest), rel);
process.argv = [process.argv[0], binPath, ...JSON.parse(readFileSync(argvFile, "utf8"))];
await import(pathToFileURL(binPath).href);
