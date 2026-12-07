import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.js",
  workers: 1,
  webServer: { command: "node server.mjs", url: "http://localhost:4173", reuseExistingServer: false },
  use: { baseURL: "http://localhost:4173", timezoneId: "UTC", locale: "en-US", viewport: { width: 1280, height: 720 } },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
