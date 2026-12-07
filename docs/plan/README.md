# StackPilot — evaluation and plan

**Date:** 2026-12-06  
**Status:** proposal. Nothing here is committed work.  
**Scope:** project evaluation, target architecture, loop-vs-workflow, active-agent UI, sessions/fork/resume, build-vs-integrate against OpenCode / Pi / Claude Code.

---

## Verdict in one paragraph

StackPilot is a real, well-built agent core with one genuinely differentiated asset: **control and observability of the message stack and prompt cache**. It is not a toy, and the pure-core design is good enough to build on. But today it is a _library core wearing a CLI costume_: the terminal owns the loop, subagents are invisible and unsafe, and the session tree is a data model with almost no product surface. The next move is **not** to replace the loop with a workflow, and **not** to build a UI first. The next move is to add the missing layer between the core and the terminal: a durable, evented **agent runtime**. That runtime is the prerequisite for active-agent visibility, forking/resuming, background work, and any UI worth building.

**Recommendation:** keep the stack-control core, become a **local-first agent runtime with a control plane** (Option C in [02-build-vs-buy.md](02-build-vs-buy.md)). Do not build the core on top of Claude Code, OpenCode, or Pi. Integrate with them at the edges.

---

## TL;DR

1. **Do not replace the loop with a workflow.** Coding is iterative search. A fixed workflow is a worse primary control structure. A workflow belongs _above_ the loop as a task graph + approvals + agent lifecycle.
2. **"Pure loop" is not the real problem.** The real problem is that StackPilot has no runtime boundary. `runApp` owns the terminal and the turn loop in the same function; `TurnIO` is a terminal-shaped callback interface. No UI can reliably observe that.
3. **Build the runtime before the UI.** Event bus, permission broker, persistent child-agent sessions, single-writer session ownership. The UI is a client of that runtime, not a feature bolted onto the REPL.
4. **Subagents are the biggest architectural gap.** They are ephemeral, invisible, uncosted, unpersisted, can bypass permissions and plan mode, and a `general` subagent can recursively spawn more agents with no depth limit. This is a release blocker for real repos.
5. **The session tree is the second gap.** Fork/rewind/resume are in the data model (`parentUuid`) but not in the product: no `/fork`, no `/branches`, no resume-by-id, no session index, no attach, no file checkpoints.
6. **Active-agent UI is worth building — after agents are real.** Showing agents that are synchronous, invisible and uncosted would be theater. Persist them as child sessions, give them lifecycle events and statuses, then show them.
7. **Do not build on Claude Code or OpenCode as the foundation.** You would inherit their stack/context opinions and delete the only moat StackPilot has. Use them as reference architectures and interop targets.
8. **Pi is the only "build on" option worth a spike.** It is minimal, MIT, tree-sessioned, extensible, with RPC/SDK. But Pi owns the loop and context; building on it means becoming an extension/workflow product, not a stack-control product. Timebox it to 2 days, only if you are seriously considering that pivot.
9. **The cheapest high-value UI is a local web app over an SSE event stream.** The from-scratch TUI is already hitting readline/alt-screen tarpits; a web control plane is better for agent trees, task boards, diffs and an approval inbox. Keep the TUI for keyboard-first use.
10. **Fix integrity before adding surface.** Permission bypass, subagent cost attribution, session concurrency, and documentation drift all undermine the "evidence-driven, cost-aware" brand more than missing features do.
11. **The aap traces validate the direction — with one correction.** 96 recorded OpenCode sessions show that subagents are really child sessions with resumable ids and background execution, and that tool results (72% of spend) and context growth (1,541 messages / 720k cached tokens in the worst session) matter more than cache tuning on auto-caching providers. See [07-opencode-aap-findings.md](07-opencode-aap-findings.md).

---

## The decision

Choose one identity and commit:

| Option | Identity                                                                                    | Verdict                                             |
| ------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| A      | **Best stack-control agent core** — a library/runtime for people who want to see every byte | Strong, but incomplete without a runtime            |
| B      | **Best workflow/orchestration product** — build on Pi/OpenCode/Claude Code                  | Tempting, but you lose the moat                     |
| C      | **Local-first agent runtime with a control plane** — own core + runtime + UI                | **Recommended**                                     |
| D      | **Research harness for cache/cost economics** — narrow, no UI                               | Viable fallback, but gives up daily-driver ambition |

