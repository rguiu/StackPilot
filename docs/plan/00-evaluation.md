# 00 — Evaluation

## Snapshot

| Item                 | Value                                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Version              | `0.1.0` (single author, early)                                                                                                                         |
| Language / runtime   | TypeScript, ESM, strict, Node ≥ 20                                                                                                                     |
| Source size          | ~11.7k lines including tests; ~29 test files                                                                                                           |
| Runtime dependencies | `@clack/prompts`, `better-sqlite3`, `smol-toml`                                                                                                        |
| Providers            | Anthropic Messages API + Bedrock (proxy and native SigV4)                                                                                              |
| Tools                | 15 in the registry (Read, Write, Edit, Patch, Bash, Grep, Glob, WebFetch, TodoWrite, SearchHistory, Skill, SearchMemory, SearchFiles, ReadMore, Agent) |
| Session format       | append-only JSONL event tree (`parentUuid → uuid`), Claude Code compatible subset                                                                      |
| CI                   | typecheck + lint + prettier + tests on Node 20/22                                                                                                      |
| Tests claimed        | 300+ cases; this checkout could not run them (no `node_modules`)                                                                                       |

This is not a prototype. The core is coherent, tested, and has a clear thesis. The problem is not quality; it is **shape**.

---

## Scorecard

Scores are relative to "a serious local coding agent", not to a funded product.

| Dimension               |  Score | Why                                                                                                                                               |
| ----------------------- | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent loop              | 8 / 10 | Clean dependency injection, tool_use/tool_result invariant, parallel read-only batching, interrupts.                                              |
| Prompt-cache control    | 9 / 10 | Best-in-class for a small agent: 4 breakpoints, fingerprint ledger, regen prediction, append-only policies.                                       |
| Cost accounting         | 7 / 10 | Per-request cost, cache r/w, pricing tables. **Subagent cost is not counted** — a real hole in the value prop.                                    |
| Session data model      | 8 / 10 | Event tree with deterministic reducer and Claude transcript compatibility.                                                                        |
| Session product surface | 3 / 10 | No fork, no branch UI, no resume-by-id, no index, no attach, no checkpoints.                                                                      |
| Observability / events  | 4 / 10 | Terminal callbacks and stats lines. No typed event stream, no live agent state, no replay of runtime events.                                      |
| Multi-agent             | 4 / 10 | Works, but invisible, ephemeral, uncosted, unsafe. No depth limit, no per-agent permissions, no worktree isolation.                               |
| UI / UX                 | 5 / 10 | Clean REPL with markdown and permissions. Not a control surface. No steering, no queue, no task view.                                             |
| Extensibility           | 3 / 10 | Hooks + skills. No MCP, no plugins, no LSP, no image input, no `@` file mentions.                                                                 |
| Security                | 5 / 10 | SSRF guard and opt-in path confinement are good. Permission model is tool-name-only; Bash allowlist is all-or-nothing; subagents bypass the gate. |
| Testing / engineering   | 8 / 10 | Good unit coverage of pure core, CI, lint, strict TS. No committed e2e or benchmark harness.                                                      |
| Documentation           | 8 / 10 | Unusually honest and deep. But visibly stale in several places (see below).                                                                       |
| Product / packaging     | 5 / 10 | Global link works; no published install story; history search assumes the aap proxy.                                                              |
| Strategic clarity       | 5 / 10 | Is it a research harness, a Claude Code alternative, or a platform? The docs and the code disagree.                                               |

---

## What is genuinely good

### 1. The cache/stack thesis is real and defensible

`src/core/cache.ts` is the most valuable file in the repo. It does three things competitors mostly hide:

- places all four cache breakpoints deliberately (static system split, anchor on the first message, moving on the last non-empty message);
- fingerprints the prefix the way the server keys it, stripping `cache_control`;
- predicts invalidation _before_ a request and reconciles against server usage _after_.

That is a genuine product surface, not a gimmick. No mainstream coding agent exposes it this way. It is the reason the project should exist.

### 2. Append-only stack discipline is enforced, not hoped for

