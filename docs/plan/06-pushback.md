# 06 — Pushback: what not to do, and what criticism to ignore

The point of this file is to save time. Most of these ideas are reasonable-sounding and wrong for this project at this stage. Each entry says what would change the verdict.

---

## Rejected / deferred ideas

### 1. "Replace the loop with a workflow"

**Verdict: reject.**

**Why it is tempting:** workflows feel controllable, demo well, and promise repeatability.

**Why not:** coding is search under uncertainty. The CLT-348 eval needed ~30 hypothesis steps before the real cause appeared. A fixed pipeline would have executed the wrong steps confidently. The loop is the only component that can decide the next action from evidence. A workflow belongs above the loop (task graph, approvals, scheduling), not instead of it.

**Revisit if:** the product narrows to repeatable chores (PR review, release notes, dependency audits) and the loop is used as a step executor inside a graph.

---

### 2. "Build the UI first"

**Verdict: reject.**

**Why it is tempting:** the UI is the visible differentiator; demos sell.

**Why not:** without a runtime, there is nothing to show except a transcript. Active agents are currently synchronous, invisible, ephemeral and uncosted. A UI on top of that is a chat window with spinners. Build events + broker + child sessions first (M1–M2), then a read-only viewer, then controls.

**Revisit if:** the runtime spine slips and you need a demo. In that case ship a **read-only event viewer**, not a control plane.

---

### 3. "Build on Claude Code to reuse its well-defined pieces"

**Verdict: reject as the foundation; integrate at the edges.**

**Why it is tempting:** best-in-class agents, permissions, worktrees, MCP, hooks, UI. Enormous head start.

**Why not:** Claude Code is the black box StackPilot exists to replace. You cannot control the message stack, cache breakpoints or compaction. Your "better cache" claims become unverifiable, and you inherit Anthropic's product decisions and limits. You would be an orchestrator wrapper, not a stack-controlling agent.

**Do instead:** import/export transcripts, read `CLAUDE.md`/agents/skills/hooks, optionally run `claude -p` as an external agent for A/B.

**Revisit if:** the project pivots to "orchestration/UI for agents" and abandons the stack-control thesis. Then use the Agent SDK or headless protocol.

---

### 4. "Build on OpenCode"

**Verdict: reject as the foundation; borrow the architecture.**

**Why it is tempting:** its V2 server already has sessions, fork, revert, inbox, jobs, worktrees, events and multi-client. You could write a client and get 80% of the product.

**Why not:** its session model becomes your model; its 205-operation API and 579 schemas dominate the integration; it moves fast; plugin APIs are partly experimental; it already has a UI and a CLI. You would be building an OpenCode client with a cache dashboard. That is a plugin, not a product.

**Do instead:** copy the shape (single server, event stream, fork/revert/inbox/jobs/worktree/permission broker) and keep the core independent.

**Revisit if:** you decide to ship an OpenCode adapter for ecosystem access, as an optional backend — never the core.

---

### 5. "Build on Pi"

**Verdict: timeboxed spike only.**

**Why it is tempting:** minimal, MIT, tree sessions, `/export`/`/share`, extensions, RPC/SDK, 15+ providers, packages. The closest philosophy and the cheapest substrate.

**Why not:** Pi owns the loop, system prompt, context management and compaction. StackPilot's differentiator is control of exactly those. Pi deliberately omits subagents/plan/todos, so you would build the orchestration layer anyway, and you would inherit its release cadence and data model.

**Spike:** 2 days. Prove (a) spawn a child Pi agent from an extension, (b) stream its events to a parent, (c) persist it as a child session, (d) attribute cost, (e) expose cache/usage. If any is fragile, reject.

**Revisit if:** the product becomes "the best workflow/observability layer for coding agents" rather than "the best stack-controlling core."

---

### 6. "Fork/rewind UI first"

**Verdict: defer until the data model and CLI work.**

**Why it is tempting:** a branch tree looks impressive.

**Why not:** fork semantics are subtle (message vs workspace vs file checkpoint; tool pairing; active leaf). Get them right in the store/CLI with tests, then render them. A pretty tree with broken files is worse than no tree.

