// The Activity section: what you and the loop did, newest first. Render only; the wording comes from the server.
import { html, useState } from "../vendor/htm-preact-standalone.module.js";

// The localStorage key holding when the person last had this section open.
export const SEEN_KEY = "orchestrator.activity-seen";

// Entries newer than the last visit; with no visit recorded, every entry is new.
export const unseenCount = (entries, seen) => (seen ? entries.filter((e) => Date.parse(e.at) > Date.parse(seen)).length : entries.length);

const WHO = [["you", "You"], ["loop", "Loop"]];

const when = (at) => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// A story id links to its page when the entry's initiative is one the board lists (that gives the repo).
const storyHref = (base, entry, initiatives) => {
  const initiative = entry.story && entry.initiative ? initiatives.find((i) => i.slug === entry.initiative) : null;
  return initiative ? `${base}story/${encodeURIComponent(entry.story)}?repo=${encodeURIComponent(initiative.repo)}&initiative=${encodeURIComponent(initiative.slug)}` : null;
};

export const Activity = ({ entries, initiatives, base }) => {
  const [who, setWho] = useState(null);
  const shown = who ? entries.filter((e) => e.who === who) : entries;
  return html`
    <section aria-label="Activity">
      <h2>Activity</h2>
      <div class="actions">${WHO.map(([id, label]) => html`<button class="chip" key=${id} aria-pressed=${who === id} onClick=${() => setWho(who === id ? null : id)}>${label}</button>`)}</div>
      ${shown.length === 0 ? html`<p class="empty">Nothing yet.</p>` : html`<ul class="activity">${shown.map((e, i) => {
        const href = storyHref(base, e, initiatives);
        return html`<li key=${i}><span class=${`chip ${e.who}`}>${e.who === "you" ? "You" : "Loop"}</span> <span>${e.text}</span>${href ? html` <a href=${href}>${e.story}</a>` : ""} <span class="meta">${when(e.at)}</span></li>`;
      })}</ul>`}
    </section>`;
};
