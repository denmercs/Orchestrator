import type { VetoItem } from "../shared/veto-list";

const TAG: Record<VetoItem["kind"], string> = { activated: "Activated", rewritten: "Rewritten", promoted: "Promoted" };

// What one row of the veto list shows: the kind as a tag, the phrase as the text, and one muted line of facts.
export function vetoRow(item: VetoItem): { tag: string; text: string; meta: string } {
  return {
    tag: TAG[item.kind],
    text: item.phrase,
    meta: [item.category, item.area ?? "no area", `${item.count}×`, item.at].filter(Boolean).join(" · "),
  };
}
