---
name: perf
description: Perf playbook for a perf-shaped story - record a baseline over several runs, commit it alone, make the change, then prove it with the same script. Use when the work is to make something faster and the proof is a number, not a feeling.
---

# Perf

Use this when the work is to make a command faster. The claim "it is faster" needs a number measured the same way before and after, and a gain bigger than the noise.

## Steps

1. **Pick a repeatable bench command.** One shell command that does the slow work and exits 0, with no network and no random input. If none exists, write a small script first.
2. **Record the baseline over several runs.** `node {kit}/implement/perf/scripts/bench.mjs --runs 7 --out .harness/perf/baseline.json -- <cmd>`. It warms up once, runs the command 7 times and stores the command, the run times, the median and the noise (half the min-to-max range).
3. **Commit the baseline file alone, before any change.** One commit holding only `.harness/perf/baseline.json`, so the diff shows the number was taken before anything moved.
4. **Make the change.** Keep it small and aimed at what the numbers show is slow.
5. **Compare with the same script.** `node {kit}/implement/perf/scripts/bench.mjs --compare .harness/perf/baseline.json`. It reruns the command and run count stored in the baseline, so nothing about the measure changes. It prints one line: `perf before=<median>ms after=<median>ms change=<±x.x%> noise=±<ms>ms verdict=faster|no-gain`.
6. **Copy that line into `## Evidence`.**

Fallback when the skill is installed globally: `~/.claude/skills/perf/scripts/bench.mjs`.

## Plan

Write the story's `## Proof` as:

**Run:** `node {kit}/implement/perf/scripts/bench.mjs --compare .harness/perf/baseline.json`
**Expect:** perf verdict=faster

## Verdicts

- **faster**: the median fell by more than the larger noise of the two sets. Ship it.
- **no-gain**: the gap is inside the noise, or it got slower. Keep today's code, or say plainly that the change did not help. Never loosen the bar, re-record the baseline after seeing the result, or raise the run count to chase a pass.
