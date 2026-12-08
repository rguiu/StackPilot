# 02 — Build vs integrate: OpenCode, Pi, Claude Code

This is the strategic question behind the request. The short answer:

| Option                              | Verdict                                                                                                  |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Build the core on **Claude Code**   | **No.** It is the black box StackPilot exists to replace. Interop only.                                  |
| Build the core on **OpenCode**      | **No.** Excellent reference architecture; adopting it makes you an OpenCode client and deletes the moat. |
| Build the core on **Pi**            | **Only as a timeboxed spike.** Strongest "build on" candidate, but Pi owns the loop/context.             |
| Keep the own core, add runtime + UI | **Yes.** This is the recommended path.                                                                   |
| Integrate at the edges              | **Yes.** Transcripts, CLAUDE.md, skills, hooks, MCP, headless protocol.                                  |

---

## What each one actually is (2026)

### Claude Code

A closed-source, best-in-class coding agent with the deepest UX and ecosystem:

- Subagents as Markdown files with frontmatter: tools, model, permission mode, hooks, MCP servers, max turns, `isolation: worktree`, background, resume.
- Built-in Explore / Plan / general-purpose agents; nested subagents with a depth limit.
- Plan mode, permissions with argument-level rules, hooks, skills, plugins, MCP.
- Sessions: continue, resume, picker, worktrees, background agents, agent view, cross-session messaging, agent teams.
- Headless `-p`, JSON/stream-json, Agent SDK.

**What it gets right:** orchestration, safety, ergonomics, model tuning, ecosystem. **What it hides:** the message stack, cache decisions, compaction policy. That is exactly StackPilot's thesis. Building on Claude Code would make StackPilot a wrapper around the thing it criticizes.

### OpenCode (V2)

An open-source (MIT) agent with a server/client architecture:

- Local server with an HTTP API (~205 operations) and an event stream.
- TUI, desktop and web clients; SDK embedding (`@opencode/sdk`); plugins.
- Sessions: create, fork, get, list, active, move, archive, export/import, stats, diff, revert (stage/commit), inbox (`steer` vs `queue`), interrupt.
- Subagents are child sessions: the `subagent` tool takes `sessionID` to resume a child and `background` to run asynchronously.
- Jobs: shell, subagent, image, video, codemode. Worktrees, PTY, permissions, forms, agents, MCP.

**What it gets right:** the runtime shape StackPilot needs — single server, event stream, session fork/revert/inbox, worktrees, multi-client. **What it costs:** a very large, fast-moving codebase and its own context/stack opinions. Adopting it as the foundation means you inherit its data model, plugin API and release cadence. You would be building an OpenCode client/plugin, not StackPilot.

### Pi (1.0)

A minimal, MIT agent harness:

- Four modes: interactive TUI, print/JSON, RPC over stdio, SDK.
- Tree-structured sessions in a single file, `/tree`, labels/bookmarks, `/export` HTML, `/share` gist.
- Extensions (TypeScript modules with tools, commands, keybindings, events, full TUI), skills, prompt templates, themes, packages.
- 15+ providers, model switching mid-session.
- Customizable compaction, `AGENTS.md`, `SYSTEM.md`, dynamic context.
- Deliberately **no subagents, no plan mode, no built-in todos, no background bash**; build them via extensions/packages. MCP + Codemode added later.

**What it gets right:** minimalism, sessions as trees, extension surface, provider coverage, programmatic modes. **What it costs:** Pi owns the loop and context engineering; the message stack is not exposed the way StackPilot exposes it. Building on Pi means becoming an extension/package, and you would still have to build agents/workflow. It is the strongest "build on" option, but it is a different product.

---

## What the aap traces add

The local `ai-agent-profiler` database contains 96 recorded OpenCode sessions and ~9,000 requests. They are the best evidence we have about how a mature agent actually behaves; the full analysis is in [07-opencode-aap-findings.md](07-opencode-aap-findings.md). Five findings change the build-vs-buy calculus:

- **OpenCode v2 already implements the runtime shape this plan recommends.** Subagents are child sessions with a `sessionID` the parent can resume, plus `background` execution. That is not a reason to build on OpenCode; it is confirmation that M2 is the right design.
- **OpenCode v2 cut tool descriptions by ~63%** (15.7k → 5.7k chars) and tool tokens by ~41%, while adding tools. Lean tool definitions are a real lever; StackPilot already has short descriptions, so keep it that way.
- **Tool results are 72% of spend** (7,411 of 9,087 requests; $44.91 of ~$62.5). The agent loop after tool output, not the user prompt, is the cost center. StackPilot's paging/dedup/eviction is validated.
- **Context grows aggressively.** 18.6% of requests had >500 messages; the worst had 1,541 messages and 720k cached tokens. Auto-compaction is a differentiator, but it must be model-aware.
- **Synchronous subagents time out.** 10/41 `task` calls and 2/3 v2 `subagent` calls timed out; results averaged 3k–7.5k tokens and reached 12.5k. Background + resumable child sessions + result caps are necessary.

