import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "a", include: ["a/*.vitest.mjs"] } },
      { test: { name: "b", include: ["b/*.vitest.mjs"] } },
    ],
  },
});
