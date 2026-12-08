# Paseo factory nudger

Portable local watcher for the Orchestrator factory. It keeps configured managers alive, auto-approves safe slice-scoped permissions, enforces the **attempt cap**, and carries stuck slices up to the supervisor (Grok bot) and Den. It is not the Paseo Orchestrator plugin; the round cap and stuck hold themselves live in the plugin (`server/factory-stuck-cap.ts`).

Policy (staged rounds + attempt cap): `docs/factory/staged-rounds-and-attempt-cap.md`.

## Run

```bash
node scripts/paseo-nudger/paseo-nudger.mjs --dry-run
node scripts/paseo-nudger/paseo-nudger.mjs --once
```

Windows wrapper: `paseo-nudger.cmd`. macOS/Linux wrapper: `paseo-nudger.sh`.

## Config

First existing file wins: `--config`, env `PASEO_NUDGER_CONFIG`, `config.json`, `config.<platform>.json` (`win32` or `darwin`), then `~/.local/bin/paseo-factory-managers.json`.

Nudge prompts live in `managers.json` (committed). Machine-local **manager agent ids** belong in the config overlay, not in git. Copy `config.win32.example.json` or `config.darwin.example.json` and fill in ids and paths. `~` in example paths means the home directory; expand it in the real file or use an absolute path.

The script defaults:

| | Windows | macOS |
|---|---|---|
| factory home | this Orchestrator repo | this Orchestrator repo |
| log dir | `%LOCALAPPDATA%\paseo-nudge` | `~/Library/Logs/paseo-nudge` |
| Paseo app | `C:\Program Files (x86)\Paseo\` | `/Applications/Paseo.app` |
| hold release | `logDir/attempt-cap-released/<slice-id>` | same, under the log dir |

Mission frontmatter can override caps: `attempt_cap: 6` and `review_fail_cap: 2` in `.harness/factory/missions/<id>/mission.md`. `attempt_cap: off` disables the cap for that mission. A per-slice numeric override can live at `logDir/attempt-cap-overrides/<slice-id>`.


## Alerts

The script logs every tick. It only tries to **wake Den or the QuickPress bot** for:

- failures (for example the Paseo daemon is down)
- blockers that need Den
- merges / PRs ready
- attempt-cap holds
- `stall`: a `run: on` slice with no running seat for 10 minutes (`stallMinutes`); also nudges the manager to continue
- `finished-idle`: nothing is running, workable work exists (a not-yet-started slice whose deps are finished, a slice parked at `run: off` with no hold, or a ship slice ready for merge) and the mission has been idle 10 minutes (`finishedIdleMinutes`); also nudges the manager. Slices with any `hold:` (`no-pr`, `attempt-cap`, ...) are never counted as workable
- `watcher-gap`: this tick found the previous heartbeat older than 6 minutes (`heartbeatMaxMinutes`), so ticks were missed
- `watcher-stalled`: the second scheduled check (`--check-heartbeat`) found `heartbeat.json` older than 6 minutes or missing
- a closed manager is woken with a stay-alive send (3-minute throttle; more than 6 wakes an hour alerts `manager-flapping`)

The same kinds can cover other factory missions later by listing them in `attemptCapMissions` (a config-only change; it does not edit other repos). Default is `quickpress-rea` only. Do not point this at Hearthplay unless that mission lives in this factory home and its own webhook is set.

### Supervisor (Grok bot) and stuck slices

The escalation chain is worker (plugin) > manager > supervisor (Grok bot) > Den. The Grok bot is an app reached by webhook; it acts by telling the managers what to do. Set `supervisor` in the **machine overlay** only (the webhook URL is a credential; never put it in the committed `managers.json`):

```json
"supervisor": { "name": "Grok bot", "id": "<grok bot app id>", "webhook": "<grok bot webhook URL>", "escalateMinutes": 30 }
```

With a supervisor present, every alert is POSTed to its webhook as JSON (`source`, `kind`, `message`, `rules`, and `botId` from `id`), so it always gets its standing rules. A supervisor can instead be a Paseo session (`"paseoAgent": "<agent id>"`, reached with `paseo send`). An `id` with no `webhook` or `paseoAgent` is not a supervisor yet, so alerts go straight to Den. It keeps Den posted. Each new `hold: stuck` slice (written by the plugin's round cap) goes to it once with the slice's `stuck.md`. Den's phone (ntfy or webhook below) gets only the kinds that mean the chain broke: `supervisor-missing`, `supervisor-send-failed`, `stuck-unanswered` (no `resolve` or `escalated` after `escalateMinutes`), `stuck-refused` (the plugin refused a supervisor retry), `manager-missing`, `manager-flapping`, `watcher-gap` and `watcher-stalled`. Without a configured supervisor, every alert goes straight to Den as before.

A `hold: stuck` slice that the manager turns back on is switched off again and its seats stopped, unless it carries `resolve: retry` (the plugin decides whether that retry is allowed). With `round_cap` in a mission's frontmatter, the raw `attempt` cap is skipped for that mission.

### Ship-proven follow-ups and skip debt

A stuck story that ships its proven part leaves skipped tests behind, each tagged `TODO(<follow-up slice id>)`. The nudger keeps them from being forgotten. It finds them with `git grep` on the default branch (`origin/HEAD`, else `HEAD`) of the mission's `repo:` from `mission.md`.

- `ship-proven-merged`: once, when a slice with `ship_proven_used: on` gets `merged`. The message names the PR, the skipped tests and the follow-up slice with its status.
- `skip-debt`: once a day while any follow-up (a slice with `follow_up_of`) is open. The message lists each open follow-up and its skipped tests.
- `followup-stale`: an open follow-up whose `state.md` has not changed for `followUpStaleDays` (default 3). It alerts once until the slice moves again.

All three go through the normal alert path: to the Grok bot when one is configured, otherwise to Den. State is kept in `logDir/followups.json`.

### Setup holds

When the plugin's setup check fails (`preflight:` URLs in mission.md, such as the preview site or the browser debugging port), it holds the slice with `setup_hold` and starts no seat. The nudger sends `setup-blocked` once per hold (keyed by `setup_since`), so the Grok bot can get the setup fixed. A setup-held slice is not reported as a stall. The hold clears itself in the plugin once the URLs answer.

### Infra retries and infra holds

With `infra_retry: on` in a mission, the plugin retries a seat that died on a provider or network error and counts it in the slice's `infra_retries`. The attempt cap counts `attempt` minus `infra_retries` (never below 0), so infra retries can never trip it. After its own cap the plugin puts the slice on `hold: infra`, a provider outage that it releases after 30 minutes. A slice on `hold: infra` gets no stall alert, no manager nudge, no attempt cap and no supervisor escalation.

Outbound delivery (first existing value, never invent an endpoint):

- `botWebhook` — POST the alert JSON (on the Mac, QuickPress alerts used the Quick Builder webhook)
- `ntfyTopic` plus optional `ntfyServer` (default `https://ntfy.sh`) — same ntfy path as the Mac battery phone alert, if you paste that topic in the **local** overlay