**Revisit if:** the UI can be read-only on top of a proven CLI.

---

### 7. "Multi-agent swarm by default"

**Verdict: reject.**

**Why it is tempting:** more agents = more parallelism = more speed.

**Why not:** for coding, the useful pattern is narrow: 1 main agent + 2–4 read-only explorers + occasional isolated writers in worktrees. A swarm adds merge conflicts, coordination cost, duplicated context and runaway spend. The CLT-348 comparison is instructive: Claude Code fanned out and did not beat StackPilot's targeted sequential calls on the narrower task.

**Do instead:** hard concurrency limits, cost budgets, worktree isolation, and per-agent status. Optimize for 1–8.

**Revisit if:** there is a benchmark where 10+ agents beat 3 on cost _and_ wall clock with merge-safe output.

---

### 8. "Build a workflow DSL / visual DAG editor"

**Verdict: reject for now.**

**Why it is tempting:** it makes the product feel like a platform.

**Why not:** a user-authored DAG is a burden and will be wrong on the first real task. The model is better at decomposing work from evidence. Build a **model-maintained task graph** the human can edit, then templates that seed it. A DSL/editor before that is a solution looking for a problem.

**Revisit if:** users repeatedly run the same 5+ step chore and ask for a template/editor.

---

### 9. "Add more built-in tools"

**Verdict: reject.**

**Why it is tempting:** more tools = more capable.

**Why not:** tools are commodity; they bloat the cached prefix and the model's choice space. StackPilot already has 15. The gap is integration (MCP, LSP), not more bespoke tools. Every added schema costs tokens on every request.

**Revisit if:** a tool is required for a benchmark win and cannot be expressed via MCP.

---

### 10. "Support 15 providers now"

**Verdict: defer; define the seam.**

**Why it is tempting:** provider coverage is a headline feature (Pi has it).

**Why not:** each provider has different caching, tool-call formats, thinking blocks and auth. Implementing all of them before the runtime is a distraction. Define `ProviderAdapter` + capabilities; ship Anthropic/Bedrock; add OpenAI-compatible when users ask.

**Revisit if:** a provider-specific model is needed for cost routing or a benchmark.

---

### 11. "Rewrite the TUI with Ink / React / three panes"

**Verdict: reject.**

**Why it is tempting:** the current TUI is limited; Ink is popular.

**Why not:** the repo already hit readline/alt-screen conflicts; the TUI is not the product surface for agent trees, task boards, diffs and approvals. A web control plane is cheaper and better. Keep the TUI for keyboard-first use; share the protocol.

**Revisit if:** there is a strong terminal-only user base that refuses a browser.

---

### 12. "Add a sandbox now"

**Verdict: defer; permission rules + worktrees + checkpoints first.**

**Why it is tempting:** sandboxing is the "right" security answer.

**Why not:** it is a large platform-specific project (macOS Seatbelt, Linux namespaces, containers) and would delay the runtime. Start with argument-level permission rules, deny-by-default headless, worktree isolation for writers, and file checkpoints. Add a sandbox behind the broker later.

**Revisit if:** autonomous runs on untrusted repos become a supported use case.

---

### 13. "Add MCP immediately"

**Verdict: after M1–M2, not before.**

**Why it is tempting:** MCP is the ecosystem standard; not having it is a gap.

**Why not:** MCP tool schemas can be large and would bloat the cache prefix if loaded eagerly. The runtime must exist first so tools can be activated lazily and per-agent. Do it in M6, with lazy schema activation.

**Revisit if:** a must-have integration (GitHub, Linear, browser) blocks adoption earlier.

---

### 14. "Add RAG / a vector database / long-term memory"

**Verdict: reject for now.**

**Why it is tempting:** memory sounds like the missing piece.

**Why not:** code search (Grep/Glob/Read) is the right retrieval for code. The existing session FTS is useful; a vector DB adds infrastructure, stale-index problems and privacy concerns for marginal recall. If memory is the product, it deserves its own project.

