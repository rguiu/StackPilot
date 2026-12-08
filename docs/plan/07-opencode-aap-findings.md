# 07 — What the aap traces say about OpenCode

This is evidence from the local **ai-agent-profiler** (`../ai-agent-profiler`) database, not from OpenCode docs. It is the closest thing we have to a behavioral comparison between a mature agent and StackPilot, recorded on the same machine.

The short version: **OpenCode v2 converged on the architecture this plan recommends** — child sessions for subagents, background execution, resumable session ids, structured questions, shell as a first-class tool, and lean tool definitions. It also shows the failure modes to avoid: unbounded context growth, subagent result bloat, and synchronous timeouts.

---

## Dataset and method

| Item        | Value                                                                                  |
| ----------- | -------------------------------------------------------------------------------------- |
| Database    | `~/.aap/data/aap.sqlite`                                                               |
| Sessions    | 100 rows; 96 labelled `opencode`                                                       |
| Requests    | 9,089 (9,087 with parsed metrics)                                                      |
| Time span   | 2026-08-07 → 2026-12-06                                                                |
| Providers   | DeepSeek (`v4-pro`, `flash`, `v4.1-flash`) and Ollama                                  |
| Generations | v1: 11-tool requests (mostly Aug–Oct); v2: 12-tool requests (mostly Nov–Dec)           |
| Cost source | `aap` pricing tables; treat absolute dollars as approximate, relative shares as useful |

Counts are a **snapshot** taken on 2026-12-06; the database is live and grows as sessions run.

Method:

- SQL over `sessions`, `requests`, `metrics`, `tool_calls`.
- Decoded request bodies from NDJSON traces (base64, chunked across `request_body` records) to compare system prompts and tool schemas.
- Used the v2 sessions from 2026-11-14 and 2026-11-29 for schema comparisons. The 2026-12-06 session has a custom Code Mode catalog (armada/browser/opencode tools), so its 14.3k-char system prompt is not representative of vanilla v2.

Caveats:

- This is one user's usage, not a benchmark. Absolute costs are provider-specific.
- The database contains no `stackpilot` sessions, so this is a behavioral baseline, not a head-to-head. Record StackPilot the same way before claiming a comparison.
- System-prompt and tool-description character counts are from representative main requests: v1 = 2026-08-30, v2 = 2026-11-29. Tool-token averages are from `aap` over the 11-tool and 12-tool request groups.
- Latency averages include a few stalled requests (max ~21h in v1, ~30min in v2). Use medians for latency decisions; the averages here are directional.
- DeepSeek/Ollama use automatic provider-side caching; there is no Anthropic `cache_control` in these traces. Cache conclusions do not transfer directly to Anthropic.
- `aap` classified no `compact` requests in these sessions. That is not proof OpenCode never compacts, but the longest session's last request still starts at the original user prompt with no summary (see §4).

---

## 1. v2 is a deliberate simplification of v1

The v1 → v2 change is visible in the wire data:

| Metric                       | v1 (11 tools) |                                v2 (12 tools) |       Change |
| ---------------------------- | ------------: | -------------------------------------------: | -----------: |
| Requests (11/12-tool groups) |         4,111 |                                        4,500 |            — |
| System prompt chars          |        16,034 | 14,298 (core 1,579 before Code Mode catalog) | smaller core |
| Tool description chars       |        15,672 |                                        5,733 |     **−63%** |
| Tool schema chars            |         5,683 |                                        6,561 |         +15% |
| `tools_tokens` (aap)         |        ~5,590 |                                       ~3,291 |     **−41%** |

Tool surface change:

| v1 (11)                                                                                               | v2 (12)                                                                                                               |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `bash`, `edit`, `glob`, `grep`, `question`, `read`, `skill`, `task`, `todowrite`, `webfetch`, `write` | `edit`, `glob`, `grep`, `question`, `read`, `shell`, `skill`, `subagent`, `webfetch`, `websearch`, `write`, `execute` |

What changed:

- `bash` → `shell`, with background commands, optional timeout, and large-output spill to a file with a preview.
- `task` → `subagent`, with `sessionID` resumption, `background`, and an optional `model`.
- `todowrite` disappeared from v2.
- `websearch` was added.
- `execute` (Code Mode) was added: run JavaScript in a confined runtime to compose tool calls and HTTP requests.
- Tool descriptions were cut by ~63%; the core harness prompt is only ~1.6k chars before the Code Mode catalog.

The prompt structure also changed. v1 carried prescriptive sections: `Tone and style`, `Proactiveness`, `Following conventions`, `Code style`, `Doing tasks`, `Tool usage policy`, `Code References`, and `AGENTS.md`. v2's core is much smaller: `Harness`, `Communication`, `Working in codebases`, `Your Model`, `Code Mode`. Project behavior moved to `AGENTS.md` and per-agent prompts. That is a deliberate shift from "the harness tells the model how to behave" to "a small harness plus project instructions." StackPilot should adopt the discipline (measure the prompt; move project conventions to `CLAUDE.md`) without dropping the high-value debugging/safety rules that came from its own eval.

**Lesson for StackPilot:** StackPilot's tool descriptions are already short (most under ~230 chars), so it does not have v1's bloat. The v2 compression validates that direction. The bigger lesson is that **the core prompt can be small** if project-specific behavior lives in `AGENTS.md`/`CLAUDE.md` and per-agent prompts. StackPilot should keep its high-value debugging/safety rules but audit prompt size per session, not add generic prose.

**Code Mode:** v2's `execute` was called 70 times across 21 sessions. It is a real feature, not a demo. It lets the model batch tool calls and HTTP requests in one request/response, reducing round trips. It is a later optimization for StackPilot (M6), not a prerequisite. The important part for now is the event/tool protocol that makes it possible.

**Prompt-level lessons worth stealing:**

- OpenCode v2 explicitly says: _"Do not chain shell commands with separators like `echo "====";` … the output becomes noisy."_ StackPilot's CLT-348 session used 48 Bash calls and frequently chained separators; adding this one line is cheap and improves output quality.
- It states that `<system-reminder>` blocks are harness instructions, not user content. StackPilot injects reminders (hooks, mode) but does not tell the model how to treat them. Add the rule.
- It says to treat unfamiliar files/changes as potential user work and investigate before deleting/overwriting. StackPilot has a similar safety rule; keep it, but make it explicit in the tool-usage section.
- It keeps the core prompt tiny and relies on `AGENTS.md`/per-agent prompts for project behavior. StackPilot should keep its high-value debugging/safety rules (they came from the CLT-348 eval) but move project-specific conventions to `CLAUDE.md` and measure the per-session prompt budget.

---

## 2. Subagents became child sessions — and this is the strongest signal

This is the most directly relevant finding for StackPilot.

v1 `task` description (abridged):

- launch an agent for complex multistep tasks;
- specify `subagent_type`;
- return a `task_id` you can reuse to resume the same subagent session;
- fresh context unless `task_id` is provided;
- run multiple agents concurrently in one message.

v2 `subagent` schema:

```json
{
  "agent": "explore" | "general" | "...",
  "description": "short label",
  "prompt": "task",
  "model": "providerID/modelID#variant (optional)",
  "sessionID": "ses_... (optional; continue that child conversation)",
  "background": true | false
}
```

The output includes a `sessionID` the parent can pass back to continue the child. Background mode returns immediately and notifies on completion.

Observed behavior:

| Measure                                          | Value                           |
| ------------------------------------------------ | ------------------------------- |
| `search`-classified requests (explore subagents) | 305 requests across 14 sessions |
| Avg messages per subagent request                | 48.5                            |
| Avg output tokens                                | 959                             |
| Avg latency                                      | ~10.2s                          |
| Total subagent cost                              | ~$2.65                          |
| `task` tool result size                          | avg 3,119 tokens; max 12,560    |
| `subagent` tool result size                      | avg 7,557 tokens; max 10,661    |
| `task` timeouts                                  | 10 / 41 calls                   |
| `subagent` timeouts                              | 2 / 3 calls                     |

Interpretation:

