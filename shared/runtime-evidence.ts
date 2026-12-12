import { atHead } from "./head-check";

export const DEFAULT_UI_GLOBS = [
  "**/*.{tsx,jsx,css,scss,html,vue,svelte}",
  "**/*.{ios,android,native}.{js,jsx,ts,tsx}",
  "ios/**/*.{storyboard,xib}",
  "ios/**/*.xcassets/**",
  "android/app/src/main/res/**",
];

function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  const close = glob.indexOf("}", open);
  if (close < 0) return [glob];
  const head = glob.slice(0, open);
  const tail = glob.slice(close + 1);
  return glob
    .slice(open + 1, close)
    .split(",")
    .flatMap((alt) => expandBraces(head + alt + tail));
}

function toRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else source += ".*";
      } else source += "[^/]*";
    } else if (c === "?") source += "[^/]";
    else source += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

export function globMatch(glob: string, path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return expandBraces(glob).some((g) => toRegExp(g).test(normalized));
}

export function isUiStory(paths: string[], globs: string[] | false): boolean {
  if (globs === false) return false;
  return paths.some((p) => globs.some((g) => globMatch(g, p)));
}

export type EvidenceFile = {
  file?: string;
  invalid?: boolean;
  sha?: string;
  tree?: string;
  ok?: boolean;
  reason?: string | null;
  platform?: string;
  consoleErrors?: unknown[];
  pageErrors?: unknown[];
  failedRequests?: unknown[];
};
export type EvidenceHead = { headSha: string; headTree: string; canStart: boolean; startReason: string };
export type EvidenceVerdict = { status: "pass" | "fail" | "not-run"; reason?: string };

// run-the-app leaves reason empty when the app ran but logged errors: name the file and what it counted.
function notOkReason(file: EvidenceFile): string {
  const counts = [
    ["console errors", file.consoleErrors],
    ["page errors", file.pageErrors],
    ["failed requests", file.failedRequests],
  ].flatMap(([label, list]) => (Array.isArray(list) && list.length ? [`${list.length} ${label}`] : []));
  return `${file.file ?? "a runtime evidence file"} is not ok${counts.length ? `: ${counts.join(", ")}` : ""}`;
}

export function checkEvidence(files: EvidenceFile[], head: EvidenceHead): EvidenceVerdict {
  if (files.length === 0) {
    return head.canStart
      ? { status: "fail", reason: "runtime evidence is missing: run-the-app was not run" }
      : { status: "not-run", reason: head.startReason };
  }
  const broken = files.find((f) => f.invalid);
  if (broken) return { status: "fail", reason: broken.reason || `${broken.file ?? "an evidence file"} is not valid JSON` };
  const current = files.filter((f) => atHead(f, { sha: head.headSha, tree: head.headTree }, { tree: true }));
  if (current.length === 0) {
    return { status: "fail", reason: "runtime evidence is stale: it was not taken at the current head" };
  }
  const failing = current.filter((f) => f.ok !== true);
  // No booted device means the app was not run: not a pass, and not a fail unless another file really failed.
  if (failing.length > 0 && failing.every((f) => f.reason === "no device")) {
    return { status: "not-run", reason: "no device: no booted simulator or emulator, so the app was not run" };
  }
  const bad = failing.find((f) => f.reason !== "no device");
  if (bad) return { status: "fail", reason: bad.reason || notOkReason(bad) };
  return { status: "pass" };
}

export const RUN_APP_SCRIPT = ".harness/skills/run-the-app/scripts/run-the-app.mjs";

// Implement: one line next to the testing line. Set only for a UI story, and for the cycle agent only on the last cycle.
export function runAppLine(): string {
  return `This is a UI story: before you set \`## Status\` to the done marker, run \`node ${RUN_APP_SCRIPT}\` on the story's journey (the path a user takes through the change) so it records runtime evidence.`;
}

// Review: what the plugin found when it checked the runtime evidence. Empty for pass or no verdict.
export function evidenceLine(verdict: EvidenceVerdict | undefined): string {
  if (!verdict || verdict.status === "pass") return "";
  return verdict.status === "fail"
    ? `Runtime evidence check failed: add one \`blocking:\` line naming this reason: ${verdict.reason ?? "runtime evidence is not ok"}.`
    : `Runtime evidence could not be taken: add one \`non-blocking:\` line saying the app was not run, and why: ${verdict.reason ?? "no way to start the app"}.`;
}
