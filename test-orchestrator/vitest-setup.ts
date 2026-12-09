// Vitest setup file: pins the run's controls in the worker, once at load and again before each test.
// It loads `vitest` (and `fast-check`, when there) from the target repo (cwd), because a bare import from here would not find them.
import { importFromCwd } from "./import-from-cwd.ts";
import { pin } from "./pin.ts";

const raw = process.env.TESTORCH_CONTROLS;
if (raw) {
  const controls = JSON.parse(raw);
  pin(controls);
  const vitest = await importFromCwd("vitest", process.cwd());
  if (!vitest) throw new Error("testorch: cannot find vitest from the target repo");
  const { beforeEach } = vitest as { beforeEach: (hook: () => void) => void };
  beforeEach(() => {
    pin(controls);
  });
  // fast-check's own default seed depends on how many random calls ran first; set it so `--seed <n>` replays the same inputs.
  // It is optional: not installed, or installed without an ES module entry, changes nothing.
  const fastCheck = await importFromCwd("fast-check", process.cwd(), false);
  (fastCheck as { configureGlobal?: (parameters: { seed: number }) => void } | undefined)?.configureGlobal?.({ seed: controls.seed });
}