**Revisit if:** benchmarks show retrieval is the bottleneck on large repos and code search is insufficient.

---

### 15. "Rewrite in Rust/Go for performance"

**Verdict: reject.**

**Why not:** the bottleneck is model latency and tokens, not TypeScript. The event loop and JSONL are not CPU-bound. A rewrite would destroy the existing tests and ecosystem position.

**Revisit if:** profiling shows a real CPU/memory bottleneck at 10× current scale.

---

### 16. "Cloud / team / SaaS"

**Verdict: reject.**

**Why not:** local-first is the brand and the security story. Multi-tenant collaboration changes the architecture (auth, storage, isolation, billing) and is not the differentiator.

**Revisit if:** the local product is successful and teams explicitly ask to share sessions.

---

### 17. "Drop the TUI and go web-only"

**Verdict: reject.**

**Why not:** terminal users are the core audience; the TUI is cheap to keep as a client once the runtime exists. Killing it would alienate the existing user (the author).

**Revisit if:** the web UI reaches parity and terminal usage collapses.

---

### 18. "Chase Claude Code feature parity"

**Verdict: reject.**

**Why not:** you will always be behind, and most features (IDE integration, cloud tasks, telemetry, auto-update) are not the moat. Choose a few high-value features (subagents, worktrees, permissions, MCP, sessions) and make them coherent with stack control. Parity is a strategy for a funded team, not a solo project.

**Revisit if:** the product becomes a general-purpose Claude Code replacement with a team.

---

### 19. "Just use Claude Code / OpenCode / Pi"

**Verdict: reject as a response to this project, but recommend it to users who do not need stack control.**

**Why it is tempting:** they are more mature.

**Why not:** the entire premise is that the stack should be visible and controllable. If you do not need that, use the mature tools. The project should be honest about its niche, not pretend to compete on general capability.

**Revisit if:** the cache/stack thesis is disproven (e.g. providers stop billing cache or make it opaque and uncontrollable).

---

### 20. "OpenCode already gets 98.8% cache hits, so cache control is pointless"

**Verdict: reject the conclusion, keep the evidence.**

**Why it is tempting:** the aap data shows 1.53B cached tokens and a 98.8% hit rate on DeepSeek.

**Why not:** that is **automatic provider-side caching** on DeepSeek/Ollama. Anthropic requires explicit `cache_control` breakpoints; Claude Code and StackPilot pay for cache writes and can lose them on prefix mutation. The aap data actually shows what does matter on auto-caching providers: tool-result size (72% of spend) and context growth (1,541 messages / 720k cached tokens). Cache is one instrument, not the whole product.

**Revisit if:** all providers move to automatic, opaque caching and expose no breakpoint control. Then pivot to context/tool-result/agent observability.

---

### 21. "Skip compaction — the model has a 1M context"

**Verdict: reject as a default.**

**Why it is tempting:** DeepSeek sessions reached 720k cached tokens and still completed; long windows reduce the need to summarize.

**Why not:** cost, latency and attention degrade long before the hard limit. The aap data shows 18.6% of requests over 500 messages and latency tails to minutes. On premium models the same context is expensive. Compact adaptively by model, not never.

**Revisit if:** a model shows no quality or latency degradation at 1M tokens on coding benchmarks, and its cache pricing makes long contexts cheaper than a summary call. Even then, keep the budget visible.

---

### 22. "Copy OpenCode's tool set wholesale"

**Verdict: reject; copy the semantics that fit.**

**Why it is tempting:** v2 is lean and proven on real sessions.

**Why not:** StackPilot's tools are already leaner than v1 and shaped like Claude Code, which the model is trained on. Wholesale replacement would churn the cache prefix and lose ReadMore/paging/Patch. Copy the **semantics** — `subagent` with sessionID/background, `question`, shell with background/output spill, read with images/PDF/dirs — not the exact names or schemas.

**Revisit if:** StackPilot's tool schemas prove to be a measurable drag in A/B tests.

---

## Criticism that is NOT worth acting on

These are common reactions that sound substantive but are not:

