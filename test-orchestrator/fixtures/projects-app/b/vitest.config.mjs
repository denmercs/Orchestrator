import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { name: "b", include: ["*.vitest.mjs"] },
});