- OpenCode treats a subagent as a **real child session**, not an ephemeral function call. That is exactly the M2 design in [01-architecture.md](01-architecture.md).
- The subagent result is often **large** (3k–10k+ tokens). Returning it verbatim to the parent can bloat the main context. Cap it, summarize it, or let the parent pull details via a session id.
- Synchronous subagents time out on long exploration. v2's `background` + `sessionID` is a direct, practical fix. StackPilot currently has the worst of both worlds: synchronous, invisible, and no resumable id.
- OpenCode sends `x-opencode-session` (root) and `x-opencode-session-id` (child) headers, which is how aap attributes child traffic. StackPilot should emit equivalent ids in its events/headers so external profilers can attribute agents.

**Action:** copy the semantics, not the code. M2 should ship:

- child session id returned to the parent;
- `sessionID` to resume/continue;
- `background` with completion notification;
- per-agent result cap/summary;
- per-agent cost/tokens;
- parent/child links in the session index.

---

## 3. Context grows aggressively without compaction

OpenCode v2 sessions routinely get huge:

| Measure                                  | Value                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| Requests with >500 messages              | 1,691 / 9,087 (**18.6%**)                                                      |
| Max messages in one request              | **1,541**                                                                      |
| Max cached input tokens in one request   | **772,480**                                                                    |
| v1 avg cached tokens/request             | 124,646                                                                        |
| v2 avg cached tokens/request             | 222,570                                                                        |
| Longest session                          | 695 requests, 1,541 messages, 720,000 cached tokens on the last request, $2.12 |
| That session's latency                   | avg 3.9s, max 52.6s                                                            |
| Worst observed latency (v2 long session) | ~30 minutes (1,821,174 ms); v1 had multi-hour stalls                           |

The 1,541-message session (`ses_dd9924ff7ffe8w4YhpqkZeu9fZ`) is a long planning session. The last main request still starts with the **original user prompt** and contains no compaction summary. It is the full conversation, at 720k cached tokens.

Caveats:

- `aap` classified zero `compact` requests in the whole dataset. That may mean OpenCode did not compact, or the v2 compaction prompt is not recognized by the classifier. The 1,541-message request is direct evidence for at least that session.
- DeepSeek's context window and cache pricing make this affordable; on Anthropic Opus, 720k cache reads per request would be a different cost story.

Order-of-magnitude illustration: a single 720k-token cached request costs about **$1.08 in cache reads at Opus 4.8 rates** ($1.50/MTok) or about **$0.22 at Sonnet 4.5 rates** ($0.30/MTok). The whole 695-request session cost **$2.12 on DeepSeek**. The exact numbers depend on the request mix; the point is that a giant prefix is cheap only when cache reads are cheap. Compaction is not about the hard context limit; it is about who pays for the prefix and how long the model takes to read it.

**Lesson for StackPilot:** auto-compaction is a real differentiator, not a nice-to-have. But the right threshold is **model-aware**:

- 160k is sensible for Claude models with 200k windows.
- A 1M-token model can tolerate more before compacting, but latency/attention degrade and tool-result bloat compounds.
- Show context pressure and projected compaction cost in the UI.
- Compact _before_ a huge tool result enters the stack, not only after the request crosses a threshold.

StackPilot's append-only compaction is the right mechanism. The missing piece is adaptive policy and visibility.

---

## 4. Cache is not the bottleneck on DeepSeek; tool results are

Aggregate over the dataset:

| Metric              |                             Value |
| ------------------- | --------------------------------: |
| Fresh input tokens  |                        17,855,378 |
| Cached input tokens |                 **1,529,875,523** |
| Cache writes        | 0 (provider-side automatic cache) |
| Cache hit rate      |                         **98.8%** |

Cost by request kind:

| Kind                        | Requests |   Cost |   Share | Avg cached tokens | Avg messages |
| --------------------------- | -------: | -----: | ------: | ----------------: | -----------: |
| `tool_result`               |    7,411 | $44.91 | **72%** |           177,991 |          304 |
| `main`                      |    1,083 | $14.13 |     23% |           134,094 |          227 |
| `search` (explore subagent) |      305 |  $2.65 |      4% |            48,972 |         48.5 |
| `unknown`                   |      201 |  $0.63 |      1% |           252,781 |        364.5 |
| `title`                     |       88 |  $0.22 |     <1% |               369 |          2.6 |

