export type RuntimeLogEntry = { kind: "CONSOLE" | "NETWORK"; text: string };
export function watchPage(page: unknown, blocked: Set<string>): RuntimeLogEntry[];
export function annotate(testInfo: { annotations: { type: string; description?: string }[] }, entries: RuntimeLogEntry[]): void;
