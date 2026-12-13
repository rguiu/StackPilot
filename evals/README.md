# Evals

A small, honest eval harness for StackPilot. It runs real sessions through the
CLI, so it measures the harness and the model together — including cost.

## Run

```bash
# Runs src/ through tsx so a stale dist/ can never skew results.
npm run eval

# One task, a specific model, or a custom suite.
npm run eval -- --filter cache
npm run eval -- --model claude-sonnet-4-5
npm run eval -- --suite evals/smoke.json --out evals/baselines/2026-12-13.json
```

Each task is a prompt plus deterministic graders. The runner records pass/fail,
per-task cost, tokens, duration, and the transcript (truncated) in
`evals/results/<timestamp>.json`.

## Baseline workflow

Capture a static snapshot with:

```bash
npx tsx src/cli/main.ts audit --json > evals/baselines/harness-<date>.json
```

For behavior:

1. Run the suite on the current harness and save it:
   `npm run eval -- --out evals/baselines/before.json`
2. Change one harness variable (prompt rule, tool description, compaction
   policy, budget).
3. Re-run and compare. A change that lowers cost and leaves accuracy flat is a
   win.

Track `pass@1` (first-try success) and cost per task. For consistency-sensitive
behavior, run the suite three times and look at the worst run, not the best.

## Adding a task

Append to `evals/smoke.json` (or create another suite):

```json
{
  "id": "my-task",
  "prompt": "Do X and reply with only Y.",
  "timeoutMs": 180000,
  "graders": [{ "type": "contains", "value": "Y" }]
}
```

Graders:

| Type          | Meaning                                      |
| ------------- | -------------------------------------------- |
| `contains`    | Case-insensitive substring                   |
| `notContains` | Case-insensitive substring must be absent    |
| `regex`       | Regular expression (default flag `i`)        |
| `maxCost`     | `turn_end.costUsd` must be at or below value |
| `minChars`    | Response must be at least N chars            |

Prefer outcome checks over exact tool sequences. If two domain experts could
disagree on whether an answer passes, the task is ambiguous — tighten it.

## Notes

- Evals create normal sessions under `~/.stackpilot/projects`. They are real
  runs; they cost money and may use your configured model.
- Cost is only tracked when a `[pricing.*]` table is configured. `maxCost`
  checks are skipped when `costUsd` is null rather than failing every task.
- `--yolo` is used so read-only tasks never block on a permission prompt. Do
  not put destructive tasks in a suite you run unattended.
- Public benchmarks are not included. Use tasks drawn from your own recorded
  failures — they are more representative and less likely to be contaminated.
