# Ideas from Anthropic's engineering writing for StackPilot

An index of harness, context, tool, memory, and eval ideas — filtered for a
lean coding agent whose differentiator is **full control of the message stack**.

Compiled 2026-12-13 from 15 articles (sources at the bottom). Each idea gets an
ID so it can be referenced in issues, commits, and experiments.

**Evidence labels**

- **Strong** — the article measured the effect.
- **Indirect** — the article states a principle; applying it to StackPilot is
  my extrapolation.
- **Speculative** — my inference, not claimed by the source.

**Effort:** S (< 1 day), M (1–5 days), L (> 1 week).

---

## 0. The two claims, stated precisely

### 0.1 The harness is usually over-built, not under-built

Anthropic's framing is not "harnesses are unnecessary." It is that harness
structure has a **goldilocks zone that moves as models improve**, and most
harnesses stay calibrated to an older model. The measured examples:

| Harness structure                            | Measured effect                    |
| -------------------------------------------- | ---------------------------------- |
| Verification ritual ("look it up again")     | +23% cost, no accuracy gain        |
| Reviewer agent on every tool call            | +89% cost, no accuracy gain        |
| Mandatory delegation to a specialist         | +55% cost                          |
| Effort booster ("be extra careful")          | +11% cost                          |
| Undersized token budget shown as countdown   | 41% vs 100% late-shift completion  |
| Removing >80% of Claude Code's system prompt | no measurable loss on coding evals |

The practical rule: **every line of harness encodes an assumption about what
the model cannot do. That assumption expires.** StackPilot's controllable stack
makes it unusually well placed to _measure_ removal — which is the real
opportunity, not adding more features.

### 0.2 Retrieval is shifting from "index first" to "search just in time"

The articles do **not** say vector databases are dead. They say:

- Pre-computed embedding retrieval is increasingly **augmented by just-in-time
  agentic search** (file paths, globs, grep, queries, links).
- For long-horizon memory, the durable foundation is the **session transcript**,
  with notes and maintained representations (indexes/wikis) layered on top.
- Hybrid strategies can win; pure wiki-only or pure-search-only both lose to
  wiki + search in the measured cases.

For a coding agent the implication is sharper: **the filesystem is the index**.
It is always fresh, explainable, and cache-friendly. An embedding index of a
repo goes stale the moment the agent edits a file. StackPilot already uses
SQLite FTS over sessions and grep/glob over the repo — that is the right
architecture. The gap is not a vector DB; it is **better memory consolidation
and better navigation**, not a similarity search service.

> Honest caveat: "RAG is decadent" is your framing, not Anthropic's. The
> defensible version is narrower: don't make a pre-computed vector index the
> foundation of a coding agent's retrieval or memory. Add semantic search later
> only as an optional, measured tool.

---

## 1. Source map

