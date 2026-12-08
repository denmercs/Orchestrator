import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A tvOS target: an `ios/*.xcodeproj` built for `appletvos`, or `react-native` aliased to `react-native-tvos`. */
export function hasTvosTarget(root: string): boolean {
  return hasAppleTvProject(root) || hasTvosReactNative(root);
}

function hasAppleTvProject(root: string): boolean {
  try {
    return readdirSync(join(root, "ios"))
      .filter((entry) => entry.endsWith(".xcodeproj"))
      .some((project) => {
        try {
          return /SDKROOT\s*=\s*"?appletvos"?\s*;/.test(readFileSync(join(root, "ios", project, "project.pbxproj"), "utf8"));
        } catch {
          return false;
        }
      });
  } catch {
    return false;
  }
}

function hasTvosReactNative(root: string): boolean {
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (typeof pkg !== "object" || pkg === null) return false;
    return ["dependencies", "devDependencies"].some((key) => {
      const deps: unknown = (pkg as Record<string, unknown>)[key];
      const rn = typeof deps === "object" && deps !== null ? (deps as Record<string, unknown>)["react-native"] : undefined;
      return typeof rn === "string" && rn.startsWith("npm:react-native-tvos@");
    });
  } catch {
    return false;
  }
}
