# Code mode: M0 vs M2 on one task

**Scripted model — this measures the mechanism (round-trips and context), NOT whether a real model would choose `Run` when offered.**

Recorded 2026-12-07 on branch `feat/poc-agent-runtime-ui`, working tree only
(uncommitted). Both arms came from a single paired invocation
(`npm run bench -- --dry-run --codemode both`), so they saw the same repository,
the same session configuration and the same `git status` — the system prompt
embeds `git status`, so two separate invocations would not be like-for-like.

| Artefact                 | What it is                                    |
| ------------------------ | --------------------------------------------- |
| `codemode-off.json`      | M0 arm: default tool set, direct tool calls   |
| `codemode-hard.json`     | M2 arm: `[codemode] mode = "hard"`, one `Run` |
| `codemode-comparison.md` | This file                                     |

## The task

> Find the file that implements the agent turn loop and list the context policy
> functions it calls.

Both arms read the same real files (`src/core/loop.ts`, `src/core/policies.ts`)
and produce the same answer text (152 chars, identical in both arms, so the
answer is not what the difference reflects):

> src/core/loop.ts implements the turn loop. It calls pageToolResults,
> deduplicateReadResult, evictOldResults and turnsExceeded from
> src/core/policies.ts.

**M0 plan** (`src/bench/codemode.ts`, `M0_PLAN`) — the realistic chatty pattern,
one direct tool call per assistant turn:

1. `Glob { pattern: "**/loop.ts", path: "src" }`
2. `Read { file_path: "src/core/loop.ts", limit: 40 }`
3. `Grep { pattern: "^export (function|const)", path: "src/core/policies.ts", output_mode: "content" }`
4. `Read { file_path: "src/core/policies.ts", limit: 30 }`
5. answer

**M2 plan** (`M2_PLAN`) — one `Run` call whose script does the same three reads
inside the sandbox, filters them itself and returns a compact object. The tool
actually returned:

```json
{
  "loopPath": "src/core/loop.ts",
  "imports": [
    "import { reduce } from \"./reducer.js\";",
    "import { runCompact } from \"./compact.js\";",
    "import { applyCacheControl, type CacheLedger } from \"./cache.js\";",
    "import { computeCostUsd, resolveRates, formatUsd } from \"./cost.js\";",
    "import { pageToolResults, type SessionState } from \"./policies.js\";",
    "import { runHook, type HookConfig } from \"./hooks.js\";"
  ],
  "policies": [
    "export function pageToolResults(",
    "export function deduplicateReadResult(",
    "export function evictOldResults(",
    "export function turnsExceeded(messages: Message[], maxTurns: number): boolean {"
  ]
}
```

## The numbers

Per run, from `TurnStats` (the same counters `/usage` shows) plus the measured
request payloads:

| Metric                      |  M0 (off) | M2 (hard) |              Δ |
| --------------------------- | --------: | --------: | -------------: |
| API requests (round-trips)  |     **5** |     **2** |         −60.0% |
| Input tokens (all requests) | **11873** |  **2803** |     **−76.4%** |
| … of which cache read       |       n/a |       n/a |            n/a |
| … of which cache write      |       n/a |       n/a |            n/a |
| Final context tokens        |  **2963** |  **1617** |         −45.4% |
| Output tokens               |       176 |       247 |         +40.3% |
| Wall-clock (single sample)  |     23 ms |     37 ms | +60.9% (noise) |
| Tool calls (top level)      |         4 |         1 |           −75% |
| Tool calls (inside sandbox) |         0 |         3 |  +3 (see note) |
| Final answer size           |    152 ch |    152 ch | 0% (by design) |
| Cost                        |       n/a |       n/a |            n/a |

**Why the n/a's**

- **Cache read / cache write**: a provider reports those counters, and there is
  no provider in a scripted run. The scripted stream reports 0, which is truthful
  ("nothing was cached") but is not a measurement, so it is shown as n/a and the
  hit rate in both JSON files is meaningless. What _is_ measured is the total
  prompt sent, which is an upper bound on billed input when nothing is cached.
  A real run would cache most of the 5,367-char M0 prefix after request 1, so
  the real M0 dollar cost is lower than "11,873 input tokens" implies — the
  round-trip count (5 vs 2) is the metric that does not move under caching.
