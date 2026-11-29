import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type ReaPackCheckInput = {
  packDir: string;
  specText?: string;
  proofText?: string;
};

export type ReaPackCheckResult = {
  ok: boolean;
  reasons: string[];
};

const EV_RE = /ev_[0-9a-fA-F]{16,}/g;
const WAIVER_RE =
  /\bnot an REA scout\b|\bnot a full REA scout\b|\bproduct scout\s*\(\s*not\s*REA\s*\)|\bno REA scout\b|\bnever an REA scout\b|\bNot REA-gated\b|\bwaive[sd]?(?: the)? REA\b|\bskip(?:s|ped)?(?: the)? REA (?:scout|capture|step)\b/i;

const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

export function citedEvidenceIds(text: string): string[] {
  return [...new Set(text.match(EV_RE) ?? [])];
}

export function bundleEvidenceIds(bundle: unknown): Set<string> {
  const ids = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if ((key === "evidence_id" || key === "id" || key === "evidenceId") && typeof child === "string" && child.startsWith("ev_")) {
          ids.add(child);
        }
        walk(child);
      }
    }
  };
  walk(bundle);
  return ids;
}

export function citedScreenshotRefs(text: string): string[] {
  const refs = new Set<string>();
  const patterns = [
    /(?:\(|`|(?:^|[\s]))((?:\.\/)?(?:[\w./-]*\/)?screenshots\/[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp))/gi,
    /((?:[\w./-]+\/)?ev_[0-9a-fA-F]{16,}(?:__[A-Za-z0-9_.-]+)?\.(?:png|jpe?g|webp))/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const path = match[1]?.replace(/[)`]+$/, "");
      if (path && !path.includes("<") && !path.includes("*")) refs.add(path);
    }
  }
  return [...refs];
}

function resolveExisting(packDir: string, rel: string): string | null {
  const candidates = [rel, join(packDir, rel), join(dirname(packDir), rel), join(packDir, "screenshots", rel)];
  for (const candidate of candidates) {
    const path = isAbsolute(candidate) ? candidate : resolve(packDir, candidate);
    if (existsSync(path) && statSync(path).isFile()) return path;
  }
  return null;
}

function signOffProblems(text: string): string[] {
  const reasons: string[] = [];
  if (!/^##\s*REA sign-off\b/im.test(text)) {
    reasons.push("missing '## REA sign-off' heading in contract.md (or sign-off.md)");
    return reasons;
  }
  for (const check of ["A1", "B1", "C1", "D1"]) {
    const line = text.split(/\n/).find((row) => new RegExp(`\\b${check}\\b`).test(row) && /\|\s*(pass|fail|unknown)\s*\|/i.test(row));
    if (!line) reasons.push(`sign-off check ${check} is missing or has no pass/fail/unknown result`);
  }
  if (!/open unknowns/i.test(text)) reasons.push("sign-off is missing an 'Open unknowns' row");
  if (!/\*?\*?Reviewer:?\*?\*?/i.test(text)) reasons.push("sign-off is missing a Reviewer line");
  return reasons;
}

function waiverProblems(label: string, text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const line of text.split(/\n/)) {
    if (WAIVER_RE.test(line)) hits.push(`${label} waives REA: ${line.trim().slice(0, 200)}`);
  }
  return hits;
}

export function checkReaEvidencePack({ packDir, specText = "", proofText = "" }: ReaPackCheckInput): ReaPackCheckResult {
  const reasons: string[] = [];
  if (!packDir || !existsSync(packDir) || !statSync(packDir).isDirectory()) {
    return { ok: false, reasons: [`evidence pack directory does not exist: ${packDir || "(empty)"}`] };
  }
  const contractPath = join(packDir, "contract.md");
  const signOffPath = join(packDir, "sign-off.md");
  const bundlePath = join(packDir, "rea-evidence-bundle.json");
  if (!existsSync(contractPath)) reasons.push(`missing contract.md in ${packDir}`);
  if (!existsSync(bundlePath)) reasons.push(`missing rea-evidence-bundle.json in ${packDir}`);
  const contract = read(contractPath);
  const signed = `${contract}\n${read(signOffPath)}`;
  if (contract) reasons.push(...signOffProblems(signed));
  reasons.push(...waiverProblems("contract.md", contract));
  reasons.push(...waiverProblems("spec.md", specText));
  reasons.push(...waiverProblems("proof.md", proofText));

  let bundleIds = new Set<string>();
  if (existsSync(bundlePath)) {
    try {
      bundleIds = bundleEvidenceIds(JSON.parse(readFileSync(bundlePath, "utf8")) as unknown);
      if (bundleIds.size === 0) reasons.push("rea-evidence-bundle.json contains no ev_* evidence_id values");
    } catch (error) {
      reasons.push(`rea-evidence-bundle.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const cited = citedEvidenceIds(contract);
  if (contract && cited.length === 0) reasons.push("contract.md cites no ev_* evidence ids");
  for (const id of cited) {
    if (!bundleIds.has(id)) reasons.push(`contract.md cites ${id} but it is not in rea-evidence-bundle.json`);
  }
  for (const ref of citedScreenshotRefs(contract)) {
    if (!resolveExisting(packDir, ref)) reasons.push(`cited screenshot does not exist: ${ref}`);
  }
  return { ok: reasons.length === 0, reasons };
}

export const DEFAULT_REA_EVIDENCE_REL = join(".harness", "initiatives", "bricks-parity-rea-rework", "evidence");

export function locateReaEvidencePack(worktree: string, ticket: string, evidenceField = ""): string {
  if (evidenceField && existsSync(evidenceField)) return evidenceField;
  if (!ticket) return evidenceField;
  const named = join(worktree, DEFAULT_REA_EVIDENCE_REL, ticket);
  if (existsSync(named)) return named;
  return named;
}
