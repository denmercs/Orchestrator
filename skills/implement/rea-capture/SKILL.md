---
name: rea-capture
description: Write the facts files of an evidence pack (settings-after.json and similar) from a capture script and stamp each one in capture-manifest.json, so a file typed or edited by hand can be told from a captured one. Use when an REA scout slice captures browser or editor behavior into an evidence pack.
---

# REA capture stamps

A scout's evidence pack holds facts files: JSON the capture script read from the page or the store. A reviewer cannot tell a captured file from one typed by hand. This skill stamps each captured file, and the pack check compares the stamp with the file.

## Write facts through the helper

`.claude/skills/rea-capture/scripts/write-facts.mjs` (fallback `~/.claude/skills/rea-capture/scripts/write-facts.mjs`) writes the file into the pack and appends `{file, sha256, script, written_at}` to `capture-manifest.json` in the same folder. Writing the same file again replaces its stamp.

```js
import { writeFacts } from "./write-facts.mjs";
writeFacts({ packDir, file: "settings-after.json", data: facts, script: "capture-settings.mjs" });
```

From a shell, pipe the JSON in: `node .claude/skills/rea-capture/scripts/write-facts.mjs <packDir> settings-after.json capture-settings.mjs < facts.json`.

Copy `write-facts.mjs` next to your capture script when the skill folder is not on the script's import path.

## Rules

1. Every facts `*.json` the contract cites is written by a capture script through this helper. Never write one by hand and never edit one after capture: re-run the capture instead.
2. The data written is what the script read back from the page or store after the action, never the value it typed. Record whether each set or type action applied.
3. `unknowns.json`, `capture-viewports.json` and `capture-manifest.json` are pack bookkeeping and need no stamp. `rea-evidence-bundle.json` does need one, because every `ev_*` id the sign-off cites lives in it. Write the exported bundle through the helper too: `node write-facts.mjs <packDir> rea-evidence-bundle.json <export-script> < exported.json`.
4. The plugin checks the stamps when the mission sets `capture_stamps: on` in its mission.md, or when the pack already has a `capture-manifest.json`. A cited facts file or a bundle with no stamp, or whose sha256 no longer matches, fails the pack check and the file is named.
5. A reviewer treats a facts file with no matching stamp as typed, not captured.
6. A step that did not run is written as not run. Write `invoked: true` (or `ran`, `executed`) only with the run's `ev_*` id in `record_evidence_id`: a record in the bundle, of that tool's operation. When the command errors or is missing, write `invoked: false`, keep the error text, and mark every sign-off row that rests on it unknown. Never write a result status (`unchanged`, `pass`, `ok`) next to an error or without a record, and never a placeholder id such as `ev_pending_*`. The pack check fails each of these by name.