`tool_result` is 81.5% of requests and 72% of spend. That is the agent loop continuing after tool output, not user turns.

**Lesson for StackPilot:** the cache ledger is valuable, but on providers with automatic caching the bigger lever is **what you put in the stack**:

- tool-result paging/truncation;
- read deduplication;
- stack eviction;
- per-tool result budgets;
- avoiding huge subagent results;
- compaction before the context balloons.

StackPilot's policies target exactly this. The aap data is evidence they matter more than cache-breakpoint tuning on auto-caching providers. On Anthropic, both matter.

**Honest implication:** do not market StackPilot as "better caching" in general. Market it as "control of the stack and its cost, including cache." On DeepSeek, cache is already 98.8%; the differentiator is context discipline and visibility.

---

## 5. Shell is the workhorse; timeouts are common

Tool usage by generation:

| v1 (11 tools) | Calls | v2 (12 tools) |     Calls |
| ------------- | ----: | ------------- | --------: |
| `bash`        | 1,145 | `shell`       | **2,956** |
| `edit`        | 1,118 | `edit`        |     1,508 |
| `read`        |   910 | `read`        |       596 |
| `write`       |   426 | `write`       |       445 |
| `webfetch`    |   177 | `execute`     |        70 |
| `grep`        |   166 | `webfetch`    |        51 |
| `todowrite`   |   152 | `grep`        |        38 |
| `task`        |    41 | `websearch`   |        26 |
| `question`    |    24 | `question`    |        20 |
| `glob`        |    12 | `skill`       |        11 |
| `skill`       |     1 | `glob`        |         5 |
| —             |     — | `subagent`    |         3 |

Timeouts and errors:

| Tool       | Calls |        Timeouts | Errors |
| ---------- | ----: | --------------: | -----: |
| `read`     | 2,283 | **239 (10.5%)** |     11 |
| `shell`    | 2,956 |  **152 (5.1%)** |     86 |
| `bash`     | 1,162 |              21 |     70 |
| `grep`     |   362 |              18 |      3 |
| `webfetch` |   228 |              17 |      1 |
| `task`     |    41 |              10 |      0 |
| `execute`  |    70 |               2 |      0 |
| `skill`    |    12 |               9 |      0 |

Interpretation:

- Despite the prompt saying "prefer dedicated tools over shell", the model uses shell heavily. This matches the CLT-348 eval (Bash 48 vs Read 24). **Make shell safe and observable; do not assume the model will avoid it.**
- Read timeouts are high. Large files/directories need explicit byte/line limits and paging. StackPilot's Read has offset/limit and ReadMore; make sure defaults are bounded and errors are clean.
- Shell needs background execution, output spill to a file, explicit timeouts, and process-group kill. OpenCode v2's `shell` description advertises all of these. StackPilot has process-group kill and an output cap; add background + spill.
- `skill` timed out 9/12 times, with one 12.7KB result (~3.2k tokens). Skills can be expensive and slow; cache summaries and avoid blocking the loop on a large skill load.

---

## 6. Structured questions and other UX cues

OpenCode v2 has a `question` tool (44 calls across 10 sessions):

- one or more questions;
- each with a short header, options, optional multi-select;
- a free-form "type your own" option is added by the UI;
- recommended option goes first.

This is a better interaction than StackPilot's binary permission prompt for ambiguity. It is not a replacement for permissions; it is for **clarifying intent** ("which approach?", "which file?", "which environment?"). Add it in M4/M5 and render it as a form in the UI.

Other cues:

- `todowrite` was used 152 times in v1 and is absent in v2. Do not conclude todos are useless; v2 may have moved them into UI/task state. StackPilot's TodoWrite is cheap and useful; evolve it into the task graph rather than dropping it.
- `websearch` (26 calls) and `webfetch` (228 calls) are real usage. StackPilot has WebFetch; add WebSearch in M6.
- `read` supports images, PDFs and directory listings; StackPilot's Read is text-only. Add image/PDF input in M6.
- `execute` (Code Mode) is used 70 times. It is a composability feature worth evaluating after the runtime exists.

