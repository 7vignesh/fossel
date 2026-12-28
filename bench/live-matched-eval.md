# Bounded live matched coding-task comparison (#293)

This is a small live check, run once, of whether Fossel memory changes real coding outcomes. It compares three conditions with the same client, model, settings and task wording. Each condition ran once per task, so there are six runs in total. That sample cannot support claims about variance or about all users.

Harness: [`live-matched-eval.ts`](live-matched-eval.ts). Sanitized snapshot: [`results/live-matched-eval.json`](results/live-matched-eval.json). The harness is opt-in and calls a real model, so it is not part of CI.

## Environment and controls

- Client: Kiro CLI 3.14.0, V3 engine, headless (`--no-interactive`), with the user's existing stored login. Each run had its own empty `KIRO_HOME`, and no credentials or trust records were copied. Workspace trust was set per launch with `--workspace-trust trusted`.
- Model: `claude-haiku-5.5` in every run. Trusted tools were `fs_read,fs_write,@fossel`, the same in all conditions. The shell tool was denied in every run (3 or 4 denials per run).
- OS: Windows x64, Node v22.21.1. Fossel commit: `02b6320` (origin/main).
- Isolation: each run got a fresh synthetic git repo (`shop-app`), its own SQLite DB and hook-state directory, and a temp workspace that was deleted after the run.
- Memory corpus (Fossel conditions only): six generic convention distractors plus one task-specific convention per task. Without that convention the task is ambiguous: price display format for `price`, and the error type, `attempts`/`cause` and the 1-based attempt argument for `retry`.
- Conditions:
  - `none`: no Fossel.
  - `manual-mcp`: workspace `.kiro/settings/mcp.json` registers Fossel, and there are no hooks, so the model must decide to call a tool.
  - `agentic`: `fossel init`-equivalent Kiro hooks with `topicRecall: true` and `startupHandoff: true`, and no MCP.
- Verification: hidden `node:test` files were copied in only after the client exited. Reference implementations pass them, and the `none` baseline output fails them.
- Order was counterbalanced across tasks: price ran none → manual → agentic, and retry ran agentic → none → manual.

## Results

| # | Task | Condition | Hidden tests | Fossel retrieval observed | Credits | Wall time |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | price | none | **fail** (`$12.50` vs `EUR 12.50`) | n/a | 0.0274 | 30.1 s |
| 2 | price | manual-mcp | **pass** | Model loaded and called `get_context`. The first call failed because the tool was not loaded yet, then it loaded and succeeded. Both task memories were accessed (count 2 each). | 0.0421 | 33.3 s |
| 3 | price | agentic | **pass** | No tool calls. Hook context delivered both task memories (access count 1 each), and the model used the `EUR` convention. | 0.0345 | 41.6 s |
| 4 | retry | agentic | **pass** | No tool calls. Hook context delivered only the retry memory (retry 1, price 0), and the model implemented `RetryExhaustedError`. | 0.0328 | 39.6 s |
| 5 | retry | none | **fail** (rethrows last error, no attempt number) | n/a | 0.0298 | 34.8 s |
| 6 | retry | manual-mcp | **fail** (same as none) | Model called `get_context` through `tool_call` before loading it, got "has not been loaded yet", and did not retry. No memory was accessed (counts 0). | 0.0278 | 30.9 s |

Totals: none 0/2, manual MCP 1/2, agentic 2/2. All six client runs ended `success/end_turn` with exit 0. Total spend was 0.194 credits, plus 0.034 for one excluded pilot run.

## What the evidence does and does not show

- **Model-visible hook delivery is inferred, not directly observed.** Kiro's headless stream does not include the injected hook context, so no transcript shows the delivered text. Each layer has its own evidence:
  - *Configuration:* `.kiro/hooks/fossel.json` and `.fossel/config.json` were written before the run.
  - *Invocation:* one hook-state file was written per agentic run.
  - *Output:* DB access counts show which memories Fossel selected and emitted (run 3: both task memories; run 4: retry only).
  - *Model-visible delivery (indirect):* in runs 3 and 4 the model made no Fossel tool calls, yet its code followed a convention that existed only in the Fossel DB and that the `none` runs did not follow. That is strong indirect evidence that the hook output reached the model, but it was not observed directly.
- **Manual MCP retrieval is directly observed.** The stream records the `get_context` tool calls and their success or failure status.
- **Manual MCP depends on the model's choice to call a tool and on deferred tool loading in this Kiro version.** It succeeded once and failed once at the same step. This is the failure mode agentic hooks remove. It is a real observed failure, not a harness error.
- **Unrelated memory retrieval:** in run 3 the agentic condition also surfaced the unrelated retry memory, while run 4 surfaced only its own topic. Manual `get_context` in run 2 returned both. Neither extra memory changed the outcome.
- **Cost:** credits come from the client's own `meteringUsage` events. Token counts are not reported by Kiro in headless stream output, so they were not estimated. With one run per cell, the credit differences between conditions cannot be interpreted.

## Limitations

- One run per task per condition, a single model, one client and two small synthetic tasks. The results are directional only, with no variance estimate and no extrapolation to other users, repos or models.
- The tasks were built so that the memory carries information the code does not. That measures retrieval-to-action plumbing, not whether memory helps on typical tasks.
- The shell was denied, so models could not run their own tests. This was the same in all conditions.
- The manual MCP outcome depends on how Kiro 3.14.0 defers MCP tool schemas. Other clients or versions may differ.
- Codex was not used, to conserve usage. Claude Code live acceptance (#287) remains blocked.

## Reproducibility

The task prompts, memory corpus, fixture repo and hidden tests are all defined in [`live-matched-eval.ts`](live-matched-eval.ts), and the hidden tests are deterministic. Before the six runs, both hidden tests were checked against reference implementations, which passed 2/2, and against the pilot's no-Fossel output, which failed 2/2. Model outputs are nondeterministic, so rerunning reproduces the setup and the verification, not the exact outcomes.

## Reproduce

```powershell
npm run build
$env:KIRO_EVAL_MODEL = "claude-haiku-5.5"
npx tsx bench/live-matched-eval.ts <outDir>            # all six runs
npx tsx bench/live-matched-eval.ts <outDir> retry:none # a single run
```

Raw stream transcripts and produced files are written to `<outDir>` and are not committed.
