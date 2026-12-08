export function nodeStub(dir: string, name: string, source: string): string;
export function canSymlink(): boolean;
export const SKIP_NO_SYMLINKS: string | false;
export function withHome(dir: string): () => void;
