# PC multi-mission factory (Orchestrator home)

Orchestrator is the **factory home**: `.harness/factory/` lives in this repo. Product work runs in each mission’s `repo:` checkout; **manager agents stay cwd Orchestrator** so factory paths resolve.

## Missions on PC (QuickPress)

| Mission | Purpose | Typical `repo:` |
|---------|---------|-----------------|
| `quickpress-rea` | Bricks parity / REA scouts, plugin gates | QuickPress-wave1-mapper |
| `quickpress` | Product work without REA gates | wiscodes-QuickPress |

Each mission may set `manager:` in `mission.md`. The tick steers that agent; unset falls back to `manager.md`.

## Install a new mission from template

Local `.harness/` is git-excluded on most machines. Copy the template, then spawn the manager:

```powershell
$factory = "$env:USERPROFILE\Desktop\Projects\Orchestrator\.harness\factory"
Copy-Item -Recurse -Force `
  "$env:USERPROFILE\Desktop\Projects\Orchestrator\templates\factory\missions\quickpress" `
  "$factory\missions\quickpress"
node "$env:USERPROFILE\Desktop\Projects\Orchestrator\scripts\spawn-factory-mission-manager.mjs" quickpress
```

The spawn script writes `manager:` on the mission file when Paseo creates the agent.

## Manager rules

1. **cwd** = Orchestrator (use the Orchestrator Paseo workspace, not Sulti).
2. **Env** `ORCHESTRATOR_FACTORY_MANAGER=1` so the plugin attaches the factory manager prompt.
3. **Labels** `kind=factory-manager` and `factory-mission=<mission-id>`.
4. Do not point managers at product repos if factory files remain under Orchestrator.

See `scripts/spawn-factory-mission-manager.mjs` and `docs/factory/plan.md` (per-mission `manager` and `repo` frontmatter).

## Staged rounds and attempt cap

Standing policy for stuck stories and the hard attempt cap lives in [staged-rounds-and-attempt-cap.md](./staged-rounds-and-attempt-cap.md). The portable nudger is `scripts/paseo-nudger/`. Local `.harness/` still needs the standing-orders bullets from `templates/factory/standing-orders.md` on each machine.