The nuance for the "build on" decision: OpenCode's design is a great reference, but its cache hit rate is already 98.8% on DeepSeek's automatic cache, and its weakness is context discipline. StackPilot's differentiator should be **the whole stack** — context, tool results, agents, cost — not cache alone.

---

## Comparison matrix

| Concern               | StackPilot today             | Claude Code                            | OpenCode V2          | Pi 1.0               |
| --------------------- | ---------------------------- | -------------------------------------- | -------------------- | -------------------- |
| Loop                  | Own, pure-ish, injectable    | Closed                                 | Own                  | Own                  |
| Message-stack control | **Best exposed**             | None                                   | Limited/public API   | Limited              |
| Cache observability   | **Fingerprint ledger**       | Hidden                                 | Provider config only | Not the focus        |
| Session tree          | Data model only              | Yes + picker                           | Yes + fork/revert    | Yes + `/tree`        |
| Fork                  | No                           | Rewind/checkpoints; fork via subagents | Yes (API)            | Yes (tree)           |
| Resume by id          | No                           | Yes (picker)                           | Yes                  | Yes                  |
| Subagents             | Ephemeral, invisible         | Deep, safe, background                 | Jobs/subagents       | Extensions/packages  |
| Active-agent UI       | No                           | Agent view / background                | Desktop/web          | TUI + packages       |
| Permissions           | Tool-name allowlist          | Argument rules + modes                 | Rules + broker       | Extensions           |
| Worktrees             | No                           | Yes                                    | Yes                  | Via extensions       |
| MCP                   | No                           | Yes                                    | Yes                  | Yes                  |
| LSP                   | No                           | Yes                                    | Yes (config)         | Via extensions?      |
| Providers             | Anthropic + Bedrock + OpenAI | Anthropic                              | Many                 | 15+                  |
| Extensibility         | Hooks + skills               | Plugins/hooks/skills/MCP               | Plugins/MCP          | Extensions/packages  |
| Server/daemon         | No                           | Background agents                      | **Yes**              | RPC/SDK              |
| Event stream          | No                           | Internal                               | **Yes**              | Events in extensions |
| Install story         | `npm link`                   | Mature                                 | Mature               | Mature               |
| License               | MIT                          | Closed                                 | MIT                  | MIT                  |

---

## The build-on calculus

### Building on Claude Code

**Tempting because:** it already has the best agents, permissions, worktrees, MCP, hooks and UI. You could focus on orchestration and a UI.

**Why not:**

- You cannot control the message stack, cache breakpoints or compaction. That is StackPilot's reason to exist.
- You would be subject to Anthropic's product decisions and rate limits.
- Your "better cache" claims become unverifiable.
- The Agent SDK/headless protocol is a client contract, not an extension point for the stack.

**Do instead:** interop.

- Import/export Claude Code JSONL transcripts (the reducer already replays them).
- Read `CLAUDE.md`, `.claude/agents/*.md`, skills, hooks.
- Optionally run `claude -p --output-format stream-json` as an external agent for A/B benchmarks.
- Publish comparison results through aap.

### Building on OpenCode

**Tempting because:** its V2 API already has sessions, fork, revert, inbox, worktrees, jobs, events and multi-client. You could write a thin client and get 80% of the product for free.

**Why not:**

- The moment you depend on its server, its session model is your model. StackPilot's cache ledger and policies do not map cleanly onto its abstraction.
- V2 is large and moving fast; a fork is expensive to maintain; plugin APIs are partly experimental.
- Its event/session schemas are extensive (579 schemas in the OpenAPI doc). You would spend your time integrating, not differentiating.
- It already has a UI and a TUI. What would StackPilot add? A cache dashboard. That is a plugin, not a product.

**Do instead:** use it as the reference architecture.

- Copy the _shape_: single server, event stream, session fork/revert, inbox, jobs, worktrees, permission broker.
- Optionally ship an OpenCode adapter later (drive its server for tasks where its ecosystem is stronger), but keep the core independent.

### Building on Pi

**Tempting because:** it is minimal, MIT, tree-sessioned, extensible, provider-rich, with RPC/SDK and a packaging story. It is philosophically the closest to "a harness you own."

**Why not (by default):**

- Pi owns the loop, system prompt, context management and compaction. StackPilot's differentiator is precisely control of those.
- It deliberately omits subagents/plan/todos; you would build the orchestration layer anyway.
- Its extension API is powerful but not designed around cache-breakpoint control.
- You would inherit its release cadence and data model.

**When it becomes right:** if you decide the product is **"the best workflow/observability layer for coding agents"**, not "the best stack-controlling agent core." In that world, Pi is a strong substrate: build StackPilot as a Pi package/extension with a web control plane, and let Pi handle providers/sessions/TUI. Timebox a spike to 2 days; do not commit without a working prototype of agent persistence + event streaming + cost attribution.

