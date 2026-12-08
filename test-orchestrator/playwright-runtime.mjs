// Listens to a Playwright page and records console errors, uncaught page errors, 4xx/5xx responses and failed requests.
// `blocked` holds the URLs the host block aborted; those are expected, so they are not counted.
// Chromium's "Failed to load resource" console message (its text has no URL, only `location()` does) repeats a request the
// NETWORK entries already cover, and for a blocked URL it is noise, so it is always skipped.
export function watchPage(page, blocked) {
  const entries = [];
  const isBlocked = (url) => blocked.has(url);
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (text.startsWith("Failed to load resource")) return;
    entries.push({ kind: "CONSOLE", text });
  });
  page.on("pageerror", (error) => entries.push({ kind: "CONSOLE", text: error?.message ?? String(error) }));
  page.on("response", (response) => {
    if (response.status() < 400 || isBlocked(response.url())) return;
    entries.push({ kind: "NETWORK", text: `${response.request().method()} ${response.url()} ${response.status()}` });
  });
  page.on("requestfailed", (request) => {
    if (isBlocked(request.url())) return;
    entries.push({ kind: "NETWORK", text: `${request.method()} ${request.url()} ${request.failure()?.errorText ?? "failed"}` });
  });
  return entries;
}

// Attaches the recorded entries to the test as a `testorch-runtime` annotation (JSON), so they ride in Playwright's JSON report. No entries, no annotation.
export function annotate(testInfo, entries) {
  if (entries.length === 0) return;
  testInfo.annotations.push({ type: "testorch-runtime", description: JSON.stringify(entries) });
}
