import { defineConfig } from "vitest/config";

// Project a is inline; project b is a string entry with its own config, so the wrapper must handle both kinds.
export default defineConfig({
  test: {
    projects: [{ test: { name: "a", include: ["a/*.vitest.mjs"] } }, "b"],
  },
});
