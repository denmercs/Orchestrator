# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: shop.e2e.ts >> shop >> shows the formatted price
- Location: e2e\shop.e2e.ts:4:7

# Error details

```
Error: expect(locator).toHaveText(expected) failed

Locator:  locator('#price')
Expected: "$19.99"
Received: "$199.90"
Timeout:  5000ms

Call log:
  - Expect "toHaveText" locator('#price') with timeout 5000ms
  - waiting for locator('#price')
    14 × locator resolved to <p id="price" aria-live="polite">$199.90</p>
       - unexpected value "$199.90"

```

```yaml
- paragraph: $199.90
```

# Test source

```ts
  1  | import { expect, test } from "@playwright/test";
  2  | 
  3  | test.describe("shop", () => {
  4  |   test("shows the formatted price", async ({ page }) => {
  5  |     await page.goto("/");
  6  |     await page.getByRole("button", { name: "Show price" }).click();
> 7  |     await expect(page.locator("#price")).toHaveText("$19.99");
     |                                          ^ Error: expect(locator).toHaveText(expected) failed
  8  |   });
  9  | 
  10 |   test("pinned browser environment", async ({ page }) => {
  11 |     const failed: string[] = [];
  12 |     page.on("requestfailed", (request) => failed.push(`${request.url()} ${request.failure()?.errorText}`));
  13 |     await page.goto("/");
  14 |     const seen = await page.evaluate(async () => {
  15 |       const outside = await fetch("https://example.com/", { mode: "no-cors" }).then(
  16 |         () => "reached",
  17 |         () => "aborted",
  18 |       );
  19 |       return {
  20 |         timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  21 |         locale: Intl.DateTimeFormat().resolvedOptions().locale,
  22 |         innerWidth: window.innerWidth,
  23 |         outside,
  24 |       };
  25 |     });
  26 |     expect(seen).toEqual({ timeZone: "UTC", locale: "en-US", innerWidth: 1280, outside: "aborted" });
  27 |     // An abort by the orchestrator, not an offline machine: Chromium reports ERR_FAILED, not a DNS or network error.
  28 |     expect(failed).toEqual(["https://example.com/ net::ERR_FAILED"]);
  29 |   });
  30 | });
  31 | 
```