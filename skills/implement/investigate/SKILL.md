---
name: investigate
description: >
  Starts from a live symptom and ends at one confirmed cause with a failing test.
  Use when the work begins with a failing URL, a production error, a log line or
  a pasted stack trace and nobody has reproduced it locally yet. Reads only; it
  never writes to production. Hands off to bugfix.
---

# Investigate

Go from a production symptom to one confirmed cause and a failing test, then hand off to `bugfix`.

## Steps

1. **Record the symptom exactly** as given: the URL, the status or message, the log line or stack trace, the time and who saw it. Paste it verbatim. Do not tidy it or fill gaps.
2. **Reproduce it read-only.** Request the URL with GET or HEAD, and read the logs or traces with the log tool the repo's docs name. Note what you saw and when. If you cannot reach them, follow When you cannot see.
3. **State up to three hypotheses**, each with the evidence that would rule it out. Fewer is fine. Do not pad.
4. **Check them one at a time**, cheapest first. Say what you looked at and what it showed. Drop a hypothesis the moment its rule-out evidence appears.
5. **Stop at one confirmed cause**, with the evidence quoted: the log line, the response, the code line. If two causes still fit, keep checking.
6. **Write the failing test** locally at the closest real seam to the cause. Run it and confirm it fails for that cause. If no seam reproduces the cause, say so and skip the test; do not write a shallow one.
7. **Hand off to `bugfix`** with the symptom, the confirmed cause, the quoted evidence and the failing test, or why there is none. The fix is its job, not yours.

## Never change production

- Never change production data or config: no edits, deploys, restarts, flag flips or console commands.
- Never run a write request against a production host: no POST, PUT, PATCH or DELETE, and no form submit.
- If the only way to reproduce is a write, stop and say so. Name the write you would need and leave the next move to a human.

## When you cannot see

If the logs, traces or host are out of reach (no access, no docs, a timeout), report:

- what you could not see, and why;
- the next thing a human should check, as one concrete step.

Never guess a cause to fill the gap. An unconfirmed cause stays a hypothesis.

## Web symptoms

When `run-the-app` exists, reproduce a web symptom with it so the evidence file comes from a script, not from memory:

```bash
node .claude/skills/run-the-app/scripts/run-the-app.mjs --url <failing-url> --slug <symptom> --wait-for "<selector>" --allow-host <host>
```

Fallback when the skill is installed globally: `~/.claude/skills/run-the-app/scripts/run-the-app.mjs`.

Read-only means no `--journey`: a journey that clicks or submits anything can write to production. Quote the evidence file in step 5.
