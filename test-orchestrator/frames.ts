// A stack-frame line ("at ...") and the frames that come from the framework or runtime, not the repo's own code.
export const frameLine = /^\s*at\s/;
export const frameworkFrame = /node_modules\/|node:internal|@vitest|vitest\/dist/;
