# Session Review — 2026-12-07

Two-turn StackPilot session, recorded end-to-end through the ai-agent-profiler
proxy, reviewed against the project's own claims and the improvement backlog in
[OPTIMIZATION_IDEAS.md](OPTIMIZATION_IDEAS.md) and [plan/05-roadmap.md](plan/05-roadmap.md).

```text
session    unattributed-ollama-9b313cba-862a-456d-840e-ae765692a571
client     ollama  (OpenAI-compatible /v1/chat/completions)
model      deepseek-v4.1-flash
cwd        /Users/raulguiu/Projects/StackPilot
window     11:13:05.547 → 11:14:39.842 Z  (94.3 s wall clock)
scope      turn 1: "describe this project in two lines"
           turn 2: "how could we improve it?"
```

**Verdict: healthy run, 0 failed requests, but the one cache regeneration it
suffered was self-inflicted — progressive tool activation cost 21% of the
entire session's spend. Two of the project's headline metrics (cache hit rate,
tool error rate) are also being measured wrong: the hit rate is dragged below
target by that avoidable regen, and every "tool error" the profiler reported is
a false positive.**

---

## 1. What the session did

| Metric                                | Value                                            |
| ------------------------------------- | ------------------------------------------------ |
| Requests                              | 14 (all HTTP 200, streaming, 0 transport errors) |
| Tool calls                            | 21 — Read 9, Bash 4, Glob 4, Grep 4              |
| Fresh input tokens                    | 39,201                                           |
| Cached input tokens                   | 172,544                                          |
| Output tokens                         | 4,996                                            |
| Cache hit rate                        | **81.49%**                                       |
| Cost (aap builtin pricing, estimated) | **$0.018791**                                    |
| Wire volume                           | 770,543 B request / 300,009 B response           |
| Sum of request latency                | 24.55 s (26% of wall clock)                      |

Message stack grew 2 → 37 messages. Two turns, cleanly separated:

| Turn | Requests | Fresh in | Cached in | Out   | Cost      |
| ---- | -------- | -------- | --------- | ----- | --------- |
| 1    | 3        | 3,733    | 4,736     | 315   | $0.001526 |
| 2    | 11       | 35,468   | 167,808   | 4,681 | $0.017264 |

Turn 2 carries 92% of the cost — expected, since it is a nine-file read plus a
test-suite run, but see §2 for the part that wasn't necessary.

### Per-request detail

| Turn | #   | Time     | Msgs | Tools | Fresh in   | Cached in | Out   | Latency  | Stop       | Cost         |
| ---- | --- | -------- | ---- | ----- | ---------- | --------- | ----- | -------- | ---------- | ------------ |
| 1    | 1   | 11:13:05 | 2    | 3     | 2,233      | 0         | 76    | 817 ms   | tool_calls | $0.00076     |
| 1    | 2   | 11:13:06 | 5    | 3     | 28         | 2,304     | 113   | 570 ms   | tool_calls | $0.00016     |
| 1    | 3   | 11:13:06 | 8    | 3     | 1,472      | 2,432     | 126   | 945 ms   | end_turn   | $0.00061     |
| 2    | 4   | 11:14:04 | 10   | 3     | 71         | 3,968     | 225   | 929 ms   | tool_calls | $0.00032     |
| 2    | 5   | 11:14:05 | 13   | 3     | 1,017      | 4,224     | 173   | 762 ms   | tool_calls | $0.00054     |
| 2    | 6   | 11:14:06 | 16   | 3     | 3,684      | 5,376     | 198   | 1,053 ms | tool_calls | $0.00138     |
| 2    | 7   | 11:14:07 | 19   | 3     | 4,192      | 9,216     | 401   | 3,247 ms | tool_calls | $0.00179     |
| 2    | 8   | 11:14:29 | 22   | **4** | **12,713** | **1,664** | 178   | 1,218 ms | tool_calls | **$0.00404** |
| 2    | 9   | 11:14:33 | 24   | 4     | 6,716      | 14,464    | 235   | 1,296 ms | tool_calls | $0.00238     |
| 2    | 10  | 11:14:34 | 26   | 4     | 2,864      | 21,376    | 744   | 2,298 ms | tool_calls | $0.00188     |
| 2    | 11  | 11:14:36 | 30   | 4     | 136        | 24,960    | 284   | 1,060 ms | tool_calls | $0.00053     |
| 2    | 12  | 11:14:37 | 33   | 4     | 2,838      | 25,344    | 253   | 1,139 ms | tool_calls | $0.00131     |
| 2    | 13  | 11:14:38 | 35   | 4     | 306        | 28,416    | 130   | 837 ms   | tool_calls | $0.00042     |
| 2    | 14  | 11:14:39 | 37   | 4     | 931        | 28,800    | 1,860 | 8,380 ms | end_turn   | $0.00268     |

