import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TurnEnded } from "./context-watch";

// The installed Paseo daemon sends plugins an empty `timeline` on every turn end, so a reader that
// counts tools in it counts nothing. These fetch the agent's timeline from Paseo instead.

type Paseo = PluginHandlerContext["paseo"];
type Item = TurnEnded["timeline"][number];

const PAGE_LIMIT = 500;
// Past this the newest PAGE_LIMIT * MAX_PAGES items are kept.
const MAX_PAGES = 20;

// The agent's projected timeline, oldest first. Empty when the fetch fails, so the caller behaves as it does today.
export async function fetchTimeline(paseo: Paseo, agentId: string): Promise<Item[]> {
  try {
    const timeline = paseo.agents.ref(agentId).timeline;
    const items: Item[] = [];
    let page = await timeline.refetch({ direction: "tail", limit: PAGE_LIMIT, projection: "projected" });
    for (let pages = 1; ; pages += 1) {
      if (page.error) return [];
      items.unshift(...page.entries.map((entry) => entry.item as Item));
      if (!page.hasOlder || !page.startCursor || pages >= MAX_PAGES) return items;
      page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: PAGE_LIMIT, projection: "projected" });
    }
  } catch {
    return [];
  }
}

// The event with its timeline filled from `fetch`. An event that already carries a timeline (an older daemon) is returned as is, with no fetch.
export async function withTimeline(event: TurnEnded, fetch: () => Promise<Item[]>): Promise<TurnEnded> {
  if (event.timeline.length > 0) return event;
  return { ...event, timeline: await fetch() };
}
