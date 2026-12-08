# Session health summary — 2026-12-07

One-page summary of what aap recorded for this repo, what failed, why the
sessions look duplicated, and why they look expensive. Details and per-request
evidence: [FAILURES_2026-12-07.md](FAILURES_2026-12-07.md) (faults) and
[SESSION_REVIEW_2026-12-07.md](SESSION_REVIEW_2026-12-07.md) (the first
14-request session). Raw data snapshot: [data/2026-12-07/snapshot.json](data/2026-12-07/snapshot.json).

**Visual, updated version:** [session-health.html](session-health.html) — covers
the 12:06–12:49 sessions (the two failed HTML generations, the Markdown fallback,
and the accidental `exit` turn) that this 12:57 snapshot predates, and corrects
the cache-break diagnosis: the $0.0497 loss was compaction bypassing paging, not
`ReadMore`.

Source: `ai-agent-profiler` at `http://localhost:8080`, read through its HTTP API,
its NDJSON request traces and its SQLite. Snapshot taken 2026-12-07 12:57Z.

---

## TL;DR

| Question            | Answer                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Did anything break? | No. 0 transport errors, 0 duplicated requests, 0 runaway loops across 536 profiled requests.                                          |
| What failed?        | 4 prefix cache breaks + 1 broken metric. 18.0% of the long session ($0.085 of $0.475).                                                |
| Why duplicated?     | aap cannot identify StackPilot on the wire, so it guesses by idle gap: one conversation splits in two, unrelated runs merge into one. |
| Why expensive?      | 26.9M prompt tokens on a 336-request agent loop at ~$0.006/M cached — plus the 18% above.                                             |
| Is that real money? | No. aap prices it from its builtin DeepSeek catalogue; on an Ollama Cloud subscription the marginal cost is $0.                       |

---

## 1. What aap has for this repo

Seven session rows carry `cwd = …/StackPilot`. They are **not all StackPilot**,
and the biggest one is not either:

| Started     | Client         | Requests |    Cost | What it is                                         |
| ----------- | -------------- | -------: | ------: | -------------------------------------------------- |
| 12-06 20:47 | **opencode**   |      435 | $1.9916 | another agent, same checkout                       |
| 12-07 10:25 | ollama         |      186 | $0.3581 | StackPilot, **merged bucket**                      |
| 12-07 10:36 | –              |        1 | $0.0000 | aborted probe                                      |
| 12-07 11:13 | ollama         |       14 | $0.0188 | StackPilot, session **A**                          |
| 12-07 11:28 | ollama         |      336 | $0.4747 | StackPilot, session **B** (same conversation as A) |
| 12-07 11:45 | –              |        2 | $0.0000 | aborted probes                                     |
| 12-07 11:50 | **stackpilot** |        1 | $0.0007 | StackPilot **after the fix**                       |

```
cost by row ($)                          client
opencode  ████████████████████████████████████████ 1.9916
B         █████████▌ 0.4747              ollama
P         ███████▏ 0.3581                ollama
A         ▌ 0.0188                       ollama
fix-probe ▏ 0.0007                        stackpilot
```

Total attributed to this directory: **$2.84**, of which StackPilot is **$0.85**
and opencode **$1.99**. Before the fix, StackPilot's own rows were labelled
`ollama`, so that label told you nothing.

---

## 2. Why the sessions look duplicated

Every StackPilot request arrived at the proxy with:

```
user-agent: node          ← Node's fetch default
(no session id)
```

aap's attribution chain (`src/proxy/attribution.ts`, `src/proxy/proxy.ts`,
`src/capture/capture.ts`) then does this:

```mermaid
flowchart LR
  A["StackPilot request<br/>user-agent: node<br/>no session id"] --> B["attribution:<br/>client = ollama"]
  B --> C["one bucket per client<br/>expires after idleTimeoutMs = 5 min"]
  C -->|"idle > 5 min"| D["one conversation<br/>→ 2 session rows"]
  C -->|"idle < 5 min"| E["unrelated runs<br/>→ 1 session row"]
```

**Split.** A and B are the same conversation, proven byte-for-byte:

| Check         | A (last request)                    | B (first request)                 |
| ------------- | ----------------------------------- | --------------------------------- |
| System prompt | 6,287 chars, sha `0ffe1acddedcbb89` | identical                         |
| Tools         | `Read, Bash, Grep, Glob`            | identical                         |
| Messages      | 37                                  | 39 — **messages 0–36 identical**  |
| Gap           | ended 11:14:39                      | started 11:28:23 (13 m 44 s idle) |

