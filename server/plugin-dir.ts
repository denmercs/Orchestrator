import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { installedPluginDir } from "./kit-source";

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

// Where the Control Room page files live: `web/` in the plugin folder found above `start`; when no manifest is
// above it (the start is not under the checkout), in the installed plugin folder (`installed`, the way the kit finds
// it); last, beside the start.
export const pluginWebDir = (start: string, installed: () => string | null = () => installedPluginDir()) =>
  join(findPluginDir(start) ?? installed() ?? resolve(start), "web");
