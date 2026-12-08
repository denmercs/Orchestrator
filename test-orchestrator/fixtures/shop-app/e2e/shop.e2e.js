import { expect, test } from "@playwright/test";

test.describe("shop", () => {
  test("shows the formatted price", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Show price" }).click();
    await expect(page.locator("#price")).toHaveText("$19.99");
  });

  test("pinned browser environment", async ({ page }) => {
    const failed = [];
    page.on("requestfailed", (request) => failed.push(`${request.url()} ${request.failure()?.errorText}`));
    await page.goto("/");
    const seen = await page.evaluate(async () => {
      const outside = await fetch("https://example.com/", { mode: "no-cors" }).then(
        () => "reached",
        () => "aborted",
      );
      return {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        innerWidth: window.innerWidth,
        outside,
      };
    });
    expect(seen).toEqual({ timeZone: "UTC", locale: "en-US", innerWidth: 1280, outside: "aborted" });
    // An abort by the orchestrator, not an offline machine: Chromium reports ERR_FAILED, not a DNS or network error.
    expect(failed).toEqual(["https://example.com/ net::ERR_FAILED"]);
  });

  test("logs a console error while passing", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => console.error("shop banner failed to load"));
    await expect(page.getByRole("button", { name: "Show price" })).toBeVisible();
  });
});
