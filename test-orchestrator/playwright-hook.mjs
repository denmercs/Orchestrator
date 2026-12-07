// Loaded with `--import` through NODE_OPTIONS in every Playwright process. It registers a resolve hook that sends the
// repo's own `@playwright/test` imports to the orchestrator's shim, so each test gets host blocking and coverage
// without the repo editing its specs.
import { isMainThread } from "node:worker_threads";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const shimUrl = new URL("./playwright-shim.mjs", import.meta.url).href;

// Runs on the main thread of each Playwright process; the hook below runs on the module-loader thread.
if (isMainThread) register(import.meta.url);

export async function resolve(specifier, context, nextResolve) {
  if (specifier !== "@playwright/test" || !context.parentURL) return nextResolve(specifier, context);
  const root = process.env.TEST_ORCHESTRATOR_ROOT ?? process.cwd();
  // The shim itself imports the real package, resolved from the repo so it is the one Playwright's runner loaded.
  if (context.parentURL === shimUrl) {
    return nextResolve(specifier, { ...context, parentURL: pathToFileURL(`${root.replaceAll("\\", "/")}/package.json`).href });
  }
  const parent = context.parentURL.startsWith("file:") ? fileURLToPath(context.parentURL).replaceAll("\\", "/") : "";
  const inRepo = parent.startsWith(`${root.replaceAll("\\", "/")}/`) && !parent.includes("/node_modules/");
  return inRepo ? { url: shimUrl, shortCircuit: true } : nextResolve(specifier, context);
}