Both rows inherit the title _"describe this project in two lines"_ because the
title is the transcript's first user message — so the UI shows the same prompt
twice, one of them 25× more expensive.

**Merge.** The row titled _"Reply with the single word: pong"_ holds 186
requests and **319 tool calls** (Read 196×, Grep 108×, `src/cli/session.ts` read
8×). A one-word prompt cannot do that: a real coding session started 126 s later
and fell inside the same 5-minute window. Its 42.4% hit rate is not a
StackPilot result, it is two sessions averaged.

**Also:** session `cwd` grouping mixes agents (§1), so "sessions with
StackPilot" ≠ "StackPilot sessions".

---

## 3. Why the sessions look expensive

### 3.1 The price is a model, not a bill

aap's builtin catalogue prices `deepseek-v4.1-flash` at **$0.30/M input,
$1.20/M output, $0.006/M cached** (peak list rate). On Ollama Cloud the marginal
cost of these tokens is **$0**. It is still the right yardstick for comparing
sessions; it is not money spent.

### 3.2 A 336-request loop re-sends its own stack

Session B: **336 requests, 26.9M prompt tokens** (399k fresh + 26.5M cached),
163k output.

```mermaid
pie showData
    title Where session B's $0.4747 went
    "cached input — 26.5M tok" : 0.1588
    "output — 163k tok" : 0.1961
    "fresh input — 399k tok" : 0.1197
```

Cache hit rate 98.5% — the caching works. The volume is the cost: iteration N
carries 1..N-1, so a very good hit rate on a very large stack still dominates
the bill.

### 3.3 The avoidable 18%

Four requests paid twice for context they already had:

```
prefix breaks in session B ($, out of 0.4747)
ReadMore rewrote msg 17  ████████████████████ 0.0497  11.3%
Edit schema activated    ████████ 0.0190              5.8%
cold start after idle    ████ 0.0099                  2.2%
Write schema activated   ███ 0.0067                   1.6%
                         └────────────── 18.0% of the session ──────────────┘
```

| #   | Time     |   Fresh | Cached |    Cost | Cause                         | Owner              |
| --- | -------- | ------: | -----: | ------: | ----------------------------- | ------------------ |
| 0   | 11:28:23 |  31,655 |      0 | $0.0099 | resumed after 13 m idle       | provider cache TTL |
| 39  | 11:32:49 |  62,352 |  1,664 | $0.0190 | `Edit` schema activated       | lazy activation    |
| 162 | 11:40:32 | 151,758 | 11,904 | $0.0497 | `ReadMore` rewrote message 17 | **StackPilot bug** |
| 186 | 11:43:42 |  21,861 |  1,664 | $0.0067 | `Write` schema activated      | lazy activation    |

---

## 4. The three prefix breaks, precisely

A provider cache keys on a byte-exact prefix. Three ways StackPilot changes an
early byte:

1. **`ReadMore` mutates an earlier message** (the expensive one). Between #161
   and #162, system prompt, tools and messages 0–16 are byte-identical; message
   17 changes from a 10,058-char truncated block to the full 16,233 chars,
   because the expansion was written back **into the original tool message**.
   Provider re-billed 148,336 tokens — for content the session already had.
   _Fix: keep the stack append-only (expansion = new tool result, not a rewrite)._
2. **Lazy tool activation, twice.** `tools` 4→5 at #39 (`Edit`), 5→6 at #186
   (`Write`); messages byte-identical in both cases. The tool block is prefix.
   `warmStartTools = "auto"` (now default) is the fix — worth $0.0257 here.
3. **Cold start after idle.** Resuming is not free: after 13 m 44 s the first
   request rewrote 31,655 tokens. Not fixable in the client beyond not idling.

Session A shows the same pattern at small scale — request 8 spiked because
`Bash` was activated mid-session:

|     # |      Fresh |    Cached |   Out |         Cost |
| ----: | ---------: | --------: | ----: | -----------: |
|     1 |      2,233 |         0 |    76 |     $0.00076 |
|     2 |         28 |     2,304 |   113 |     $0.00016 |
|     3 |      1,472 |     2,432 |   126 |     $0.00061 |
|     … |            |           |       |              |
| **8** | **12,713** | **1,664** |   178 | **$0.00404** |
|     9 |      6,716 |    14,464 |   235 |     $0.00238 |
|     … |            |           |       |              |
|    14 |        931 |    28,800 | 1,860 |     $0.00268 |

---

## 5. The metric that lies: tool errors