The pure context policies (`src/core/policies.ts`) return new arrays and run before storage, so the on-wire prefix stays byte-stable. Read deduplication happens at execution time, before the result enters the event tree. Compaction is an append-only `isCompactSummary` event. This is the correct design for prompt caching, and it is rare.

### 3. Deterministic sessions

`src/core/reducer.ts` replays a real Claude Code rewind transcript bit-exact. The event tree with `parentUuid` is a strong foundation for fork/rewind/resume. The data model is already ahead of the product.

### 4. Good failure-mode thinking in the loop

The tool_use/tool_result backfill invariant (`src/core/loop.ts`) is exactly the kind of thing that separates a toy from a usable agent. Parallel read-only batching is shipped (despite the older improvement doc saying it is not), with a `parallelSafe` + `runPermitless` gate.

### 5. Progressive tools and contraction

Starting with Read/Grep/Glob and activating schemas on first use is a real cache win, and contraction prevents unbounded prefix growth over long sessions. This is the kind of optimization that only a stack-controlling client can do.

### 6. Honest engineering culture

`docs/KNOWN_ISSUES.md`, `docs/OWNERSHIP_ANALYSIS.md` and the changelog document warts and cross-validate costs against an independent proxy. CI is real. The code comments explain _why_. That is a strong base for a maintainer.

### 7. The aap/OpenCode evidence both validates and corrects the thesis

The local profiler database contains 96 recorded OpenCode sessions and ~9,000 requests. Full analysis: [07-opencode-aap-findings.md](07-opencode-aap-findings.md).

It validates:

- subagents should be real child sessions with resumable ids and background execution (OpenCode v2 does this);
- tool results dominate spend (72% of cost; 81.5% of requests), so paging/dedup/eviction matter;
- context can grow to 1,541 messages / 720k cached tokens, so compaction and context budgets matter;
- lean tool descriptions work (v2 cut them 63% with no loss of capability).

It corrects:

- **Cache is not the only lever.** OpenCode on DeepSeek already hits 98.8% cache (1.53B cached tokens) because the provider caches automatically. StackPilot's explicit cache control is most valuable on Anthropic/premium providers. On auto-caching providers, the differentiator is context and tool-result control.
- **Synchronous subagents fail.** 10/41 v1 `task` calls and 2/3 v2 `subagent` calls timed out; results averaged 3k–7.5k tokens and reached 12.5k. Background + resumable child sessions + result caps are necessary, not optional.

This is why the plan positions StackPilot as control of the **whole stack**, not "better caching."

---

## What is weak

### 1. No runtime boundary — the terminal is the architecture

Evidence:

- `src/tui/app.ts` creates readline, owns the turn loop, renders streaming output, answers permissions, manages spinners, and runs slash commands in one function.
- `src/cli/main.ts` wires config, registry, tools, hooks, memory, session and TUI together.
- `TurnIO` (`src/core/loop.ts`) is a terminal-shaped interface: `onText`, `onToolStart(name, input)`, `onToolEnd(name, output, isError)`, `permit`. It has no event ids, no usage events, no agent lifecycle, no subagent events.
- There is no way for a second client to attach, no server, no event log separate from the conversation JSONL.

Consequence: "show active agents" is currently impossible without invasive changes. The UI idea is not wrong; it is blocked by this layer.

### 2. Subagents are second-class and unsafe

`src/core/subagent.ts` builds an ephemeral message array, runs tools directly through `executeTool`, and returns text. It never touches `SessionStore`.

Specific problems:

- **Permission bypass.** `runSubagent` calls `executeTool` directly. It never calls `io.permit`. A `general` subagent can run Bash/Write/Edit with no prompt, even though the parent `Agent` call was approved once.
- **Plan-mode bypass.** `dispatchTool` refuses mutating tools in plan mode; the subagent path does not.
- **No depth limit.** `pickTools` for `general` includes the `Agent` tool (the registry contains it). A general subagent can spawn another, recursively.
- **No cost attribution.** `SubagentResult.usage` is formatted into text, but `TurnStats` never sees it. `/usage` and the dollar meter undercount every delegation.
- **No persistence.** If the process dies mid-subagent, the work is gone and the parent has only an interrupted tool_result.
- **No visibility.** The only signal is a spinner. The parent cannot show which agent is running, on what task, with what model, at what cost.
- **No per-agent policy.** No tool allowlist beyond `explore` vs `general`, no model routing per type, no worktree isolation, no max turns enforced per type beyond a global number.

