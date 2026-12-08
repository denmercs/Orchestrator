// Jest loads the setup file for its side effects; `disconnect` closes the inspector session it opened (for tests that load it outside Jest).
export function disconnect(): void;
