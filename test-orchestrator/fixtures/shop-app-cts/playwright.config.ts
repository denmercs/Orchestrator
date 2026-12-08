import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  workers: 1,
  webServer: { command: "node server.mjs", url: "http://localhost:4174", reuseExistingServer: false },
  use: { baseURL: "http://localhost:4174", timezoneId: "America/Chicago", locale: "fr-FR", viewport: { width: 800, height: 600 } },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