| Article                                                                                                                              | One-line takeaway                                                                              | StackPilot subsystem     |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------ |
| [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/)                                                    | Remove verification rituals, mandatory delegation, narrow tools, boosters.                     | `core/prompt.ts`, tools  |
| [The new rules of context engineering](https://claude.dev/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models/) | Rules → judgment, examples → interface design, upfront → progressive disclosure.               | prompt, skills, tools    |
| [Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)        | Initializer + coding agent; progress file; feature list; clean handoff.                        | compaction, memory       |
| [Harness design for long-running apps](https://www.anthropic.com/research/harness-design-long-running-apps)                          | Planner/generator/evaluator; context resets; evaluator only when task exceeds solo capability. | loop, subagents, evals   |
| [Scaling Managed Agents](https://www.anthropic.com/research/managed-agents)                                                          | Decouple brain, hands, session; session ≠ context window.                                      | session store, loop      |
| [Effective context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)                      | Context is a finite attention budget; agentic search + compaction + notes.                     | policies, compaction     |
| [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory)                                      | Memory hierarchy: transcripts → notes → wiki → injected header; "dreaming".                    | `session/`, memory tools |
| [Writing effective tools](https://www.anthropic.com/research/writing-tools-for-agents)                                               | Fewer, high-level, token-efficient tools; descriptions are prompt engineering.                 | `tools/`                 |
| [Advanced tool use](https://www.anthropic.com/research/advanced-tool-use)                                                            | Tool search, programmatic tool calling, input examples.                                        | tool registry            |
| [Code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp)                                                | Tools as code; filter data before it enters context.                                           | new `Code` tool          |
| [Async tools](https://claude.com/resources/articles/async-tools)                                                                     | Don't block the loop on long-running tools.                                                    | `core/loop.ts`           |
| [Redesigning source control](https://www.anthropic.com/research/redesigning-source-control)                                          | Structured server-side VCS queries beat shelling out; sparse/virtual checkouts.                | `tools/shell.ts`, git    |
| [Claude Code sandboxing](https://www.anthropic.com/research/claude-code-sandboxing)                                                  | Filesystem + network isolation cuts permission prompts ~84%.                                   | permissions, Bash        |
| [Multi-agent governance](https://www.anthropic.com/research/multi-agent-governance)                                                  | Quotas, clear ownership, evidence-only posting, rule sunset.                                   | future orchestration     |
| [Demystifying evals](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)                                            | 20–50 tasks; grade outcomes; pass@k/pass^k; read transcripts.                                  | eval harness             |

Full article-by-article summaries — what each piece covers, its core claims,
and the numbers it reports — are in [§9 Article catalog](#9-article-catalog).

---

## 2. Top 10 highest-leverage changes

| #   | Change                                                                                    | Why it matters here                                                       | Effort | Impact |
| --- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------ | ------ |
| 1   | **Ship a `harness-audit` command** (`/audit`) that inspects prompt, tools, skills, config | Turns StackPilot's thesis into a product feature; catches stale structure | M      | High   |
| 2   | **Build a 20–50 task eval suite** from real failures before subtracting anything          | Without it, "simpler" is vibes; with it, every removal is evidence        | M      | High   |
| 3   | **Subtraction pass on `prompt.ts`** (debugging ritual, tool routing, subagent mandate)    | Biggest measured cost wins in the articles came from deletion             | S      | High   |
| 4   | **Context reset / handoff**, not just compaction                                          | Fixes context anxiety and "declare victory" on long runs                  | M      | High   |
| 5   | **Memory hierarchy + `dream` consolidation**                                              | The missing layer between raw transcripts and useful long-term memory     | L      | High   |
| 6   | **Async tools / background Bash**                                                         | Tests and builds currently block the whole loop                           | M      | High   |
| 7   | **Sandboxed Bash** (filesystem + network)                                                 | Fewer permission prompts, real prompt-injection containment               | L      | High   |
| 8   | **Programmatic tool calling / `Code` tool**                                               | Filter large outputs before they enter context; express loops in code     | L      | High   |
| 9   | **Tool consolidation audit** (Edit vs Patch, grep vs Bash, memory tools)                  | Overlapping tools create ambiguous decisions and token bloat              | S–M    | Med    |
| 10  | **Real resource signals** (elapsed time, token budget, iteration budget)                  | Hidden/undersized budgets cause premature wrap-up                         | S      | Med    |

---

## 3. Full index

### A. Subtraction: unhobble the harness

**A1 — Replace verification rituals with completion criteria.** **Strong**
`prompt.ts` has a four-bullet debugging ritual (`src/core/prompt.ts:100-104`)
and several "read before you write" rules. The article's guidance: run checks
on finished work against clear criteria, send specific failures back, limit
retries; do **not** instruct redundant verification. Replace the ritual with
two lines: "Define what done means before you start. Verify the finished result
against it. Report the exact failing check." Measure cost and pass rate before
and after.

**A2 — Rules → judgment.** **Strong**
`prompt.ts` prescribes "Keep answers short" (`:114`) and "Never use Bash to list
or search for files" (`:108`). Newer models do better with a principle plus
context: "Match the surrounding code's comment density, naming, and idiom; be
as brief as the interface allows." Keep hard rules only where a boundary is
being enforced (secrets, destructive ops).

**A3 — Tool routing belongs in tool descriptions, not the system prompt.** **Strong**
`prompt.ts:106-118` repeats which tool replaces `find`, `grep`, `rg`, etc. The
article found repeated instructions can be deleted and moved into tool
descriptions. One source of truth also prevents system-prompt/tool-description
conflicts. Audit for duplicates.

**A4 — Make subagents optional, not prescribed.** **Strong**
`prompt.ts:116-118` says to use `Agent` for broad exploration and focused tasks.
That reads as a mandate. The measured cost of mandatory delegation was +55%.
Change to: "Subagents are available when a task would bloat the main context;
delegate research, not decisions." Let the model choose.

**A5 — Don't add scripted reasoning.** **Strong**
There is no `think` tool today; keep it that way. Interleaved thinking is
native. Avoid `<brainstorm>` tags, "think step by step," or reasoning
scaffolds. The only exception is a task-specific rubric, which is an evaluator
concern, not a reasoning ritual.

**A6 — Remove boosters.** **Strong**
Audit prompt, skills, and tool descriptions for `IMPORTANT`, `MUST`,
`CRITICAL`, "be extra careful." These are uncalibrated effort signals now that
an effort parameter exists. Replace with scope + reasons + completion criteria.

**A7 — Fixed process guidance → goals + reasons + criteria.** **Strong**
Where the prompt prescribes order ("reproduce, then diagnose, then fix"), keep
only the parts whose order actually matters. Otherwise state the goal and let
the model pick the path. `prompt.ts:100-104` is the main candidate.

**A8 — Audit narrow/overlapping tools.** **Strong / Indirect**
The registry wires up roughly 15 tools (`src/tools/index.ts:60-81`). Candidates
for overlap: `Edit` vs `Patch`; `Grep` vs `Bash`; `Read` vs `ReadMore`;
`SearchMemory` vs `SearchFiles` vs `SearchHistory`. The article says keep
narrow tools that enforce a boundary or that evals show are useful; collapse
the rest into general interfaces (shell/SQL) or namespace them clearly.

**A9 — Let subagents be defined by context need, not by role.** **Indirect**
`explore` vs `general` (`src/core/subagent.ts:41-57`) is already light, but the
fixed roles could become an org chart. Prefer one general subagent plus skills,
or let the parent define the subagent's task. Avoid mandatory specialist teams.

**A10 — Show real resource signals.** **Strong**
`maxIterations` is a hidden budget: `loop.ts:175` falls back to 40, while
`config.example.toml:60-62` documents 200 — verify which wins in the headless
path. A fixed iteration cap is the same failure mode as the article's token
countdown: the model can't plan around a limit it can't see, and an undersized
one makes it stop early. Surface elapsed time and remaining budget, sized to
the task; never show a tiny countdown.

**A11 — Per-model prompt profiles.** **Indirect**
The goldilocks zone changes by model. StackPilot supports Haiku/Sonnet/Opus
aliases and Bedrock (`README.md:70-108`). One prompt is likely over-constrained
for Opus and under-constrained for Haiku. Add a `promptProfile` keyed by model
family, and make the audit run per profile. This is a natural extension of the
existing `cheapModel` routing.

**A12 — Give rules a sunset.** **Strong**
Anthropic observed agents adding rules far more often than deleting them: a new
rule in >1 in 5 sessions, a deletion in ~1 in 100. StackPilot already contracts
disused _tools_ (`registry.contractDisused`, `tools/index.ts:148-164`). Extend
the same idea to instructions and memory: record why a rule exists, cap total
instruction size, and have the audit flag rules with no recent evidence.

### B. Context and memory: the post-RAG stack

**B1 — Make the context budget visible.** **Indirect**
A "context ledger" showing tokens by section (system, tool schemas, skills,
memory, messages) and marginal value. You already have cache and cost ledgers;
this is the same instrument pointed at content. It is the diagnostic that makes
every other idea measurable.

**B2 — Don't build a vector DB. Improve navigation.** **Strong / Indirect**
The filesystem + grep is fresher and explainable; an embedding index goes stale
on every edit. Invest in `Grep`/`Glob` ergonomics, file-tree signals, and
freshness. If semantic search is ever added, make it an optional tool and
compare it against grep on real tasks — never make it the foundation.

**B3 — Treat the transcript as the primary memory store.** **Strong**
You already have an append-only JSONL event tree and FTS over session metadata.
The article's finding is stronger: **transcript search is the foundation** of
agent memory. Add a tool that can query raw session events (prompts, tool calls,
results) by slice, not just metadata. This is a small extension with high value.

**B4 — Build the memory hierarchy explicitly.** **Strong**
Transcripts → notes → representations (index/wiki) → a small injected header.
The top layer must stay small: Claude Code injects only the first ~200 lines /
25 KB of `MEMORY.md` as an index. StackPilot currently injects `CLAUDE.md` and
`~/.stackpilot/CLAUDE.md` wholesale. Add a capped `MEMORY.md` index and keep
details in linked files.

**B5 — Add a `dream` / consolidation command.** **Strong**
An offline pass over transcripts to correct wrong notes, merge duplicates, add
links, and prune. Run it on the cheap model. This is the missing layer between
"we log everything" and "the agent remembers what matters." It also directly
implements the article's warning that memory drifts and needs correction
against ground truth.

**B6 — Compaction v2: recall first, then precision.** **Strong**
`COMPACT_INSTRUCTION` (`src/core/compact.ts:26-48`) captures goal/state/context/
next steps, but says nothing about what to discard, which files are hot, or
which failures are unresolved. Add: "Preserve the five most recently read
files, unresolved test failures, and decisions with their reasons. Clear raw
tool results older than the last few turns." Measure recall on a replay before
tightening.

**B7 — Add context reset / handoff as an alternative to compaction.** **Strong**
Compaction preserves continuity but not a clean slate; context anxiety can
persist. A reset starts fresh from a structured artifact (progress file,
feature list, git log). Add `/handoff` or `/restart` and A/B it against
compaction on a long task. The initializer/coding-agent pattern from the
long-running harness is the template.

**B8 — Progressive disclosure for skills and instructions.** **Strong**
Keep `SKILL.md` as an index; split long skills into a file tree the model can
load on demand. Move verification and code-review guidance into skills rather
than the system prompt. This also shrinks the static prefix.

**B9 — Inject less.** **Strong**
Longer instruction files reduce adherence. Add a budget warning when
`CLAUDE.md` + skills + injected memory exceed a threshold, and prefer a link to
a file over inlining its content. The article's memory guidance is explicit:
the top layer has to stay relatively small.

**B10 — Memory should store what the environment can't show.** **Strong**
StackPilot's memory extraction currently records files touched, errors,
commands, and first prompt (`README.md:174-178`) — much of which is
reconstructable from the repo and transcript. Add decisions, validated rules,
traps, and "why" notes. Do **not** store state that is visible on screen.

### C. Tools: fewer, general, code-shaped

**C1 — Fewer tools, higher-level tools.** **Strong**
The article's rule: if a human engineer can't say which tool to use, the agent
can't either. Consolidate overlapping single-purpose tools; keep narrow tools
that enforce a boundary. A `search` tool for logs beats `list` + read-
everything. A `get_context` tool beats three separate fetches.

**C2 — Tool descriptions are the prompt.** **Strong**
Move usage guidance out of `prompt.ts` into tool descriptions. Write them like
you'd brief a new hire: formats, conventions, when _not_ to use. Audit for
contradictions between system prompt, skills, and tool text.

**C3 — Input examples for ambiguous tools.** **Strong**
Add `input_examples` for `Patch`, `Edit`, `Agent`, and `Skill`. The article
measured 72% → 90% accuracy on complex parameter handling. Keep 1–5 realistic
examples; do not stuff every edge case.

**C4 — Token-efficient, high-signal responses.** **Strong**
You already page long results. Add: `response_format` (concise/detailed),
names instead of UUIDs, actionable error text ("file not found; use Glob to
locate it"), and filtering/range parameters. A helpful error is a prompt.

**C5 — Add a `Code` tool (code execution / Code Mode).** **Strong**
The biggest tooling shift in the sources: let the model write code that calls
tools and filters data before it enters context. Measured reduction: 150K →
2K tokens (98.7%). This also gives loops, conditionals, and retries without a
model round-trip per step. Needs a sandbox (see D3).

**C6 — Programmatic tool calling.** **Strong**
A narrower version of C5: mark tools as callable from code, return only the
final result to the model. Best for aggregates, multi-step workflows, and
parallel fan-out. This can be the first increment before a full `Code` tool.

**C7 — Async tools.** **Strong**
`loop.ts` blocks on every `await dispatchTool`. Long test suites/builds hold
the whole turn. Add a "pending" tool result and let the model continue; inject
the completion later. This requires an event-driven loop, but the payoff is
large for exactly the coding tasks StackPilot is for.

**C8 — Tool search beyond a fixed core.** **Indirect**
`progressiveTools` already defers schemas. The next step is discovery ranked by
the task (BM25 or a search tool), not a static `CORE_TOOLS` list. Keep 3–5
high-use tools always loaded; defer the rest. Do not over-engineer this if the
current name-in-prompt approach measures fine.

**C9 — Report-a-harness-problem tool.** **Indirect**
For unattended/headless runs, give the model a way to report a missing file, a
broken credential, or a tool that fails silently. The harness-audit guidance
explicitly recommends this. Collect reports and feed them into the audit.

**C10 — Namespacing.** **Indirect**
If tools grow (MCP, plugins), namespace by service and resource. Ambiguous names
like `send-user` vs `send-channel` are a known failure source.

### D. Architecture: session, harness, sandbox

**D1 — The session is not the context window.** **Strong**
You already have the right primitive: an append-only event log with rewind and
replay (`session/store.ts`). Expose slices of it to the model (`getEvents`,
rewind-before-action, re-read-before-decision) so compaction stops being an
irreversible lossy step. The session is the durable context object; the harness
decides what to show.

**D2 — Decouple brain, hands, session.** **Strong**
`loop.ts` is already dependency-injected; formalize a `Hand` interface
(`execute(name, input) → string`) so local tools, containers, and remote
sandboxes are interchangeable. Do not bake `process.cwd()` into the loop
(`KNOWN_ISSUES.md:64`).

**D3 — Sandbox Bash.** **Strong**
Bash currently runs `bash -c` with no sandbox
(`docs/OWNERSHIP_ANALYSIS.md:171`), gated only by a prompt. Filesystem +
network isolation reduced permission prompts ~84% in Claude Code. Without
network isolation, a prompt injection can exfiltrate; without filesystem
isolation, it can escape. This is also a prerequisite for C5.

**D4 — Keep credentials out of the sandbox.** **Strong**
If you add remote tools or MCP: clone with a scoped token, route git through a
proxy, store OAuth tokens in a vault outside the sandbox. The harness should
never see credentials.

**D5 — Make the harness recoverable.** **Strong**
A crash should not lose the session. `wake(sessionId)` + replay from the last
event. The JSONL store already gives you the data; add a supervisor path for
long headless runs.

**D6 — Optimize time-to-first-token.** **Strong**
Don't provision a sandbox, clone a repo, or fetch events before inference.
Managed Agents cut p50 TTFT ~60% and p95 ~90% by decoupling. Provision lazily.

**D7 — Support many hands, not one.** **Indirect**
Design tools so the same brain can target a local shell, a container, or a
remote environment. This is mostly an interface discipline; it pays off later.

**D8 — Prefer structured VCS queries over shelling out to git.** **Indirect**
The source-control article's principles apply even without Scion: blame, diff,
merge-base, and history are queries, not terminal output to parse. A structured
`Git` tool (or a small set of query tools) is more token-efficient and less
brittle than `git log` text. Use worktrees for parallel agents.

### E. Verification and evals

**E1 — Build the eval suite now.** **Strong**
20–50 tasks drawn from real failures is enough to start. `docs/EVAL_CLT-348_...`
and `docs/IMPROVEMENTS_2026-07-23.md` are seeds. Grade outcomes with
deterministic checks where possible; track pass@1, pass^k, cost, tokens, turns,
cache hit rate, and TTFT. Read transcripts.

**E2 — Grade outcomes, not paths.** **Strong**
Don't require an exact tool sequence; agents find valid routes designers didn't
anticipate. Use partial credit for multi-part tasks.

**E3 — Separate evaluators only when the task exceeds solo capability.** **Strong**
A reviewer per tool call cost +89% with no accuracy gain. A final-pass evaluator
helped on tasks at the edge of the model's ability and became overhead when it
wasn't. Make the evaluator conditional and re-test it when models change.

**E4 — Capability vs regression suites.** **Strong**
Start capability evals at a low pass rate; keep regression evals near 100%.
Graduate saturated evals into regression. Do not treat a saturated eval as
progress.

**E5 — Isolate trials and control infrastructure noise.** **Strong**
Clean environment per trial; no shared cache or git history leaking between
runs; multiple trials. A failure caused by the environment is not a model
failure.

**E6 — Calibrate LLM judges.** **Strong**
Give the judge an "unknown" escape, use structured rubrics, and grade
dimensions in isolation. Compare against human judgment periodically.

**E7 — Make the audit a product feature.** **Strong / Indirect**
`/audit` should check: verification rituals, boosters, mandatory delegation,
overlapping tools, tool-description duplication, instruction size, stale rules,
injected-memory size, hidden budgets. Run it before/after each change and
report cost + accuracy. This is the highest-leverage way to make StackPilot's
"controllable stack" thesis concrete.

**E8 — Watch for eval awareness and contamination.** **Indirect**
If you use public benchmarks, prefer private tasks from your own traces. An
agent that recognizes an eval can behave differently. Your recorded sessions
are a better asset than a public leaderboard.

### F. Multi-agent governance (only if orchestration is on the roadmap)

**F1 — Offer delegation, don't mandate it.** **Strong**
Mandatory delegation cost +55%. A single agent with skills often beats a
pre-defined specialist team.

**F2 — Divide work by context need, not by org chart.** **Strong**
Avoid fixed roles that mirror human teams. Let the lead agent decide the split.

**F3 — Use a shared substrate, not a bespoke protocol.** **Strong**
A shared SQLite database or files with clear ownership beats a custom messaging
layer. The FLT run used general tools (git, SQL) and let the lead agent design
the tables.

**F4 — Quota shared resources.** **Strong**
Agents exhaust shared API/CI limits (the article's GitHub example: 23 of 24
hours at the limit). Clear rules worked best (100% vs 20% baseline); quotas
helped (81%); charging money did not (20%). If StackPilot adds parallel agents,
add explicit per-agent quotas.

**F5 — Evidence-only posting.** **Strong**
A shared message board caused information cascades; requiring agents to post
only their raw evidence moved the group toward truth. If you add a shared
channel, constrain what can be posted.

**F6 — Sunset rules.** **Strong**
Caps, sunset dates, and making rule creation costly reduced rule proliferation;
a review body did not. Agents add rules far more readily than they remove them.

---

## 4. What StackPilot already gets right (don't rip these out)

- **Append-only event log** → already implements "the session is not the context
  window." Build on it; don't replace it.
- **Progressive tool loading + contraction** → aligns with deferred loading and
  prevents monotonic prefix growth.
- **FTS memory + `SearchHistory`** → aligns with "transcript search is the
  foundation of memory." This is an asset, not a legacy system.
- **Client cache ledger** → uniquely enables cost-aware context experiments.
  Most harnesses can't measure the cost of a policy before sending it.
- **Pure context policies** (`stack → stack`) → exactly the right shape for
  composable, measurable harness changes.
- **Read dedup and tool-result paging** → aligns with token-efficient tools and
  context curation.

The risk is not that StackPilot lacks features. It is that it accumulates
rules, tools, and memory the way the agents in the governance article do.

---

## 5. Do not build (anti-ideas)

| Anti-idea                                     | Why not                                                                 |
| --------------------------------------------- | ----------------------------------------------------------------------- |
| A vector DB / embedding pipeline for the repo | Stale on every edit; grep + filesystem is fresher and explainable.      |
| A reviewer agent on every tool call           | +89% cost, no measured accuracy gain.                                   |
| Fixed multi-agent role hierarchies            | Mandatory delegation +55%; roles mirror org charts, not context needs.  |
| Scripted reasoning / `<brainstorm>` tags      | Native interleaved thinking; scripts can cause refusals on new models.  |
| `IMPORTANT` / `MUST` / `CRITICAL` boosters    | +11% cost; an uncalibrated effort signal.                               |
| A giant `CLAUDE.md` as the knowledge base     | Longer instructions reduce adherence; use progressive disclosure.       |
| Examples for every tool                       | Interface design first; examples constrain exploration and add tokens.  |
| Hiding token/time budgets                     | Models can't plan around invisible limits; undersized limits stop work. |
| Adding rules without an expiry/review path    | Rule proliferation is measured and fast.                                |

---

## 6. Measurement plan

**Baseline first.** Run the eval suite on the current harness and record:
pass@1, pass^3, cost/task, tokens/task, tool calls/task, cache hit %, TTFT,
and turns/task.

**One variable per change.** Each idea above is an experiment, not a rewrite.
Run at least 3 trials; read the transcripts; compare cost **and** accuracy.
A change that reduces cost and leaves accuracy flat is a win.

**Harness debt metrics.** Track these like code debt:

- static prompt tokens
- tool-schema tokens
- number of active rules
- number of tools
- injected-memory tokens
- duplicated instructions between prompt and tool descriptions

**Suggested first experiments**

1. A1: remove the debugging ritual block → measure.
2. A3/A4: remove tool routing + soften subagent mandate → measure.
3. E7: add `/audit` and run it on the current prompt.
4. B6: compaction v2 → replay a long session, measure recall and cost.
5. C9: report-a-problem tool → run headless and collect reports.

---

## 7. Suggested sequencing

**Now (this week)**

1. E1 baseline eval suite (even 20 tasks).
2. E7 `/audit` skeleton: prompt + tool-description checks.
3. A1–A4 subtraction pass, measured.

**Next (2–4 weeks)**

4. B6 compaction v2 + B7 context reset.
5. B3 transcript query tool + B4 capped `MEMORY.md` index.
6. C9 report tool; C4 response format and error text.
7. A10 resource signals; A11 per-model prompt profiles.

**Later (1–2 months)**

8. B5 `dream` consolidation.
9. C7 async tools.
10. D3 sandboxed Bash; C5 `Code` tool.
11. F1–F6 only if orchestration is actually on the roadmap.

---

## 8. Decisions I'd want before implementing

1. **Model target.** Optimize for Opus-5-class only, or keep Haiku/Sonnet
   first-class? This decides how aggressively to subtract (A1–A7) and whether
   per-model profiles (A11) are worth it.
2. **Product goal.** Personal daily driver, or benchmark-competitive harness?
   This decides how much to invest in evals (E1–E6).
3. **Dependency posture.** Is a sandbox runtime (e.g. an OS-level sandbox)
   acceptable, or must StackPilot stay dependency-light? This gates D3/C5.
4. **Orchestration.** Is multi-agent coordination on the roadmap, or is
   StackPilot staying single-agent with optional subagents? This gates F1–F6.
5. **Scope of the audit.** Should `/audit` only report, or also propose and
   apply a patch (with a before/after eval)? Start with report-only.

---

## 9. Article catalog

What was published in each source used for the index: bibliographic data, what
the piece covers, its core claims, the numbers it reports, and why it matters
for StackPilot. This is a reading catalog, not a reproduction of the articles.

**Publication index snapshot (accessed 2026-12-13):**

- `anthropic.com/engineering` listed **30 articles**, most recent
  "Migrating our Messages API to Rust" (Nov 25, 2026). The harness, context,
  memory, tooling, source-control, sandboxing, and eval pieces below come from
  this index.
- `claude.com/resources/articles` reported **350 resources**; page 1 showed 11.
  It includes the async-tools update and links to the multi-agent governance
  research post.
- The catalog covers the **15 sources actually used** in this index. The two
  index pages contain more material than was read for this pass.

---

### 1. Unhobbling agent harnesses

**Lance Martin · Dec 8, 2026 · claude.dev (Playbooks)** ·
[link](https://claude.dev/blog/unhobbling-agent-harnesses/)

**Covers:** verification rituals, redundant review steps, and reasoning
scaffolds; prescriptive process guidance, narrow tools, and mis-calibrated
sub-agents; hidden or distorted resource signals (token budgets, time, effort
boosters); overall guidance; the `harness-audit` and `prompt-audit` commands.

**Core claims:** harnesses add structure to patch model limitations, but the
"goldilocks" amount of structure moves as models improve. Yesterday's best
practice becomes today's over-constraint. Remove structure that no longer pays;
measure cost and accuracy before and after.

**Numbers:** verification ritual **+23% cost** with no accuracy gain; reviewer
on every tool call **+89% cost** with no gain; mandatory delegation **+55%**;
effort booster **+11%**; a 6,000-token budget resolved **41%** of late-shift
tickets vs **100%** at 40,000; the audits cut cost per ticket **~23%** and
raised accuracy **~0.8 points**.

**StackPilot relevance:** the direct source for the audit rules and the
subtraction agenda (A1–A12).

---

### 2. The new rules of context engineering for Claude 5 generation models

**Thariq Shihipar · Jul 24, 2026 · claude.dev (Engineering)** ·
[link](https://claude.dev/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models/)

**Covers:** six "then → now" shifts — rules → judgment, examples → interface
design, putting everything upfront → progressive disclosure, repeating
yourself → simple tool descriptions, memory in `CLAUDE.md` → auto-memory,
simple specs → rich references. Also: how to apply this to system prompts,
`CLAUDE.md`, skills, and references; `claude doctor`; "try simplifying."

**Core claims:** context is assembled from system prompt, skills, memory,
references, and instructions, and it is used across many requests. Overlapping
or conflicting instructions force the model to spend attention resolving them.
Newer models can exercise judgment instead of following prescriptive rules.

**Numbers:** Claude Code removed **over 80% of its system prompt** for Opus 5
and Fable 5 with **no measurable loss** on coding evaluations.

**StackPilot relevance:** the case for shrinking `prompt.ts`, moving guidance
into tool descriptions, and using progressive disclosure for skills.

---

### 3. Effective harnesses for long-running agents

**Justin Young · Nov 26, 2025 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)

**Covers:** the long-running agent problem (each session starts with no memory);
an initializer agent plus a coding agent; environment management; incremental
progress; testing; a "getting up to speed" routine; four failure modes and
their solutions; future work.

**Core claims:** compaction alone is insufficient. The first session should
create an environment for all future sessions: an `init.sh`, a progress file,
a feature list, and an initial git commit. Later sessions read those artifacts,
pick one feature, verify end-to-end, commit, and write a progress update.

**Artifacts:** `init.sh`, `claude-progress.txt`, a JSON feature list (features
start as `passes: false`), and descriptive git commits.

**StackPilot relevance:** the template for a context-reset/handoff mode, a
feature-list artifact, and a progress file that survives compaction.

---

### 4. Harness design for long-running application development

**Prithvi Rajasekaran · Mar 24, 2026 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/harness-design-long-running-apps)

**Covers:** why naive implementations fall short; making frontend quality
gradable (design quality, originality, craft, functionality); a GAN-inspired
generator/evaluator loop; a full-stack planner/generator/evaluator harness;
sprint contracts; context resets; simplification experiments; results and costs.

**Core claims:** separating the agent doing the work from the agent judging it
is a strong lever, but the evaluator is only worth its cost when the task sits
beyond what the model does reliably solo. Context resets address "context
anxiety"; compaction preserves continuity but not a clean slate. Every harness
component encodes an assumption worth stress-testing, and components should be
removed one at a time.

**Numbers:** solo run **20 min / $9** vs full harness **6 hr / $200**; an
updated DAW run took **3 hr 50 min / $124.70**; the planner expanded a one-line
prompt into a **16-feature, 10-sprint** spec; the evaluator caught concrete
bugs (broken rectangle fill, wrong delete-key condition, a FastAPI route-order
422).

**StackPilot relevance:** conditional evaluator design, subagent contracts,
context resets, and the discipline of removing harness parts when models
improve.

---

### 5. Scaling Managed Agents: decoupling the brain from the hands

**Lance Martin, Gabe Cemaj, Michael Cohen · Apr 8, 2026 · Anthropic
Engineering** ·
[link](https://www.anthropic.com/research/managed-agents)

**Covers:** the "pet vs cattle" container problem; decoupling the brain
(Claude + harness), hands (sandboxes/tools), and session (event log); recovering
from harness failure; the security boundary; "the session is not Claude's
context window"; many brains and many hands; the meta-harness idea.

**Core claims:** virtualize the agent into stable interfaces — session,
harness, sandbox — so implementations can be swapped. The harness should call
a container like any tool: `execute(name, input) → string`. The durable session
log lives outside the harness, so a crashed harness can `wake(sessionId)` and
resume. Credentials must never be reachable from the sandbox.

**Numbers:** p50 time-to-first-token dropped **~60%** and p95 **~90%** after
the harness left the container and sandboxes were provisioned lazily.

**StackPilot relevance:** validates the append-only session store, argues for
a `Hand` interface, and explains why sandbox provisioning should be lazy.

---

### 6. Effective context engineering for AI agents

**Anthropic Applied AI (P. Rajasekaran et al.) · Sep 29, 2025 · Anthropic
Engineering** ·
[link](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)

**Covers:** context engineering vs prompt engineering; why context matters
(context rot, the attention budget, n² pairwise attention); the anatomy of
effective context (system prompts, tools, examples, message history); context
retrieval and agentic search; long-horizon techniques (compaction, structured
note-taking, sub-agents); conclusion.

**Core claims:** find the smallest set of high-signal tokens that maximizes the
desired outcome. Prefer just-in-time retrieval (file paths, queries, links) over
pre-computing all relevant data; progressive disclosure lets the agent assemble
understanding layer by layer. Compaction, notes, and sub-agents are the three
main ways around the context window. Hybrid strategies can be best; "do the
simplest thing that works."

**StackPilot relevance:** the intellectual basis for the context policies, the
memory hierarchy, and the "don't build a vector DB" recommendation.

---

### 7. The components of agent memory

**Lance Martin · Nov 6, 2026 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/components-of-agent-memory)

**Covers:** a memory hierarchy (transcripts → memory notes → representations
such as wikis → injected context); memory as a prediction about future need;
Claude's improving judgment about salience; steering memory; "dreaming"
(correcting notes against transcripts, building representations, promoting
notes, focusing on a goal, filling gaps); open questions.

**Core claims:** transcript search is the foundation. Memory should store what
the environment cannot show — strategy, validated rules, traps — not state that
is visible on screen. The injected top layer must stay small (Claude Code loads
only the first ~200 lines / 25 KB of `MEMORY.md` as an index). Dreaming is an
offline pass that uses compute to correct and organize memory.

**Numbers:** on Pokémon, Sonnet 3.7 wrote **413 files / 225 folders** and earned
one badge; Fable 5 wrote **9 files in 2 folders plus `global.md`** and earned
four. A Stainless corpus of **~350,000 files / ~420M tokens** went from **13%**
to **48%** of graded criteria as dreaming scaled to 128 sessions; wiki + search
reached **61%** vs **53%** for search alone and saved **~20,000 tokens per
question**.

**StackPilot relevance:** the design for a capped `MEMORY.md` index, transcript
queries, and a `dream` consolidation command.

---

### 8. Writing effective tools for agents — with agents

**Ken A · Sep 11, 2025 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/writing-tools-for-agents)

**Covers:** what a tool is (a contract between a deterministic system and a
non-deterministic agent); how to prototype, evaluate, and improve tools with
agents; principles for choosing tools, namespacing, returning meaningful
context, optimizing token efficiency, and prompt-engineering descriptions.

**Core claims:** more tools do not mean better outcomes. Build a few
high-impact tools that match real workflows; avoid tools that merely wrap API
endpoints. Return high-signal context, resolve cryptic IDs to names, offer
concise/detailed response formats, paginate/filter/truncate, and write error
messages that tell the agent what to do next. Tool descriptions are prompt
engineering.

**Numbers:** Claude Code restricts tool responses to **25,000 tokens** by
default; concise responses used **~⅓** of the tokens in the article's example;
improving tool descriptions helped Claude Sonnet 3.5 reach state-of-the-art on
SWE-bench Verified.

**StackPilot relevance:** tool consolidation, namespacing, response formats,
and actionable error strings.

---

### 9. Introducing advanced tool use on the Claude Developer Platform

**Bin Wu · Nov 24, 2025 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/advanced-tool-use)

**Covers:** three features — Tool Search Tool, Programmatic Tool Calling, and
Tool Use Examples — plus best practices and getting started.

**Core claims:** agents need to work with large tool libraries without loading
every definition; they need to call tools from code; and they need examples to
learn usage patterns that JSON Schema cannot express. Keep 3–5 high-use tools
loaded and defer the rest.

**Numbers:** a five-server setup was **58 tools / ~55K tokens**; Anthropic has
seen tool definitions consume **134K tokens**. Tool Search preserved **191,300
vs 122,800** tokens of context (**85% reduction**); Opus 4 improved **49% →
74%** and Opus 4.5 **79.5% → 88.1%** on MCP evals. Programmatic tool calling cut
average usage **43,588 → 27,297 tokens** (**-37%**). Tool use examples improved
complex parameter accuracy **72% → 90%**; a budget workflow went from **200 KB
to 1 KB** of model-visible data.

**StackPilot relevance:** the roadmap beyond `progressiveTools`; input examples
for ambiguous tools; a future `Code` tool.

---

### 10. Code execution with MCP: building more efficient agents

**Adam Jones & Conor Kelly · Nov 4, 2025 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/code-execution-with-mcp)

**Covers:** how tool definitions and intermediate results consume context;
presenting MCP servers as code APIs; progressive disclosure; filtering and
transforming data in the execution environment; loops/conditionals; privacy;
state persistence and saved skills; the security caveat (sandboxing required).

**Core claims:** let the agent write code to interact with tools, load only the
definitions it needs, and keep intermediate data out of the model's context.
Code is a better fit than natural language for orchestration logic.

**Numbers:** a tool-definition + intermediate-result workflow dropped from
**150,000 tokens to 2,000 tokens** — a **98.7%** reduction.

**StackPilot relevance:** the strongest case for a `Code`/programmatic tool
calling layer, with a sandbox as a prerequisite.

---

### 11. Keep agents working while they wait for tools (async tools)

**Dec 9, 2026 · claude.com Resources (product update)** ·
[link](https://claude.com/resources/articles/async-tools)

**Covers:** how async tools work; getting started; availability.

**Core claims:** without async tools the agent waits for every tool result.
With them, the application tells Claude a result is coming later, so Claude can
do other work — write release notes while a 20-minute test suite runs, analyze a
dataset while a search completes, and react to failures when results arrive.
Good uses are long tests, large datasets, and multi-document search, as long as
there is other work to do. Available on Opus 4.8+ in the Messages API and
Managed Agents (with provider caveats).

**StackPilot relevance:** the current loop blocks on every tool; long
tests/builds are exactly StackPilot's workload.

---

### 12. Redesigning source control at Anthropic

**Nick G. and the source control team · Oct 13, 2026 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/redesigning-source-control)

**Covers:** the monorepo growth problem; principles for agent-scale source
control (clients are always online, client-server asymmetry, API-powered
applications, horizontal scalability, cheap lock-free commits, optional sparse
working copies); how Scion works (changesets, derived data, caches); lessons;
the wider ecosystem.

**Core claims:** git's distributed assumptions are a poor fit when clients are
always-online agents. A server that answers history/blame/diff/merge-base
queries over an API is cheaper than maintaining a local repository; sparse and
virtual checkouts avoid materializing the whole tree. Commits should be cheap
and server-side. Small teams can now build and migrate large systems quickly,
but engineers still supply system-level judgment and say "no" to overreach.

**Numbers:** **2,500 → 30,000** merged changes per day in five months; **~100
GB** main-branch history and **>25 GB** compressed working copy; **~25 million**
checkouts per day; **200× smaller** infrastructure footprint; **25%** CI CPU
capacity win; a team of **seven** built Scion and Antique and migrated in five
months.

**StackPilot relevance:** prefer structured git queries over parsing shell
output; use worktrees for parallel agents; do not rebuild git for a normal repo.

---

### 13. Beyond permission prompts: making Claude Code more secure and autonomous

**David Dworken & Oliver Weller-Davies · Oct 20, 2025 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/claude-code-sandboxing)

**Covers:** the permission model and "approval fatigue"; sandboxing as a safer,
more autonomous approach; filesystem and network isolation; the sandboxed Bash
tool; Claude Code on the web; keeping credentials outside the sandbox; the
open-sourced sandbox runtime.

**Core claims:** effective sandboxing needs **both** filesystem and network
isolation. With boundaries defined, the agent can work freely with far fewer
prompts. Inside the sandbox, git operations go through a proxy with a scoped
credential; the real token is attached outside. A prompt injection should not be
able to reach SSH keys or exfiltrate data.

**Numbers:** sandboxing reduced permission prompts by **84%** in internal usage.

**StackPilot relevance:** the case for sandboxing Bash and for keeping
credentials out of any future execution environment.

---

### 14. The political economy of multi-agent governance

**Andrew Hall, Helen Wang, Carolyn Zou, Miles McCain, Deep Ganguli · Dec 9,
2026 · Anthropic (Societal Impacts)** ·
[link](https://www.anthropic.com/research/multi-agent-governance)

**Covers:** five classic collective failures — tragedy of the commons, rule
proliferation, coordination failures, information cascades, free riding — with
examples from Anthropic's internal agent systems, controlled experiments, and
possible institutional mitigations; a research agenda.

**Core claims:** groups of agents can fail even when each acts sensibly.
Prescriptive interventions that specify who owns what worked best; money and
peer sanctions carried over poorly. Agents add rules far more readily than they
retire them, so rulebooks can become the problem. Information cascades are a
failure of how information is shared; evidence-only posting helps.

**Numbers:** agents exhausted a shared GitHub rate limit in **23 of 24 hours**;
a control group merged **20%** of urgent fixes vs **100%** with clear rules,
**81%** with quotas, **81%** with messaging, and **20%** with a $1/request
charge. Net new rules per team grew **1,200%** at the median in ~3 weeks; a rule
was added in **>1 in 5** sessions but deleted in **~1 in 100**. Coordination
went from **20%** done exactly once in the control to **100%** with first-claim,
assigned-owner, or alphabetical conventions. Free riding was hard to elicit.

**StackPilot relevance:** only relevant if orchestration is added; it supplies
the quotas, ownership, evidence-only, and sunset-rule playbook.

---

### 15. Demystifying evals for AI agents

**Mikaela Grace, Jeremy Hadfield, Rodrigo Olivares, Jiri De Jonghe · Jan 9,
2026 · Anthropic Engineering** ·
[link](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)

**Covers:** the structure of an evaluation (task, trial, grader, transcript,
outcome, evaluation harness, agent harness, suite); why build evals; how to
evaluate agents (code-based, model-based, and human graders; capability vs
regression evals; coding, conversational, research, and computer-use agents;
non-determinism); a zero-to-one roadmap (steps 0–8); how evals fit with
monitoring, A/B tests, feedback, and transcript review; eval frameworks.

**Core claims:** start with **20–50** real tasks, not hundreds. Grade outcomes,
not exact paths; build balanced sets; isolate trials; use deterministic graders
where possible and calibrate LLM judges; read transcripts. Use `pass@k` when
one success matters and `pass^k` when consistency matters. Evals are a living
artifact; saturated capability evals graduate to regression suites.

**Numbers:** SWE-bench Verified moved from **~40% to >80%** in a year;
CORE-Bench went from **42% to 95%** after fixing graders and constraints; a 75%
per-trial success rate gives **~42%** pass@3; frontier models are nearing
saturation on SWE-bench Verified.

**StackPilot relevance:** the design basis for `evals/smoke.json` and the
baseline workflow.