**Plan mode:** OpenCode injects a `<system-reminder>` user message with explicit rules: you are in Plan mode; discuss the plan; do not create/update plan files unless asked; when asked, write only under `~/.opencode/plan`; **do not modify any other files or ask a subagent to do so**; remain in Plan mode until the user switches agents. StackPilot has a mode reminder and blocks write tools, but a subagent bypasses both (see [00-evaluation.md](00-evaluation.md)). Fixing that is part of M0. Also consider a dedicated plan artifact directory and an explicit "switch to Build to apply" call to action in the UI.

---

## 7. What to change in StackPilot

### Tool mapping: OpenCode v2 → StackPilot

| OpenCode v2           | StackPilot equivalent                            | Gap / action                                                             |
| --------------------- | ------------------------------------------------ | ------------------------------------------------------------------------ |
| `read`                | `Read`                                           | Add images, PDFs, directory listings; bound large reads                  |
| `write`               | `Write`                                          | Parity                                                                   |
| `edit`                | `Edit`                                           | Parity (both support replace-all/unique match)                           |
| `shell`               | `Bash`                                           | Add background execution + output spill; keep timeout/process-group kill |
| `grep`                | `Grep`                                           | Parity; StackPilot has richer output modes                               |
| `glob`                | `Glob`                                           | Parity                                                                   |
| `webfetch`            | `WebFetch`                                       | Parity; add managed storage for large bodies                             |
| `websearch`           | —                                                | Add in M6                                                                |
| `question`            | — (permission prompt only)                       | Add structured `Question` tool + UI form                                 |
| `skill`               | `Skill`                                          | Add size/time budget and cached summaries                                |
| `subagent`            | `Agent`                                          | Add child `sessionID`, `background`, model override, result cap          |
| `execute` (Code Mode) | —                                                | Evaluate after the runtime                                               |
| `todowrite` (v1)      | `TodoWrite`                                      | Evolve into the task graph; do not drop                                  |
| —                     | `Patch`                                          | Keep; OpenCode has no equivalent                                         |
| —                     | `ReadMore`                                       | Keep; paging differentiator                                              |
| —                     | `SearchHistory` / `SearchMemory` / `SearchFiles` | Keep; cross-session memory differentiator                                |

The gaps that matter most for this plan are `subagent` semantics, `question`, shell background/spill, and read images/PDF/dirs. The rest is parity or StackPilot advantage.

### Findings → changes

| Finding                                         | Change                                                                            | Milestone |
| ----------------------------------------------- | --------------------------------------------------------------------------------- | --------- |
| Subagents are child sessions with resumable ids | Persist child sessions; return `sessionID`; support `sessionID` resume            | M2        |
| Background subagents exist and time out less    | `background: true`, completion notification, per-agent inbox                      | M2        |
| Subagent results are 3k–10k tokens              | Cap/summarize result; let parent pull details via child session                   | M2        |
| Child traffic is attributable by headers        | Emit `agentId`/`sessionId` in events and trace headers                            | M1/M2     |
| Context grows to 700k+ tokens                   | Model-aware auto-compaction; context pressure UI                                  | M1/M4     |
| Tool results are 72% of spend                   | Per-tool result budgets + telemetry; keep paging/dedup/eviction                   | M0/M2     |
| Shell dominates                                 | Background shell, output spill, timeout/process-group kill, arg-level permissions | M2/M6     |
| Read timeouts                                   | Bounded defaults, paging, clean timeout errors                                    | M0/M6     |
| Structured questions                            | `Question` tool + UI form                                                         | M4/M5     |
| Images/PDF/directory reads                      | Extend Read; add image input                                                      | M6        |
| WebSearch missing                               | Add WebSearch with SSRF-safe fetch                                                | M6        |
| Code Mode composes calls                        | Evaluate `execute`-style tool sandbox                                             | M6        |
| Skills can time out / be large                  | Cache skill summaries; size budget; non-blocking load                             | M6        |
| v2 cut tool prose 63%                           | Keep StackPilot tool descriptions lean; audit token counts                        | M0        |

