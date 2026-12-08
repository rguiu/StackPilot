# Benchmarks

The numbers behind the cost claims. Recorded by `scripts/bench.ts`, which runs a
fixed 10-task suite through the real turn loop and reports `TurnStats` — the
same figures `/usage` shows, not a proxy's estimate.

```bash
# Harness smoke test: scripted model, no API key, no spend.
npm run bench:smoke

# Record a real baseline (costs money; pick a model you can afford).
npm run bench -- --out benchmarks/baseline.json

# Compare a later run against it.
npm run bench -- --baseline benchmarks/baseline.json --out benchmarks/last.json

# Code-mode fixture: one task, two strategies, scripted, no key needed.
npm run bench -- --dry-run --codemode both   # writes both files below, paired
npm run bench -- --dry-run --codemode off    # M0: one direct tool call per turn
npm run bench -- --dry-run --codemode hard   # M2: one Run script
```

## Files

| File                     | Meaning                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `dry-run.json`           | Scripted transport. Proves the harness works in CI. **Not a cost baseline** — the numbers are fixtures.                                 |
| `baseline.json`          | To be recorded by the maintainer on real provider. Not committed yet: no measured baseline exists, so no cost comparison can be quoted. |
| `last.json`              | Most recent local run (git-ignored).                                                                                                    |
| `codemode-off.json`      | Code-mode fixture, M0 arm: default tool set, one direct tool call per turn.                                                             |
| `codemode-hard.json`     | Code-mode fixture, M2 arm: `[codemode] mode = "hard"`, one `Run` script.                                                                |
| `codemode-comparison.md` | M0 vs M2 round-trips and context, with the caveat that the model is scripted there.                                                     |

## The code-mode fixture

`--codemode` replaces the 10-task suite with one task performed two ways, and
substitutes a fixed plan of assistant turns for the model
(`src/bench/scripted.ts`), so the arms differ only in strategy:

- **M0** — the chatty pattern: 4 turns, each with one direct `Glob`/`Read`/`Grep`
  call, then the answer. 5 requests.
- **M2** — one `Run` call whose script does the same three reads in the sandbox
  and returns a compact object, then the answer. 2 requests.

Both arms read the same files and print the same answer, so the numbers measure
the mechanism, not the answer. Read `codemode-comparison.md` before quoting
them: **the model is scripted**, so this shows what one round-trip-per-step
costs versus one script, and says nothing about whether a real model would
write, or choose, the script.

It runs in **build** mode (the one exception to the plan-mode rule below),
because the `Run` tool is deliberately not plan-safe. The permission callback
allows `Run` and refuses everything else, and every tool the fixture uses is
read-only.

`--codemode` requires `--dry-run`. Without the flag the harness behaves exactly
as it did before.

## Why there is no baseline yet

Recording one requires spending real money on a real provider, and a baseline
from a local Ollama model would not be comparable to an Anthropic run. Until
`baseline.json` exists, treat every cost claim in the docs as a hypothesis:

- "~30% cache-write savings" from progressive tools
  ([OPTIMIZATION_IDEAS.md](../docs/OPTIMIZATION_IDEAS.md#1-minimal-tool-loading-highest-roi))
- "−15% cost per task" from the roadmap's success metrics
  ([plan/05-roadmap.md](../docs/plan/05-roadmap.md))

[SESSION_REVIEW_2026-12-07.md](../docs/SESSION_REVIEW_2026-12-07.md) §2 is the
first measured data point against the first claim, and it points the other way
for short sessions: one mid-session tool activation cost 21.5% of that session's
spend. Warm-starting the common tools (`warmStartTools`, default `auto`) is the
fix; this suite is how you prove it worked.

## Reading a report

`totals.hitRate` is `cached / (cached + fresh + cacheWrite)` over the whole
suite, so it includes the unavoidable first-request write per task. `freshInput`
is the number to watch for the warm-start question: a mid-suite tool activation
shows up as a spike in one task's `freshInput` with a matching drop in
`cachedInput`, exactly like request 8 in the session review.

Tasks run in **plan mode**, so write tools are refused and the suite cannot
damage the checkout it measures.