**Spike acceptance:**

- Spawn a child Pi agent from an extension, stream its events to a parent, persist it as a child session, attribute cost.
- Expose a cache/usage view from Pi's events.
- If either is impossible or fragile, reject.

---

## Integration opportunities (do these regardless)

These are cheap, high-value, and do not compromise the core:

1. **Transcript compatibility** — import/export Claude Code JSONL. The reducer is already a superset. This gives users a migration path and gives you test fixtures.
2. **Config compatibility** — read `CLAUDE.md`, `.claude/agents/*.md`, `~/.claude/settings.json` env (already done for Bedrock), skills.
3. **Hooks compatibility** — keep the JSON-on-stdin contract; add hook points that match Claude Code's names where sensible.
4. **MCP client** — after the runtime. MCP is the ecosystem's extension standard; not having it is a daily-driver gap. Load tool schemas lazily so MCP does not bloat the cache prefix.
5. **Headless protocol** — a stable JSON event stream (`--output-format stream-json`) makes StackPilot scriptable and comparable to Claude Code/Pi.
6. **A/B harness** — run the same task through StackPilot and Claude Code/Pi, record via aap, publish cost/cache/wall-clock. This is the evidence that backs the thesis.

---

## Decision matrix

Use this to decide, not to hedge:

| If the goal is…                | Build this                                        | Do not build                     |
| ------------------------------ | ------------------------------------------------- | -------------------------------- |
| Prove cache/stack superiority  | Own core + runtime + benchmark harness            | A UI, more tools, more providers |
| Daily-driver coding agent      | Own core + runtime + UI + MCP + LSP + worktrees   | A workflow DSL, a swarm          |
| Workflow/orchestration product | A runtime/control plane; consider Pi as substrate | A new agent core                 |
| Fastest path to a usable tool  | Use Claude Code/OpenCode; contribute plugins      | Rebuilding everything            |
| Research artifact              | Narrow cache/cost core + aap integration          | UI, packaging, multi-agent       |

The recommended identity (Option C) is row 2, with row 1's benchmark discipline. That means: **own core, own runtime, own UI, integrate at the edges.**

---

## The pushback

**"Use what they already defined."** This sounds efficient, but what they defined is their product. Claude Code defines a closed stack; OpenCode defines a large session API and its own context model; Pi defines a minimal harness that deliberately omits orchestration. None of them expose the cache/stack control that is StackPilot's only defensible difference. Reusing their definitions means giving up the reason to exist.

**"A UI is the differentiator."** No. A UI is a multiplier on a runtime. Without persisted agents, events and permissions, it is a prettier transcript. With them, it is a control plane. Build the runtime first.

**"Multi-agent is the future."** For coding, the useful pattern is narrow: 1 main agent + 2–4 read-only explorers + occasional isolated writers in worktrees. A 20-agent swarm is mostly cost, merge conflicts and orchestration theater. Optimize for 1–8 agents, with hard concurrency and cost budgets.

**"Fork/rewind is a checkbox."** It is a product feature with semantics: message fork vs workspace fork vs file checkpoint. Get the semantics right before the UI. See [03-sessions.md](03-sessions.md).

**"Workflow means deterministic pipelines."** For repeatable chores, yes. For the main dev loop, no. Coding is search; the loop must stay. The workflow layer is a task graph + approvals + scheduling, not a script that replaces the model's judgment.

---

## What to borrow from each, concretely

From **Claude Code**:

- subagent definitions as files with tools/model/permissions/isolation;
- depth limits and per-type tool allowlists;
- worktree isolation for writers;
- resume/fork semantics and a session picker;
- argument-level permission rules;
- the idea of a background agent + agent view (as a UI requirement).

From **OpenCode**:

- server/client split with an event stream;
- session fork/revert/inbox verbs;
- jobs for background subagents/shell;
- worktree API;
- permission broker with `once/always/reject`;
- session stats/diff.

From **Pi**:

- sessions as trees in one file (or a clean directory layout);
- `/tree`, labels, export/share;
- extension/package model (if you ever open the platform);
- RPC/SDK modes;
- minimal system prompt and `AGENTS.md`-style instructions;
- provider coverage as a later seam.

From **StackPilot** (keep):

- cache fingerprint ledger and 4-breakpoint placement;
- append-only context policies;
- ReadMore paging;
- progressive tools + contraction;
- event-sourced compaction;
- honest cost accounting (once subagents are included).

---

## Verdict

**Build the core. Borrow the runtime shape. Integrate at the edges. Spike Pi only if you pivot.**

The worst outcome is a half-adopted foundation: an OpenCode client with a cache dashboard, or a Pi extension that cannot control the stack. The second-worst is a beautiful from-scratch UI on top of an unobservable loop. Avoid both.
