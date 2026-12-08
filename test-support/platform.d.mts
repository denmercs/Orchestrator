export function nodeStub(dir: string, name: string, source: string): string;
export function canSymlink(): boolean;
export const NO_SYMLINKS: string;
export function withHome(dir: string): () => void;
