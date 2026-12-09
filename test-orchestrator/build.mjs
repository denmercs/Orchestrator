// Builds the package into dist/: tsc compiles the TypeScript (./x.ts imports become ./x.js), then the hand-written
// .mjs / .cjs helpers are copied next to it. Tests, live tests and this script stay out.
import { spawnSync } from "node:child_process";
import { copyFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
rmSync(dist, { recursive: true, force: true });

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const compiled = spawnSync(process.execPath, [tsc, "-p", join(here, "tsconfig.build.json")], { cwd: here, stdio: "inherit" });
if (compiled.status !== 0) process.exit(compiled.status ?? 1);

// A hand-written helper: .mjs / .cjs, but not this script, a test or a live test.
const isHelper = (name) => /\.(mjs|cjs)$/.test(name) && name !== "build.mjs" && !/\.test\./.test(name) && !/\.live\./.test(name);

for (const name of readdirSync(here).filter(isHelper)) copyFileSync(join(here, name), join(dist, name));
