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

## PC (already installed)

Point the existing Task Scheduler task `PaseoNudgerLocal` at this script by making `%USERPROFILE%\.local\bin\paseo-nudger-local.cmd` launch `scripts/paseo-nudger/paseo-nudger.mjs`. Keep a short local overlay in `%USERPROFILE%\.local\bin\paseo-factory-managers.json` with this machine's manager ids only.

## Mac pickup

1. Pull this Orchestrator repo and check out the branch that added this folder. Do not merge to main until Den says so.
2. `.harness/` is git-excluded. After checkout, append the standing-orders bullets from `templates/factory/standing-orders.md` to local `.harness/factory/manager.md` and `.harness/factory/missions/quickpress-rea/mission.md` (add `attempt_cap: 6` and `review_fail_cap: 2` to that mission's frontmatter).
3. Copy `config.darwin.example.json` to `config.darwin.json` (or `~/.local/bin/paseo-factory-managers.json`) and set `factoryHome`, Paseo.app paths if they differ, and this Mac's manager agent ids.
4. Schedule `paseo-nudger.sh --once` every 2 minutes (LaunchAgent or cron). Do not start the Mac Paseo daemon until Den says so if it was deliberately left off.