This plan is Option C.

> **Relationship to existing docs:** this `docs/plan/` set is the forward-looking evaluation and roadmap. `docs/PLAN.md` and the other docs under `docs/` remain the historical record of what was built. Where they disagree with the code, treat the code as truth and update the docs (see M0 in [05-roadmap.md](05-roadmap.md)).

---

## What to do in the next 30 days (bootstrap: M0 + M1, plus the first slice of M3)

> **Shortest path to a working demo:** build the read-only investigation console in [08-poc.md](08-poc.md) first (7–10 days). It proves events + child agents + UI without the permission/approval work. Then harden with M0.

1. **Safety and truth fixes**
   - Route every subagent tool call through the same permission gate and plan-mode check as the parent.
   - Add a subagent depth limit; exclude `Agent` from subagent tools unless explicitly enabled.
   - Attribute subagent token usage and cost to the parent's `TurnStats`, `/usage` and `/cost`.
2. **Runtime spine**
   - Define `EngineEvent` (typed, sequenced, persisted) and an `EventBus`.
   - Refactor the TUI/headless paths to consume events instead of `TurnIO` callbacks.
   - Add a **permission broker** keyed by request id so any client can answer.
3. **Agents become real**
   - Persist each subagent as a child session with `parentSessionId`, `parentToolUseId`, `agentType`, status, usage and cost.
4. **Sessions become usable**
   - Add `session_meta` events, a SQLite session index, `stackpilot ls`, `--resume <id>`, `/fork`, `/branches`.
5. **Prove the protocol**
   - Ship a minimal **read-only web event viewer**: session list, transcript, agent tree, live status, permission replies.
   - Acceptance: two clients see the same event stream; a subagent appears and completes in the UI; a permission can be answered from the UI; killing the viewer does not kill the run.

If this bootstrap lands, everything else in this plan is incremental. If it slips, do not start the pretty UI.

---

## Documents

| File                                                       | What it answers                                                                                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [00-evaluation.md](00-evaluation.md)                       | What is good, what is weak, what is actually broken, with code references                                                          |
| [01-architecture.md](01-architecture.md)                   | Loop vs workflow vs runtime; target architecture; event protocol; permission broker; task graph                                    |
| [02-build-vs-buy.md](02-build-vs-buy.md)                   | OpenCode, Pi and Claude Code compared; what to borrow; what to build on; what not to                                               |
| [03-sessions.md](03-sessions.md)                           | Session model, fork, rewind, resume, attach, checkpoints, export/import, crash recovery                                            |
| [04-ui.md](04-ui.md)                                       | The active-agent/workflow UI: screens, MVP, protocol, anti-patterns                                                                |
| [05-roadmap.md](05-roadmap.md)                             | Phased milestones, acceptance criteria, metrics, risks, estimates                                                                  |
| [06-pushback.md](06-pushback.md)                           | Ideas rejected or deferred, and the criticism that is _not_ worth acting on                                                        |
| [07-opencode-aap-findings.md](07-opencode-aap-findings.md) | Evidence from 96 OpenCode sessions recorded by ai-agent-profiler: tool surface, subagents, context growth, cache/cost, timeouts    |
| [08-poc.md](08-poc.md)                                     | The first working POC: a read-only multi-agent investigation console, with scope cuts, acceptance criteria and a 7–10 day sequence |

---

## Method and confidence

- Read all source modules under `src/`, the docs under `docs/`, the git history, CI config, tests and config examples.
- Could not execute the test suite in this checkout (`node_modules` is absent); CI runs `typecheck`, `lint`, `format:check`, `test` on Node 20/22.
- Fetched current docs for OpenCode (V2 server/API/SDK), Pi (1.0) and Claude Code (subagents, sessions, workflows).
- Analyzed the local `../ai-agent-profiler` database (`~/.aap/data/aap.sqlite`): 96 OpenCode sessions, 9,089 requests, system prompts and tool schemas decoded from NDJSON traces.
- Estimates are rough, for one experienced developer working part-time. They are not commitments.

Where this plan is opinionated, it says so. Where it is uncertain, it names the spike or acceptance test that would settle it.