`classifyToolError` (`src/parse/parse.ts:711-749`) runs unanchored regexes over
tool-result **text**, so reading documentation scores as failing at it.
Session A: **4 of 4** reported errors are false positives.

| Reported  | Call                           | What matched                                             |
| --------- | ------------------------------ | -------------------------------------------------------- |
| `timeout` | `Read docs/KNOWN_ISSUES.md`    | "Hook runner with timeout" (coverage table)              |
| `timeout` | `Read docs/plan/05-roadmap.md` | the word "timeout" in roadmap prose                      |
| `timeout` | `Read src/transport/stream.ts` | a code comment: `// … connection refused, timeout, etc.` |
| `error`   | `Read src/config/types.ts`     | `cacheWritePerMTok` → substring `ePerM` → `/EPERM/i`     |

All four returned their full contents. Filed as
[rguiu/ai-agent-profiler#73](https://github.com/rguiu/ai-agent-profiler/issues/73),
with a comment correcting 3 → 4.

---

## 6. What did not fail

- **No duplicated requests.** 261/261 distinct start timestamps in B; no
  repeated ids, no double-sent bodies.
- **No runaway loop.** B's 336 requests are one long turn doing real work
  (Bash 275, Edit 63, Read 14, Write 5).
- **No transport errors.** Sum of latency 500 s of a 1,218 s wall clock.
- **Caching works.** 98.5% hit rate in B, 81.5% in A.

---

## 7. Status of the improvement backlog

| #   | Item                           | Status                                              |
| --- | ------------------------------ | --------------------------------------------------- |
| 1   | Warm-start tool set            | done — default `"auto"`, 10 tests                   |
| 2   | One status source for docs     | done — [KNOWN_ISSUES.md](KNOWN_ISSUES.md)           |
| 3   | Multi-line TUI input           | done — Alt+Enter / Ctrl+J / trailing `\`, 16 tests  |
| 4   | Committed benchmark + baseline | done — `npm run bench`, `benchmarks/`               |
| 5   | Cost budget cap                | done — `maxCostUsd` / `--max-cost`, 5 tests         |
| 6   | aap tool-error classification  | filed — issue #73 (+ correction comment)            |
| 7   | CLI-boundary e2e test          | done — headless path (`src/cli/e2e.test.ts`)        |
| 8   | MCP client                     | done — stdio tools-only, [MCP.md](MCP.md), 21 tests |
| 9   | Provider fallback              | done — `fallbackModels`, 7 tests                    |

Fixes from this analysis:

| #   | Fix                                                       | Owner      | Effort | Status                                                           |
| --- | --------------------------------------------------------- | ---------- | ------ | ---------------------------------------------------------------- |
| 1   | Send `User-Agent: stackpilot/<version>` + `x-aap-session` | StackPilot | S      | **done** — `attributionHeaders`, verified `client: stackpilot`   |
| 2   | `ReadMore` appends instead of rewriting message 17        | StackPilot | M      | open — worth ~11% of a long session                              |
| 3   | Keep `warmStartTools = "auto"`                            | StackPilot | S      | done — worth ~6% here                                            |
| 4   | Honor `x-aap-session` for known agents on Ollama routes   | aap        | S      | open — `proxy.ts:267-269` ignores it, so #1 only fixes the label |
| 5   | Don't split a known agent's session on idle alone         | aap        | S      | open                                                             |
| 6   | Anchor error patterns / prefer structured `is_error`      | aap        | S      | filed (#73)                                                      |

---

## 8. Reading aap's numbers without being misled

Two traps found the hard way:

- **`input_tokens` means two different things.** Per request it is _fresh
  (uncached) input only_; on a session row it is _fresh + cached_. A session
  "input_tokens: 26.9M" is not 26.9M fresh tokens — 26.5M of it was cached at
  $0.006/M.
- **`cwd` is not a client boundary.** Filter by `client` if you want
  StackPilot; filter by `cwd` if you want "this repo".

Reproduce any row:

```bash
curl -s 'http://localhost:8080/sessions' | jq '.[] | select(.cwd|endswith("StackPilot"))'
curl -s 'http://localhost:8080/sessions/<id>' | jq '{regenerations, health, analysis}'
curl -s 'http://localhost:8080/requests/<request-id>' | jq -r .trace_file | xargs jq -r 'select(.type=="request")|.headers'
```

Comparing two request bodies byte-for-byte is what separated the three prefix
breaks: the metrics alone say "cache miss", only the bodies say _which byte
changed_.
