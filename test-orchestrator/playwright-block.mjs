// Blocks every request and WebSocket to a host outside `allowHosts` on a Playwright browser context.
export async function blockOutsideHosts(context, allowHosts) {
  await context.route("**/*", (route) => {
    const { hostname } = new URL(route.request().url());
    return allowHosts.has(hostname) ? route.fallback() : route.abort();
  });
  // `context.route` does not see WebSockets. `routeWebSocket` exists from Playwright 1.48; older versions get no WebSocket block.
  if (typeof context.routeWebSocket === "function") {
    await context.routeWebSocket("**/*", (ws) => (allowHosts.has(new URL(ws.url()).hostname) ? ws.connectToServer() : ws.close()));
  }
}
