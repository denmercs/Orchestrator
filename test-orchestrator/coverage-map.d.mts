export type V8Script = { url: string; source?: string; functions: { functionName: string; ranges: { startOffset: number; endOffset: number; count: number }[] }[] };
export function hitsOf(scripts: V8Script[], options: { root: string; sourceMapOf?: (script: V8Script) => unknown }): { functions: string[]; lines: string[] };
