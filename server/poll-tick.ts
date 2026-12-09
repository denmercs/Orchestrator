/** One poll-timer beat: the merged-PR poll and the initiative tick, each caught on its own so neither can leave an unhandled rejection. */
export async function pollTick(
  loop: { pollMergedPrs: () => Promise<void> },
  initiativeLoop: { tick: () => Promise<unknown> },
  warn: (message: string, error: unknown) => void = console.warn,
): Promise<void> {
  await Promise.all([
    loop.pollMergedPrs().catch((error) => warn("orchestrator: merged-PR poll failed", error)),
    initiativeLoop.tick().catch((error) => warn("orchestrator: initiative loop tick failed", error)),
  ]);
}
