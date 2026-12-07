// Vitest setup file: pins the run's controls in the worker, once at load and again before each test.
// It loads `vitest` from the target repo (cwd), because a bare import from here would not find it.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { pin } from "./pin.ts";

const raw = process.env.TESTORCH_CONTROLS;
if (raw) {
  const controls = JSON.parse(raw);
  pin(controls);
  // The package's require entry throws under Vitest, so load its ES module entry by path.
  const packageDir = dirname(createRequire(`${process.cwd()}/`).resolve("vitest/package.json"));
  const { beforeEach } = (await import(pathToFileURL(join(packageDir, "dist", "index.js")).href)) as { beforeEach: (hook: () => void) => void };
  beforeEach(() => {
    pin(controls);
  });
}