If neither is set, the alert is stored only in `logDir/alerts.jsonl` and `logDir/latest-alert.json`, which is why the PC copy did not wake the bot. The first occurrence of an alert always sends immediately. A repeat of the same flagged condition (same kind and slice, even if the message text changes) is not sent again for 30 minutes (`dedupeMinutes`); a new kind or a different slice sends immediately. Manager continue-nudges are throttled to one per mission and reason every 10 minutes.

### Heartbeat and the offline limit

Every tick writes `logDir/heartbeat.json`. A second tiny scheduled task runs `node paseo-nudger.mjs --check-heartbeat --quiet` every 5 minutes and alerts if the heartbeat is missing or older than 6 minutes, which catches a dead or hung nudger. **A powered-off, asleep, or offline PC cannot alert about itself**, and neither check runs then; the only cover for that case is a check on the bot side (the bot noticing the factory has gone quiet). On the next tick after wake, `watcher-gap` records how long the gap was.

### Simulated proof

`scripts/paseo-nudger/paseo-nudger.sim.test.mjs` (runs in `npm test`) builds throwaway factories in a temp dir and runs `paseo-nudger.mjs --simulate --once --config <temp> --fake-agents <file>`. `--simulate` is a dry run that never contacts Paseo, gh, or the network and writes only under the temp `logDir`. It proves each detector fires on its stall and stays quiet on the matching healthy case. Live slices are never read.

Keep secrets in the machine overlay (`~/.local/bin/paseo-factory-managers.json` or `config.win32.json` / `config.darwin.json`), not in the committed `managers.json`.

## PC (already installed)

Point the existing Task Scheduler task `PaseoNudgerLocal` at this script by making `%USERPROFILE%\.local\bin\paseo-nudger-local.cmd` launch `scripts/paseo-nudger/paseo-nudger.mjs`. Keep a short local overlay in `%USERPROFILE%\.local\bin\paseo-factory-managers.json` with this machine's manager ids only.

## Mac pickup

1. Pull this Orchestrator repo and check out the branch that added this folder. PR #271 already landed this folder on main.
2. `.harness/` is git-excluded. After checkout, append the standing-orders bullets from `templates/factory/standing-orders.md` to local `.harness/factory/manager.md` and `.harness/factory/missions/quickpress-rea/mission.md` (add `attempt_cap: 6` and `review_fail_cap: 2` to that mission's frontmatter).
3. Copy `config.darwin.example.json` to `config.darwin.json` (or `~/.local/bin/paseo-factory-managers.json`) and set `factoryHome`, Paseo.app paths if they differ, and this Mac's manager agent ids.
4. Schedule `paseo-nudger.sh --once` every 2 minutes (LaunchAgent or cron). Do not start the Mac Paseo daemon until Den says so if it was deliberately left off.