This is the highest-severity area in the codebase.

### 3. Sessions are a data model, not a product

The tree supports branching; the product does not:

- `-c` resumes the newest session for the cwd, or shows a picker. There is no `--resume <id>`, no cross-project list, no `attach`.
- No `/fork`, `/branches`, `/switch`, `/rewind`, `/name`.
- No session index: `SessionStore.summariesFor` reads and parses every JSONL file in the project directory to build previews. That is O(all sessions) on every picker open.
- No single-writer protection across processes. Two `stackpilot -c` processes can append to the same file; `SessionStore.writing` only guards in-process.
- No file checkpoints. Rewinding messages would leave files modified, which is a dangerous mismatch.
- The active-path rule ("last uuid line in file order") assumes one writer. Child agents or a daemon would need separate files or a stronger leaf rule.

### 4. Provider seam leaks

`MessagesRequest` is Anthropic-shaped (`system`, `tools`, `messages`). `cache.ts` is Anthropic-specific. Bedrock duplicates request/stream logic. `TransportConfig` mixes model, auth, cache TTL, thinking, retry and provider. This is fine for two providers, but it blocks per-agent routing, OpenAI-compatible providers, and a clean test double.

### 5. Extensibility is thin for a platform play

Hooks and skills exist. There is no MCP, no plugin API, no LSP, no image input, no `@` file references, no background shell, no custom agent definitions. Meanwhile:

- Claude Code has subagents with frontmatter, hooks, MCP, skills, plugins, worktrees, background agents.
- OpenCode has plugins, MCP, agents, worktrees, PTY, forms, jobs.
- Pi has extensions, packages, RPC/SDK, providers, skills, templates.

If StackPilot wants to be a daily driver, "15 built-in tools" is not the moat; integration is.

### 6. Permission model is too coarse for autonomy

- Allowlists are keyed by tool name. "Allow Bash for this session" means _all_ shell commands, forever.
- No argument-level rules (`Bash(git push *)`), no path rules beyond the global `confineToWorkspace`.
- No permission modes beyond build/plan; headless defaults to deny unless `--yolo`.
- No sandbox, no worktree isolation, no checkpoint-before-edit.
- Subagents bypass all of it (above).

Autonomous or semi-autonomous use on a real repo is not safe yet.

### 7. No committed e2e or benchmark harness

The unit tests are good, but the repo does not contain:

- an end-to-end test that runs a session against a fake or recorded transport and asserts the tree, cost and events;
- a benchmark suite (Terminal-Bench subset, SWE-bench-lite, or a curated 20-task suite);
- a reproducible A/B harness for context policies;
- a fault-injection test for crash recovery.

The project's whole pitch is evidence. The evidence lives in docs and the aap proxy, not in the repo's test command.

### 8. Documentation drift

Concrete examples:

- README says "90 tests" in one place, while `OWNERSHIP_ANALYSIS.md` says 176 → 223 → 295.
- `docs/PLAN.md` says "TUI later (Phase 5, maybe never)" but the TUI shipped.
- `docs/OPTIMIZATION_IDEAS.md` says 3 cache breakpoints; the code uses 4.
- `docs/IMPROVEMENTS_2026-07-23.md` recommends parallel tool execution; `src/core/loop.ts` already implements it.
- README says 14 tools; the registry has 15.
- `IMPLEMENTATION.md` is explicitly frozen at P2b.

This matters because the brand is "measure everything, don't guess." Stale docs read as unmeasured claims. Fix with a single source of truth and generated status.

### 9. Strategic ambiguity

The docs oscillate between:

- a lean Claude Code alternative,
- a cache/cost research harness,
- a platform with hooks/skills/memory/subagents.

Each implies different work. A research harness does not need a web UI. A daily driver needs MCP, LSP, images, worktrees and a real install story. A platform needs a stable extension API. Trying to be all three at ~12k LOC is why the surface feels broad but the product surface feels thin.

---

## Bugs and risks found in this pass

Ordered by severity. Some are already documented; the subagent ones are not.

