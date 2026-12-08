// Blocks every request and WebSocket to a host outside `allowHosts` on a Playwright browser context.
// Returns the set of URLs it aborted (filled as requests happen), so a page watcher can tell expected failures from real ones.
export async function blockOutsideHosts(context, allowHosts) {
  const blocked = new Set();
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (allowHosts.has(new URL(url).hostname)) return route.fallback();
    blocked.add(url);
    return route.abort();
  });
  // `context.route` does not see WebSockets. `routeWebSocket` exists from Playwright 1.48; older versions get no WebSocket block.
  if (typeof context.routeWebSocket === "function") {
    await context.routeWebSocket("**/*", (ws) => (allowHosts.has(new URL(ws.url()).hostname) ? ws.connectToServer() : ws.close()));
  }
  return blocked;
}
