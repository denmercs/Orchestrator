import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redirect } from "./playwright-redirect.mjs";

const root = "/work/shop";
const shopShim = pathToFileURL("/work/orchestrator/playwright-shim.mjs").href;
const shim = { url: shopShim };

test("a spec in the repo has its @playwright/test import sent to the shim", () => {
  // Act + Assert: the same answer for the ESM and the require path, which both call it with the importing file's path.
  assert.deepEqual(redirect("@playwright/test", "/work/shop/e2e/shop.e2e.ts", root, shopShim), shim);
});

test("a file under node_modules, outside the repo, or another package is left to the normal resolution", () => {
  // Assert: a dependency's own import, a file elsewhere on disk, and a different specifier all pass through.
  assert.equal(redirect("@playwright/test", "/work/shop/node_modules/lib/index.js", root, shopShim), undefined);
  assert.equal(redirect("@playwright/test", "/work/other/e2e/a.ts", root, shopShim), undefined);
  assert.equal(redirect("@playwright/test", "", root, shopShim), undefined);
  assert.equal(redirect("lodash", "/work/shop/e2e/shop.e2e.ts", root, shopShim), undefined);
});

test("the shim's own import of @playwright/test resolves the real package from the repo", () => {
  // Assert: no loop back to the shim; the parent becomes a file in the repo root so the repo's copy is found.
  assert.deepEqual(redirect("@playwright/test", fileURLToPath(shopShim).replaceAll("\\", "/"), root, shopShim), { parent: "/work/shop/package.json" });
});