- **Cost**: no pricing for the `scripted` model, and no model was called.
- **Tool calls inside the sandbox**: the script made 3 real read-only tool calls
  (`Glob`, `Read`, `Grep`). `SandboxRunResult.calls` counts them, but `Run` does
  not surface that count in its `ToolResult`, so they are absent from
  `TurnStats`/the report. The "3" above is read off the script, not measured.
- **Wall-clock**: one sample per arm, dominated by the same tool work in both
  arms (two file reads, one directory walk, one `rg` spawn — M2 runs them inside
  one request). The 23→37 ms difference is noise at this scale and must not be
  quoted as M2 being slower. The sandbox's `node:vm` context creation is the only
  extra work M2 does.

## Where the tokens went

`chars/4` estimate over the exact payloads (system + tools + messages) that were
handed to the transport. Raw chars are in both JSON files under
`requestsDetail`, so every row below is checkable.

| Arm | req | system | tools | messages | ≈ tokens |
| --- | --: | -----: | ----: | -------: | -------: |
| M0  |   1 |  5367c | 2083c |     189c |     1910 |
| M0  |   2 |  5367c | 2083c |     476c |     1982 |
| M0  |   3 |  5367c | 2083c |    2330c |     2445 |
| M0  |   4 |  5367c | 2083c |    2839c |     2573 |
| M0  |   5 |  5367c | 2083c |    4400c |     2963 |
| M2  |   1 |  3757c |  797c |     189c |     1186 |
| M2  |   2 |  3757c |  797c |    1913c |     1617 |

Splitting the 36,274-character difference between the arms:

| Source                                                         |      chars |  ≈ tokens | share |
| -------------------------------------------------------------- | ---------: | --------: | ----: |
| Stable prefix re-sent (5 requests instead of 2, smaller in M2) |     28,142 |     7,036 |   78% |
| Conversation (tool results the model must carry)               |      8,132 |     2,033 |   22% |
| **Total**                                                      | **36,274** | **9,069** |  100% |

So ~78% of the win is "the same prefix is billed once per round-trip, and M2
makes two round-trips"; only ~22% is the compact evidence. (Per-request counts
round up, so the parts sum to 9,069 against the measured 11,873 − 2,803 = 9,070.)
The prefix is also 1,610c smaller in M2, and that is a property of hard mode
rather than of `Run`: hard mode advertises no deferred tools at all (the
catalogue alone measured 1,490c with 8 entries in a probe that omitted
`ReadMore`), and the tool schemas shrink by 1,286c (one `Run` schema instead of
`Read`+`Grep`+`Glob`).

Two asymmetries worth knowing about, neither of which moves these numbers:

- `Run`'s inner calls go through `executeTool` directly, so they skip the turn
  loop's paging and read-dedup policies that a direct `Read` gets. No file is
  read twice in this fixture, so nothing was deduplicated; on a task that
  re-reads a file, M0 would get a placeholder and M2 the full text.
- The script in `M2_PLAN` was written by hand. It is the ideal case: a real
  model's first script is not guaranteed to be correct.

## Blocker found: hard mode handed `Run` an empty namespace

As delivered in the working tree, `applyCodeMode` disables every tool except
`Run` via `registry.setEnabled(["Run"])`, and `createRunTool` built its namespace
by skipping any tool where `!registry.isEnabled(name)`. In `hard` mode — the only
mode that needs the namespace — it was therefore empty:

```
$ npx tsx <probe>            # before the fix
schemas [ 'Run' ]
ns probe: undefined/undefined/undefined
```

`typeof ns.Read`, `ns.Grep` and `ns.Glob` were all `undefined`, so every hard-mode
script would have failed with a TypeError. The M2 arm could not have been
measured at all. Fixed in `src/tools/run.ts` by dropping the `isEnabled` gate and
letting `[codemode].allow` be the single gate it is documented to be
(`src/runtime/sandbox.ts` already says the allow list is the control). After the
fix the same probe prints `function/function/function` and
`src/bench/codemode.test.ts` pins it as a regression test. This is a change to
the uncommitted feature, not to the benchmark: without it the feature has no
working configuration.

