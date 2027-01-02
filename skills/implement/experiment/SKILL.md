---
name: experiment
description: Run a two-arm experiment on the replay corpus and ship its verdict file, not code. Use for a story with shape experiment, or when asked to test whether a prompt, skill, model or agent setting beats today's. State the hypothesis and pass bar first, run both arms, read the verdict, copy it to docs/experiments.
---

# Experiment

An experiment story answers a question with numbers. Its deliverable is a verdict file in `docs/experiments/<name>.md`. It ships no product code unless the verdict says to.

## Steps

1. **State the question before running anything.** Write `<root>/.harness/replay/experiment.json` and commit nothing else yet:

   ```json
   {
     "name": "short-run-name",
     "hypothesis": "one sentence: B does X better than A, because Y",
     "passBar": { "metric": "caught", "better": "higher", "minDelta": 2, "minRounds": 20 },
     "arms": [
       { "name": "A" },
       { "name": "B", "prompt": "extra review text", "skill": "kit-skill-name", "model": "model-id", "config": {} }
     ]
   }
   ```

   - `metric` is one of `caught`, `wrongNew`, `costMedian`, `tokensMedian`. `better` is `higher` or `lower`. `minDelta` is the smallest gap that counts. `minRounds` defaults to 20 complete rounds per arm.
   - Exactly two arms, A the baseline, B the change. Arm names have no whitespace, `|` or `:`. An arm may set `brief`, `prompt`, `skill`, `model` or `config` (any agent config field); a field left out stays as today. `model` is a model id (`opus`, which keeps today's provider) or a qualified `provider/model` (`cursor/grok-4.7`); it sets the agent's `provider`. Use `config` for the rest, for example `thinkingOptionId`.
   - Do not change the pass bar after you have seen any result. A different bar is a new experiment with a new name.
2. **Start both arms** by writing the start file `~/.orchestrator/replay-start.json` with `{"root": "<abs repo root>"}` (optional `costCap`, `controls`). The plugin picks it up within about 5 seconds and writes the outcome to `~/.orchestrator/replay-start.result.json`; a bad `experiment.json` is an error there and no run starts.
3. **Wait for the `finished` line** in `<root>/.harness/replay/<name>/run.log`. Poll the file; do not read the verdict from a half-finished run. The `finished` line always comes. A ", stopped by the cost cap" or ", stopped by the usage limit" suffix on it means expect `not enough sample` below.
4. **Run the verdict:** `(cd scripts && node agent-memory/verdict.mjs --run <name>)` (from the repo root). It writes `<runDir>/verdict.md` and never touches the committed memory verdict.
5. **Copy the verdict** to `docs/experiments/<name>.md` and open the PR with it. Add a line of your own below it saying what you recommend.
6. **Ship no code** unless the verdict says to (`B passes`) and the story asks for it; then it is a separate story.

## The four verdicts

- **B passes**: B beat A by at least `minDelta` in the better direction, on enough rounds. Record it. Recommend adopting B, and file a follow-up story to make the change; do not make it here.
- **B fails**: B moved the metric the wrong way by at least `minDelta`. Record it, keep today's setting, and say what B cost or broke.
- **no difference**: the gap is under `minDelta`. Keep A: a change with no measured gain is not worth its upkeep. Do not lower `minDelta` to rescue it.
- **not enough sample**: an arm has fewer than `minRounds` complete rounds, or the metric has no value. Do not conclude anything. Rerun with a larger `costCap` or more `controls` (done pairs are skipped), or say the corpus is too small for this question.
