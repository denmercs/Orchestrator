// Tells the adapter the shim reached a spec. Only a worker counts: the runner also loads the shim when the repo's config
// imports `@playwright/test`, and that must not hide specs the hook missed.
import { appendFileSync } from "node:fs";

export const markShimLoaded = (env) => {
  if (env.TEST_ORCHESTRATOR_SHIM_MARKER && env.TEST_WORKER_INDEX !== undefined) appendFileSync(env.TEST_ORCHESTRATOR_SHIM_MARKER, "loaded\n");
};