## Verdict

On this task the mechanism does exactly what it claims. One `Run` script costs
**2 API round-trips instead of 5** and **≈2,800 instead of ≈11,900 input
tokens (−76%)**, ending the turn holding 1,617 instead of 2,963 tokens of
context, for ≈70 extra output tokens because the model has to write the script
rather than three short tool calls. Four fifths of the context saving is
structural — the 7.4 KB stable prefix is sent twice instead of five times — so it
grows with the number of steps a task needs and shrinks as the prompt prefix
gets smaller. What this does **not** show: that a real model writes a correct
script on the first try, that it prefers `Run` when both are offered (so `soft`
mode might buy nothing), or that the win survives a wrong script — a single
failed script costs a retry round-trip, and two retries turn a 2-request win
into a 4-request loss on a task this small. Measuring that needs a real provider
and `ANTHROPIC_API_KEY`, which this machine does not have.

## Reproducing

```bash
npm run bench -- --dry-run --codemode both    # writes both JSON files
npm run bench -- --dry-run --codemode hard    # one arm only
```

`--codemode` requires `--dry-run`: the plan of assistant turns _is_ the model for
this fixture, so pointing a real provider at it would cost money and measure
nothing. Without the flag the harness behaves exactly as before.

Re-running later will not reproduce the character counts exactly: the system
prompt embeds `git status`, so any untracked or modified file moves them by a few
dozen characters. That is why `--codemode both` exists. Compare the paired
quantities — request counts, the per-request token table, and the 78/22 split —
rather than the absolute prefix size.

---

# LIVE arm — 2026-12-08

**Real model, real provider: `deepseek-v4.1-flash:cloud` via the Ollama/OpenAI-compatible
transport (routed through the aap proxy). One paired invocation:**
`npm run bench -- --codemode both`. No Anthropic key required.

| Metric                   |   M0 (off) |  M2 (hard) |        Δ |
| ------------------------ | ---------: | ---------: | -------: |
| API round-trips          |      **5** |      **7** | **+40%** |
| Tool calls               |          6 |          6 |        0 |
| Cumulative prompt tokens | **20,348** | **14,082** |   −30.8% |
| Final context tokens     |     10,410 |      8,948 |   −14.0% |
| Output tokens            |      1,146 |      1,486 |   +29.7% |
| Answer size              |   1,463 ch |   1,088 ch |   −25.6% |
| Wall clock               |   6,291 ms |   8,001 ms |     +27% |

Artefacts: `codemode-off.live.json`, `codemode-hard.live.json`.

## What happened

The scripted arm assumes the model writes **one** script that composes the whole
task. The live model did not. aap recorded **6 `Run` calls** (5,060 result tokens)
across 7 requests — roughly one `Run` per turn, used as a **drop-in replacement
for a single direct tool call** rather than as a composition primitive.

So hard mode delivered exactly half of the intended effect:

- **The schema win is real.** Fewer advertised tools → smaller prefix → −30.8% prompt
  tokens and −14% final context, on a _live_ model.
- **The round-trip win did not happen.** It went the other way: 5 → 7 requests,
  because `Run` adds a layer without removing a hop when the script does one thing.

This is the failure mode the scripted arm explicitly could not test, and it
materialised on the first live run.

## What this does and does not settle

**Settled:** on this model, hard mode alone does not reduce round-trips. Offering a
composition primitive is not the same as getting composition.

**Not settled:** whether a stronger model composes. `deepseek-v4.1-flash` is a small,
fast model; Claude-class models may write the multi-step script first time. That is a
one-variable comparison worth running before drawing a general conclusion.

**Also untested:** soft mode (Run available but not required) — the model might
compose when the alternative is more expensive, rather than when it is refused.

## The obvious next lever

If the model will not compose unprompted, prompt it toward composition — put the
multi-step instruction in the `Run` description itself ("prefer one script over
several calls; the script may call several tools"), and make `direct_call_budget`
actually enforced instead of advisory. The current `RUN_DESCRIPTION` example shows a
single call, which may be teaching the wrong shape.
