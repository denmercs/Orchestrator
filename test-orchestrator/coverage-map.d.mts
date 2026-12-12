export type V8Script = { url: string; source?: string; functions: { functionName: string; ranges: { startOffset: number; endOffset: number; count: number }[] }[] };
export function hitsOf(scripts: V8Script[], options: { root: string; sourceMapOf?: (script: V8Script) => unknown }): { functions: string[]; lines: string[]; blocks: string[] };
export function blocksOf(scripts: V8Script[], options: { root: string; sourceMapOf?: (script: V8Script) => unknown }): string[];
export function blocksFromCoverage(
  result: (V8Script & { scriptId: string })[],
  options: { root: string; getSource: (scriptId: string) => Promise<string> },
): Promise<string[]>;
