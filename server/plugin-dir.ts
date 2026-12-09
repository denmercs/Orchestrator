import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// The plugin folder is the nearest folder at or above `start` that holds `paseo-plugin.json`. The caller passes
// the start (no module-URL global here: it is undefined in Paseo's CJS plugin bundle).
export function findPluginDir(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "paseo-plugin.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// Where the Control Room page files live: `web/` in the plugin folder, else beside the start.
export const pluginWebDir = (start: string) => join(findPluginDir(start) ?? resolve(start), "web");
