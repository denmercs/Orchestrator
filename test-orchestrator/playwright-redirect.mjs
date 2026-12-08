import { fileURLToPath } from "node:url";

// Where a `@playwright/test` import goes: `{ url }` is the orchestrator's shim, `{ parent }` is the file to resolve the real package
// from, `undefined` leaves it to the normal resolution. Shared by the ESM resolve hook and the require hook (see playwright-hook.mjs).
export function redirect(specifier, parentPath, root, shimUrl) {
  if (specifier !== "@playwright/test" || !parentPath) return undefined;
  const repo = root.replaceAll("\\", "/");
  const parent = parentPath.replaceAll("\\", "/");
  // The shim itself imports the real package, resolved from the repo so it is the one Playwright's runner loaded.
  if (parent === fileURLToPath(shimUrl).replaceAll("\\", "/")) return { parent: `${repo}/package.json` };
  return parent.startsWith(`${repo}/`) && !parent.includes("/node_modules/") ? { url: shimUrl } : undefined;
}