| Severity | Issue                                     | Where                                              | Why it matters                                                                                              |
| -------- | ----------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **P0**   | Subagent tools bypass the permission gate | `src/core/subagent.ts` (`executeTool` direct call) | A one-time "allow Agent" approval lets a general subagent run arbitrary Bash/Write/Edit silently.           |
| **P0**   | Subagent ignores plan mode                | `src/core/subagent.ts`                             | Plan mode promises read-only; a general subagent can mutate.                                                |
| **P0**   | Unbounded recursive agents                | `src/core/subagent.ts` + `src/tools/agent.ts`      | `general` subagents get the `Agent` tool; no depth limit. Cost/runaway risk.                                |
| **P1**   | Subagent cost/usage not in parent stats   | `src/tools/agent.ts` → `TurnStats`                 | The cost meter and `/usage` underreport every delegation. Undermines the core value prop.                   |
| **P1**   | No single-writer session lock             | `src/session/store.ts`                             | Two processes on the same session can corrupt the append-only file.                                         |
| **P1**   | No file checkpoints before mutation       | tools/loop                                         | A message rewind would not restore files; autonomous runs have no undo.                                     |
| **P1**   | `activePath` assumes one append stream    | `src/core/reducer.ts`                              | Concurrent child agents or a daemon sharing a file would pick the wrong leaf. Child session files solve it. |
| **P2**   | Provider shapes leak into core            | `transport/anthropic.ts`, `core/cache.ts`          | Blocks clean multi-provider routing and test doubles.                                                       |
| **P2**   | Session index is O(all files)             | `SessionStore.summariesFor`                        | Picker gets slow with many sessions; blocks a UI list.                                                      |
| **P2**   | Headless permissions are deny-or-yolo     | `src/cli/io.ts`                                    | No allowlist/rules for CI; forces `--yolo`.                                                                 |
| **P2**   | `process.cwd()` inside core               | `compact.ts`, `subagent.ts`, loop                  | Portability/testability; documented but unfixed.                                                            |
| **P3**   | Project slug collisions                   | `src/session/store.ts` (`projectSlug`)             | `/a/b.c` and `/a/b-c` map to the same directory.                                                            |
| **P3**   | Default iteration counts drift            | loop 40 vs config 200; subagent 10 vs config 80    | Confusing, but overridden in the composition root.                                                          |
| **P3**   | `prewarmCache` with thinking budget       | `src/core/loop.ts`                                 | `maxTokens: 1` plus a thinking budget may be rejected by some models.                                       |

Already fixed (credit): patch corruption, thinking-block flattening, mid-stream retry duplication, unguarded SSE JSON, path confinement, SSRF, Bash process-group kill, `ContentBlock` union.

---

## What criticism is worth taking

Worth acting on now:

- The subagent safety/cost cluster. This is not polish; it is a correctness and trust issue.
- The runtime boundary. Every requested feature (UI, active agents, fork, resume, steering) depends on it.
- Session product surface. The data model is already there; the cost is mostly API/CLI work.
- Documentation drift. Cheap to fix, directly protects credibility.
- An e2e + benchmark harness. Without it, "improvement" is opinion.

Not worth acting on:

- "Rewrite the TUI with Ink/React." The web control plane is a better use of the same effort.
- "Chase Claude Code feature parity." You will always be behind, and most features are not the moat.
- "Add more built-in tools." The ecosystem has MCP; fewer, better tools + integration wins.
- "Add multi-provider support now." Define the seam; ship Anthropic/Bedrock; add providers on demand.
- "Use Claude Code/OpenCode as the core." That deletes the thesis.

---

## Net assessment

**Strong core, incomplete product, one real moat.** The code is better than the product surface suggests, and the thesis is better than the feature list suggests. The fastest path to something excellent is not a rewrite or a pivot to another agent's foundation. It is:

1. make agents safe and visible,
2. make sessions a real product,
3. expose the runtime through a typed event protocol,
4. put a local control plane on top,
5. only then add workflow/task orchestration.

The alternative — staying a beautiful REPL with a unique cache ledger — is respectable, but it caps the project at "interesting tool for one power user." Option C is the version that can be used daily and shown to others.
