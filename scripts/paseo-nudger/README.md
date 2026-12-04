# Paseo factory nudger

Portable local watcher for the Orchestrator factory. It keeps configured managers alive, auto-approves safe slice-scoped permissions, and enforces the **attempt cap**. It is not the Paseo Orchestrator plugin; do not edit plugin source to change this policy.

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
