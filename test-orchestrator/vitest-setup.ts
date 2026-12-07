// Vitest setup file: pins the run's controls in the worker, once at load and again before each test.
// It loads `vitest` from the target repo (cwd), because a bare import from here would not find it.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { pin } from "./pin.ts";

const raw = process.env.TESTORCH_CONTROLS;
if (raw) {
  const controls = JSON.parse(raw);
  pin(controls);
  // The package's require entry throws under Vitest, so load its ES module entry, found through its own `exports`.
  const packageJson = createRequire(`${process.cwd()}/`).resolve("vitest/package.json");
  const exported = (JSON.parse(readFileSync(packageJson, "utf8")) as { exports?: Record<string, unknown> }).exports?.["."] as Record<string, unknown> | undefined;
  const importEntry = exported?.import;
  const entry = typeof importEntry === "string" ? importEntry : (importEntry as { default?: string } | undefined)?.default;
  if (!entry) throw new Error("testorch: cannot find the ES module entry of vitest");
  const { beforeEach } = (await import(pathToFileURL(join(dirname(packageJson), entry)).href)) as { beforeEach: (hook: () => void) => void };
  beforeEach(() => {
    pin(controls);
  });
}
