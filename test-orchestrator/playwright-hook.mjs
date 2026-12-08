// Loaded with `--import` through NODE_OPTIONS in every Playwright process. It registers resolve hooks that send the
// repo's own `@playwright/test` imports to the orchestrator's shim, so each test gets host blocking and coverage
// without the repo editing its specs. `.ts` specs in a CommonJS package load through `require`, which the async hook
// below never sees, so a synchronous hook covers that path.
import { isMainThread } from "node:worker_threads";
import Module, { createRequire, register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redirect } from "./playwright-redirect.mjs";

const shimUrl = new URL("./playwright-shim.mjs", import.meta.url).href;
const rootOf = () => process.env.TEST_ORCHESTRATOR_ROOT ?? process.cwd();
const pathOf = (parentURL) => (parentURL?.startsWith("file:") ? fileURLToPath(parentURL) : "");

// Runs on the main thread of each Playwright process; the hook below runs on the module-loader thread.
if (isMainThread) {
  register(import.meta.url);
  // Module.registerHooks needs Node 22.15; on older Node the require path stays unhooked and the adapter reports that.
  Module.registerHooks?.({
    resolve(specifier, context, nextResolve) {
      // import statements go through the async hook below; this one is only for require.
      if (context.conditions?.includes("import")) return nextResolve(specifier, context);
      const target = redirect(specifier, pathOf(context.parentURL), rootOf(), shimUrl);
      if (!target) return nextResolve(specifier, context);
      if ("url" in target) return { url: target.url, shortCircuit: true };
      // The CJS resolver ignores a changed parentURL, so find the repo's copy of the package directly.
      return { url: pathToFileURL(createRequire(target.parent).resolve(specifier)).href, format: "commonjs", shortCircuit: true };
    },
  });
}

export async function resolve(specifier, context, nextResolve) {
  const target = redirect(specifier, pathOf(context.parentURL), rootOf(), shimUrl);
  if (!target) return nextResolve(specifier, context);
  return "url" in target ? { url: target.url, shortCircuit: true } : nextResolve(specifier, { ...context, parentURL: pathToFileURL(target.parent).href });
}