Request 8 is the anomaly, and it is the most interesting thing in the session.

---

## 2. Finding 1 — progressive tool activation cost 21% of the session

The profiler flagged request 8 as a cold regeneration: 11,744 tokens recomputed
beyond that turn's new content.

The cause is visible in the trace: **`tools_defined` goes 3 → 4 on request 8**,
and `tools_tokens` goes 543 → 617. Request 7 was the first `Bash` call
(`ls node_modules`, `git log`); progressive loading activated the Bash schema,
and the _next_ request carried a different tool prefix — which is a different
cache key — so the whole prefix was re-written.

| Quantity                         | Value     |
| -------------------------------- | --------- |
| Excess (recomputed) tokens       | 11,744    |
| That request's cost              | $0.00404  |
| Share of session cost            | **21.5%** |
| Session hit rate as recorded     | 81.49%    |
| Hit rate if those tokens had hit | 87.03%    |

Two consequences:

**This is the documented tradeoff, now quantified.** [OPTIMIZATION_IDEAS.md](OPTIMIZATION_IDEAS.md#1-minimal-tool-loading-highest-roi)
says activation "costs a cache re-write" and claims ~30% net savings over a 10+
turn session. Here the re-write cost ~1.3x what the entire turn-1 prefix cost to
write (2,233 + 4,736 tokens). For a _short_ session (14 requests), progressive
tools lost money. The 30% claim is only true past a break-even length that has
never been measured — which is exactly what the benchmark in §6 is for.

**There is a cheaper policy available.** Activation is optimal for _rare_ tools
and wasteful for tools a coding session always ends up using. Bash, Write, Edit
and TodoWrite are near-certain in any non-trivial session, and their activation
is guaranteed to bust the prefix. Activating a warm-start set at turn 1 costs
nothing extra, because turn 1 writes the prefix anyway:

```text
write prefix (3 tools) at turn 1        → 2,233 tokens fresh   (unavoidable)
activate Bash at turn 12                → 11,744 tokens fresh  (avoidable)
activate Bash at turn 1 with the prefix →      0 extra tokens
```

The session store already records which tools each session used, so the warm set
can be learned rather than guessed: "start with CORE + the tools present in ≥80%
of the last 20 sessions." That is a stack-control optimization no other client
does, and it is cheap to implement behind the existing `progressiveTools` flag.

**Not the cause — keep this distinction.** The 21-second idle gap between
requests 7 and 8 (11:14:07 → 11:14:29) coincides with the regen and looks like a
cache-TTL expiry, which would implicate `cachePrewarmIdleMs` (default `0`,
disabled). The tool-set change is the actual trigger; the gap was the test suite
running. Worth recording so nobody "fixes" the wrong thing — and worth noting
that the prewarm keep-alive is still untested against a real TTL expiry.

---

## 3. Finding 2 — the profiler's tool-error metric is wrong, and it inflated this report

aap's health summary for this session reports:

```text
"4 tool call(s) returned an error (mostly Read)"   severity: warn
"1 cache regeneration(s) (~11.744 excess tokens)"  severity: warn
score: 88, status: warning
```

**None of the four Read errors exist.** (This section first said three; see the
correction below and [FAILURES_2026-12-07.md](FAILURES_2026-12-07.md) §5.) `src/parse/parse.ts:730`,
`classifyToolError`, is a regex over the tool-result _text_, and
`src/parse/parse.ts:711` includes `/ENOENT/`, `/EPERM/`, `/timed?[ -]?out/`.
Every one of these fired on prose inside a file the model was reading:

| Reported  | Tool call                      | Actual match                                             |
| --------- | ------------------------------ | -------------------------------------------------------- |
| `timeout` | `Read docs/plan/05-roadmap.md` | the word "timeout" in M1 ("timeout → deny")              |
| `timeout` | `Read docs/KNOWN_ISSUES.md`    | "Hook runner with timeout" in the coverage table         |
| `timeout` | `Read src/transport/stream.ts` | a code comment: `// … connection refused, timeout, etc.` |
| `error`   | `Read src/config/types.ts`     | `cacheWritePerMTok` → substring `ePerM` → `/EPERM/i`     |

All four returned their full contents and the turn continued normally. Nothing
in StackPilot failed.

The fourth row was missed on the first pass because that tool result had been
paged out of the final request body by the time this analysis ran; it is only
visible in the profiler's own `tool_calls.error` column.

Why this matters beyond one report:

- StackPilot's session health is scored on a metric that reads documentation as
  tool failure. Any doc that mentions a timeout or a permission error poisons
  the score of every session that reads it.
- The roadmap wants "tool-result share of spend" and error rates as benchmark
  metrics. A heuristic that fires on `cacheWritePerMTok` cannot be one.
- The `EPERM` case is the tell: matching a financial field name as a POSIX errno
  means the patterns need word boundaries, and ideally should only apply to
  Bash/Shell results, where an errno in output actually means something.

Fix belongs in `ai-agent-profiler` (anchor the errno patterns to token
boundaries, restrict the POSIX/shell patterns to shell tools, and prefer a
structured `is_error` flag when the client sends one — StackPilot does set
`is_error` on `tool_result` blocks, which is ground truth aap is currently
ignoring in favour of regex). Tracked as an aap bug, not a StackPilot one.

---

## 4. Finding 3 — context growth is dominated by Read, as predicted

| Tool | Calls | Result tokens | Share of result tokens | Errors (real) |
| ---- | ----- | ------------- | ---------------------- | ------------- |
| Read | 9     | 14,953        | 80.5%                  | 0             |
| Bash | 4     | 2,784         | 15.0%                  | 0             |
| Glob | 4     | 724           | 3.9%                   | 0             |
| Grep | 4     | 107           | 0.6%                   | 0             |

Context grew 2,233 → 29,731 prompt tokens (13.3x) over 14 requests. This is a
normal shape for a "read the whole project" turn, and no compaction was needed
(threshold 160k). But it confirms the pattern the roadmap already targets: Read
is ~80% of everything that enters the stack, so Read paging, dedup and eviction
are the only context levers that matter. No repeated reads occurred
(`analysis.repeated` is empty and `searchReadChains` is empty), so
`deduplicateReads` had nothing to catch — the dedup layer is not being wasted,
it just wasn't needed here.

The static prefix behaved as designed: ~1,572 system tokens + ~543 tool tokens
re-sent on all 14 requests (≈30k tokens of static payload), 81% of it served
from cache. The breakpoint placement is doing its job.

---

# 5. Bug — the TUI cannot compose multi-line input

**Severity:** high for usability, low for correctness. **Status:** confirmed,
not fixed. **Where:** `src/tui/app.ts:227`.

### Symptom

In the interactive REPL, pressing Return always submits the current line to the
model. There is no key that inserts a newline, so a prompt containing a list, a
diff, a stack trace or a multi-paragraph instruction cannot be typed. Pasting
multi-line text is worse: the paste terminates at the first embedded newline and
sends a truncated prompt, with the remainder executed as follow-up lines or
swallowed as unknown input.

### Why it happens

The REPL reads input with `readline/promises` in canonical line mode:

```typescript
// src/tui/app.ts:227
line = (await rl.question(promptStr)).trim();
```

`rl.question` resolves on the first `\n` the line editor emits, and the buffer
it returns is a single line by construction. The two keys that _could_ have been
used for this are already taken:

- **Esc** — bound to `InterruptController` (`src/tui/interrupt.ts:21`), aborts
  the in-flight turn.
- **Tab** — bound to `ModeController` (`src/tui/app.ts:76`), cycles plan/normal
  mode.

Everything downstream assumes one line too: the `!` shell passthrough
(`src/tui/app.ts:235`) and `/` command dispatch (`:241`) both test
`line.startsWith(...)` on the trimmed buffer, so a multi-line buffer needs an
explicit first-line check rather than a prefix test.

### Proposed fix

Add a continuation key and keep everything else intact:

1. **Bind `Alt+Enter` (ESC+CR, or `Ctrl+J` which most terminals send as a bare
   LF) to insert a newline** into the buffer instead of submitting. Both are
   delivered as readline `keypress` events, so this rides the same channel
   `interrupt.ts` already uses — no new dependency, no alternate screen buffer.
2. **Render continuation lines with an indent prompt** (`  ` or `· `) so a
   multi-line buffer is visually distinct from two submitted turns.
3. **Support a `\`-at-end-of-line fallback** for terminals that cannot send
   `Alt+Enter`. This also gives scripted/piped input a way to express a
   multi-paragraph prompt.
4. **Guard the dispatchers:** run `!` and `/` detection on `line.split("\n")[0]`
   only, and never dispatch a slash command from a continuation line.
5. **Update the help line** (`src/tui/app.ts:208`) — it currently advertises
   `esc interrupts · tab switches mode · ! for shell · /help for commands` and
   would need the new binding.

Implementation is a small custom prompt loop replacing `rl.question`: read
`keypress` events, buffer the characters, pop on `backspace`, submit on plain
`Return`, insert on `Alt+Enter`. This is deliberately _not_ the full three-pane
TUI from [OPTIMIZATION_IDEAS.md](OPTIMIZATION_IDEAS.md#11-three-pane-full-screen-tui)
— that idea stalled on the same readline/alternate-buffer conflict, and
multi-line input is the 10% of it that users hit every day.

**Testable without a TTY:** extract the buffer reducer as a pure function
(`applyKey(buffer, key) → {buffer, submit}`) and unit-test it, so the fix does
not depend on the manual terminal repro. There is currently no test file for
`src/tui/app.ts` at all.

---

## 6. Where this leaves the backlog

Joining this session's evidence with the project review, re-ranked. Evidence
column cites what in _this_ session justifies the priority.

| #   | Item                                                      | Evidence from this session                                                                                                                       | Effort |
| --- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| 1   | **Warm-start tool set** (activate common tools at turn 1) | §2: one mid-session activation cost 21.5% of spend; turn-1 activation would have cost 0                                                          | S      |
| 2   | **One status source for docs**                            | The docs this session read (`KNOWN_ISSUES.md`, roadmap M0) are ~90% stale — and reading them is what triggered the phantom "errors" in §3        | S      |
| 3   | **Multi-line TUI input**                                  | §5                                                                                                                                               | S–M    |
| 4   | **Committed benchmark + baseline**                        | §2's break-even question and §3's broken error metric both need a fixed harness; this session is a ready-made sample of the shape it should have | M      |
| 5   | **Cost budget cap**                                       | 14 requests cost $0.019 on a local model; `maxIterations` is 200 and there is no dollar cap for provider-priced runs                             | S      |
| 6   | **Fix aap tool-error classification** (upstream repo)     | §3: 100% of reported tool errors were false positives                                                                                            | S      |
| 7   | **CLI-boundary e2e test**                                 | `loop.ts` is tested with a fake transport; the wiring that produced this 14-request stream (flags → store → JSONL → events) is not               | M      |
| 8   | **MCP client**                                            | Not exercised here; still the largest ecosystem gap                                                                                              | L      |
| 9   | **Provider fallback + per-role routing**                  | 0 transport errors this session, so nothing to fix — but 0/14 requests had a retry path exercised                                                | S      |

Nothing in this session argues _against_ the cache/stack thesis. The prefix was
byte-stable across 13 of 14 requests, the four breakpoints held, and the one
regeneration was caused by a deliberate policy choice whose cost is now known.
The thesis is sound; the tuning and the measurement both need work.

---

## Appendix — reproducing this analysis

```bash
# Session list and detail (the profiler's HTTP API, not a DB query)
curl -s 'http://localhost:8080/sessions' | jq '.'
curl -s 'http://localhost:8080/sessions/unattributed-ollama-9b313cba-862a-456d-840e-ae765692a571' \
  | jq '{requests: (.requests|length), analysis, recommendations, regenerations, health}'

# Per-request trace, including tools_defined / tools_tokens / toolCalls
curl -s 'http://localhost:8080/requests/<request-id>' | jq '.'

# Verify the false positives from §3 against the classifier's own patterns
grep -in "eperm" src/config/types.ts     # cacheWritePerMTok
grep -in "timeout" docs/KNOWN_ISSUES.md  # "Hook runner with timeout"
```

Reproducing the §5 bug needs a real TTY: `stackpilot`, then try to type a
two-line prompt, or paste a multi-line block.