1. **"It's not original; it copies Claude Code."** Copying trained tool schemas and the event-tree shape is correct engineering. The original parts (cache ledger, pure policies, paging) are real. Originality is not the goal; control is.
2. **"Use the official SDK."** The SDK hides the request shape, which is the point of the project. A transport adapter is the right amount of abstraction.
3. **"More unit tests = quality."** The repo has 300+; the gap is e2e, fault injection and benchmarks. Adding 200 more pure-function tests would not move the needle.
4. **"The TUI needs panes / vim keys / themes."** That is polish on a surface that is not the product. The web control plane is the better investment.
5. **"Add agents because Claude Code has them."** Agents are only valuable when persisted, visible, costed and safe. Otherwise they add cost and confusion.
6. **"The name/branding is the problem."** No. The architecture is.
7. **"Rewrite the reducer in a functional style / add event sourcing abstractions."** It is already a pure reducer. More abstraction would obscure a simple, working model.
8. **"Add benchmarks from day one or it's not engineering."** Benchmarks are needed now, but they do not replace correctness. Do both; do not use "no benchmark" as an excuse to avoid the runtime.

---

## Criticism that IS worth acting on now

1. **Subagent permission/mode bypass, recursion, and missing cost attribution.** Fix before any demo on a real repo.
2. **The missing runtime boundary.** Every requested feature depends on it.
3. **Session product surface.** The data model is already there; the cost is mostly API/CLI.
4. **Documentation drift.** Cheap, and it protects the "evidence-driven" brand.
5. **No e2e/benchmark harness.** Without it, "better" is opinion.
6. **Coarse permissions.** Tool-name allowlists are not enough for autonomy; argument rules + worktrees + checkpoints.
7. **Packaging.** `npm link` is not an install story.

---

## The strongest counterargument to this plan

> "You are telling me to spend 2–3 months building a runtime and a UI for a niche cost-control feature, when I could use Claude Code today and get 90% of the value."

This is a fair objection. The answer is not "StackPilot is better." The answer is:

- If you want the best general coding agent today, use Claude Code. This plan does not dispute that.
- If you want to _see and control the stack_, compare cache policies, run local models/providers, and own the session data, no mature tool gives you that.
- The runtime/UI is what makes that control usable by more than one person. Without it, the project remains a personal research harness.

If that niche is not worth 2–3 months, choose Option D (narrow research harness) and skip the UI. Do not build a half-product that is neither.

---

## Revisit triggers (summary)

| Idea                        | Revisit when                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| Workflow replaces loop      | Only for repeatable chores, as a graph above the loop                                                |
| Build on Claude Code        | Only if stack control stops being the thesis                                                         |
| Build on OpenCode           | Only as an optional adapter/benchmark backend                                                        |
| Build on Pi                 | Only after a successful 2-day spike for a pivot                                                      |
| UI first                    | Never; runtime first; read-only viewer is the exception                                              |
| Swarm                       | A benchmark shows 10+ agents win on cost and wall clock                                              |
| DSL/editor                  | Users repeatedly run the same multi-step chore                                                       |
| More tools                  | A benchmark-required tool cannot be MCP                                                              |
| 15 providers                | User demand or a specific model for routing                                                          |
| Ink/TUI rewrite             | Strong terminal-only demand                                                                          |
| Sandbox                     | Autonomous untrusted-repo use becomes supported                                                      |
| MCP                         | After M1–M2; earlier only for a must-have integration                                                |
| RAG/vector DB               | Retrieval proven to be the bottleneck                                                                |
| Rust/Go rewrite             | Real CPU/memory bottleneck at 10× scale                                                              |
| Cloud/team                  | Local product successful and teams ask for sharing                                                   |
| Web-only                    | Web reaches parity and terminal usage collapses                                                      |
| Feature parity              | A funded team and a general-purpose strategy                                                         |
| Cache-only product          | All providers cache automatically and expose no breakpoint control                                   |
| Never compact               | A model shows no quality/latency degradation at 1M tokens and long context is cheaper than a summary |
| Wholesale OpenCode tool set | StackPilot's schemas measure as a drag in A/B tests                                                  |