---

## 8. What not to copy

- **700k-token contexts as a default.** Cheap on DeepSeek, expensive and slow on premium models. Compact adaptively.
- **Unbounded subagent results.** 10k-token summaries in the parent defeat the purpose of isolation.
- **Synchronous subagents with hard timeouts.** Use background + resumable sessions.
- **v1's 15.7k chars of tool prose.** v2's compression is the better model.
- **Provider-specific cache assumptions.** DeepSeek's 98.8% hit rate is automatic; Anthropic needs explicit breakpoints.
- **Dropping todos because v2 did.** The task graph is a better evolution than removal.

---

## 9. Reproduce

The database is at `~/.aap/data/aap.sqlite`. Useful queries:

```sql
-- sessions by client
select client, count(*) n from sessions group by client order by n desc;

-- generation split (11 vs 12 tools)
select case when m.tools_defined=12 then 'v2' else 'v1' end gen,
       count(*) reqs, round(avg(m.cached_input_tokens),0) avg_cached,
       max(m.cached_input_tokens) max_cached, max(m.message_count) max_msgs
from requests r join metrics m on m.request_id=r.id
where m.tools_defined in (11,12) group by gen;

-- cost by kind
select kind, count(*) n, round(sum(cost),2) cost,
       round(avg(cached_input_tokens),0) avg_cached, round(avg(message_count),1) avg_msgs
from metrics group by kind order by cost desc;

-- tool timeouts
select name, count(*) calls,
       sum(case when error='timeout' then 1 else 0 end) timeouts
from tool_calls group by name order by calls desc;

-- subagent requests
select count(*) reqs, count(distinct session_id) sessions,
       round(avg(message_count),1) avg_msgs, round(avg(output_tokens),0) avg_out
from requests r join metrics m on m.request_id=r.id
where m.kind='search';
```

To inspect a request body, concatenate the `request_body` records (they are base64, chunked at ~64KB) and JSON-parse the result. The schema comparison in this document used the 2026-11-29 trace (`ses_dd78c70ccffeXzaYvgNxfbM95X/f8f67b81-...ndjson`) and the 2026-11-14 trace (`ses_e26cb6cf4ffeFP77PnZdvKvcje/84154ece-...ndjson`).

`aap` also exposes this through its own CLI/API:

```bash
aap sessions
aap compare --by kind
aap export <session-id>
```

It already has the comparison primitives this project needs: `aap compare --by kind|client|harness|model|project`, `aap check` for regression thresholds, an MCP server, and importers for Claude Code/OpenCode transcripts. Use those instead of building a second analytics stack inside StackPilot. StackPilot should emit good events and let aap do the cross-session analysis.

To put StackPilot on the same footing, record it through the proxy and tag it:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8080/anthropic \
  stackpilot -p "the same task" --json
# or, if aap knows the launcher:
aap run --meta harness=stackpilot stackpilot
aap compare --by harness,kind
```

The point is not to win a single number. It is to compare, on the same task and model, the things this plan claims to improve: tool-result share, context growth, subagent overhead, cache r/w, and wall clock.

---

## 10. Bottom line

OpenCode v2 is the best available evidence for the architecture in this plan:

- **Sessions are the unit.** Subagents get child sessions, ids and resumability.
- **Background execution is necessary.** Long exploration times out synchronously.
- **Context must be managed.** 1,541 messages and 720k cached tokens is not a success story.
- **Tool results dominate spend.** Paging/dedup/eviction are not micro-optimizations.
- **Shell is the workhorse.** Safety and observability beat trying to force dedicated tools.
- **Lean tools and a small core prompt work.** v2 cut tool prose by 63% with no loss of capability.
- **Structured questions and a task graph are better UX than a binary prompt.**

StackPilot's core thesis survives this comparison, with one correction: **cache control is not the only lever, and on auto-caching providers it is not the biggest one.** The defensible product is control of the whole stack — context, tool results, agents, cost — with cache as one instrument. That is exactly what the runtime + control plane in this plan is for.
