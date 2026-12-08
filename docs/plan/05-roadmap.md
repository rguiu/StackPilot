# 05 — Roadmap

## North star

> **The local-first agent runtime for people who want to see what the model sees, what it costs, and which agents are doing what — without giving up control of the stack.**

Non-goals: cloud SaaS, team collaboration, IDE plugin, model training, a general workflow engine.

---

## Success metrics

Set these before the work and measure through `aap` and the runtime's own events.

| Metric                            | Baseline                               | Target                                           |
| --------------------------------- | -------------------------------------- | ------------------------------------------------ |
| Cache hit rate, 10+ turn sessions | ~99% on the verification session       | ≥ 90% median, no unexplained regens              |
| Subagent cost attribution         | 0% (not counted)                       | 100% of usage/cost rolled up                     |
| Unapproved mutating tool calls    | possible via subagents                 | 0 (test-enforced)                                |
| Crash recovery                    | partial (backfill only)                | 100% of fault-injection cases resumable          |
| Fork/replay determinism           | reducer only                           | every branch replays identically                 |
| Time to first token, same task    | baseline                               | no regression; parallel agents reduce wall clock |
| Cost per task, 20-task suite      | baseline                               | −15% via fewer steps + routing, not just cache   |
| Tool-result share of spend        | ~72% on OpenCode (aap)                 | lower; measured per session                      |
| Context pressure                  | OpenCode peak 1,541 msgs / 720k cached | compact before latency/quality degrade           |
| UI reconnect                      | n/a                                    | no lost events after kill/restart                |
| Permission latency                | terminal only                          | answerable from any client; timeout denies       |

Do not claim "cheaper than Claude Code" without a recorded, reproducible comparison. The thesis is control; cost is a consequence.

---

## Milestones

Estimates are rough, for one experienced developer part-time. Each milestone ships something usable and keeps the TUI working.

### M0 — Integrity and truth (1–2 weeks)

**Goal:** make the current agent safe and honestly measured before adding surface.

Tasks:

- [ ] Route subagent tool calls through the same permission broker/policy and plan-mode check as the parent.
- [ ] Add a subagent depth limit; exclude `Agent` from child tools unless explicitly enabled.
- [ ] Attribute subagent usage and cost to `TurnStats`, `/usage` and the cost meter.
- [ ] Add a single-writer lock (or daemon ownership) for a session file.
- [ ] Add an e2e test harness with a fake transport: one full turn with tool calls, assert tree, usage, cost, events.
- [ ] Fix doc drift: one status source, update README/PLAN/OPTIMIZATION/KNOWN_ISSUES counts and claims.
- [ ] Add `--resume <id>` and `stackpilot ls` backed by a minimal index.
- [ ] Audit per-session system/tool token sizes against the OpenCode v2 baseline (system ~3.8k, tools ~3.3k tokens); trim low-value prose, keep the debugging/safety rules.
- [ ] Add two prompt rules borrowed from OpenCode v2 (no chained shell separators; `<system-reminder>` is harness, not user input) and cover them with prompt tests.
- [ ] Bound Read defaults (bytes/lines/directories) and return clean timeout/paging errors; add a test for large files.
- [ ] Add a 10-task internal benchmark script (recorded via aap) and commit the baseline numbers.

**Acceptance:** no unapproved subagent mutation in tests; cost totals include children; a killed process leaves a resumable session; docs match code.

**Why first:** every later claim depends on trust. Do not build a dashboard on numbers that omit subagents.

---

### M1 — Runtime spine (2–3 weeks)

**Goal:** separate the loop from the terminal; make the run observable.

Tasks:

- [ ] Define `EngineEvent` and an `EventBus`; persist runtime events per session.
- [ ] Wrap `runTurn` with an `AgentRuntime` that owns store, config, registry, policy, event sink.
- [ ] Replace `TurnIO` with an event adapter; refactor the TUI and headless paths to consume events.
- [ ] Implement a permission broker (`ask`, `reply`, `pending`, timeout → deny).
- [ ] Add `stackpilot serve` (in-process HTTP + SSE) with: list sessions, prompt, interrupt, events, permission reply.
- [ ] Ship a read-only web viewer: session list, transcript, live events, permission reply.
- [ ] Emit stable `sessionId`/`agentId` in events and trace headers so external profilers (aap) can attribute child agents.
- [ ] Add model-aware auto-compaction thresholds and expose context pressure/projected compaction cost.
- [ ] Add a stable JSON event output for `-p --json` (ids, usage, tool lifecycle).

**Acceptance:** TUI and browser see the same stream; killing the browser does not kill the run; reconnect resumes from `seq`; a permission can be answered from either; `-p --json` exposes tool/usage events with ids.

**Why:** this unlocks everything. No UI features before this.

---

### M2 — Agents first-class (2–3 weeks)

**Goal:** subagents become persisted, visible, safe, costed child sessions.

Tasks:

- [ ] Spawn each subagent as a child runtime with its own JSONL and event stream.
- [ ] Persist `parentSessionId`, `parentToolUseId`, `agentType`, status, usage, cost, worktree.
- [ ] Agent tree in the runtime state; `Agent` tool becomes spawn/wait/send/cancel/list.
- [ ] Per-type tool allowlists, models, turn limits and cost budgets.
- [ ] Background agents (spawn without blocking the parent; parent can wait later).
- [ ] Subagent returns a resumable child `sessionID`; support `sessionID` to continue that child conversation.
- [ ] Background completion notifications (no polling/sleeping in the parent).
- [ ] Cap/summarize subagent results (default token budget; parent can pull details from the child session).
- [ ] Per-agent/per-tool result budgets and telemetry; compare against the aap baseline.
- [ ] Explore agents read-only and promptless; general agents inherit an explicit policy.
- [ ] UI agents panel with live status, current tool, tokens, cost, abort, send message.
- [ ] Worktree isolation option for write agents (basic: create/remove worktree, report path).

**Acceptance:** 4 concurrent agents appear in the UI with accurate status/cost; aborting one leaves the others intact; a general agent cannot exceed its policy; total session cost equals the sum of parent + children within rounding.

**Why:** this is the "active agents" feature. Everything before it is plumbing; everything after it is product.

---

### M3 — Sessions as a product (2 weeks)

**Goal:** fork, branch, resume, rewind, attach — with correct file semantics.

Tasks:

- [ ] Session index (SQLite) rebuilt from files; fast `ls`, cross-project, parent/child.
- [ ] Session metadata event (`title`, `model`, `provider`, `parent`, `branch`).
- [ ] `/fork`, `/branches`, `/switch`, `/name`, `--resume <id>`, `attach`.
- [ ] Message fork at user/assistant/tool-result boundaries; validate tool pairing.
- [ ] File checkpoints: snapshot touched files before mutating tools; `rewind --files` with diff preview.
- [ ] Crash recovery: detect incomplete turns and dangling tool calls; mark interrupted; resume.
- [ ] Export HTML/Markdown/JSONL; import Claude Code JSONL with a validation report.
- [ ] Branch tree in the UI; fork/switch/compare.

**Acceptance:** the M3 acceptance list in [03-sessions.md](03-sessions.md) passes; importing the Claude fixture reproduces the reducer counts; a second terminal can attach and answer a permission.

**Why:** sessions are the product surface users touch every day, and the foundation for A/B experiments.

---

### M4 — Control plane UI (3–4 weeks)

**Goal:** the UI is a real control plane, not a viewer.

Tasks:

- [ ] Composer with steer/queue, interrupt, slash commands.
- [ ] Agents panel controls: abort, send, focus, open transcript/worktree/diff.
- [ ] Approval inbox: permissions, plan approval, diff review, budget gates.
- [ ] Cost/cache dashboard with per-turn and per-agent drill-down.
- [ ] Context pressure panel: message count, cached tokens, tool-result share, projected compaction, model window.
- [ ] Branch tree with fork/switch/compare.
- [ ] Diff/files view with per-file revert through checkpoints.
- [ ] Playwright tests for the critical flows; reconnect tests.

**Acceptance:** a user can run, steer, approve, abort, fork, rewind and export entirely from the UI, with the TUI as an equal client.

**Why:** this is the requested UI. It is only worth building on M1–M3.

---

### M5 — Workflow / task graph (2–3 weeks)

**Goal:** orchestration above the loop, not a replacement.

Tasks:

- [ ] `Task` tool + persisted task graph (id, status, owner, deps, files, acceptance, artifacts).
- [ ] Task board/DAG in the UI; human edit/reassign/pause.
- [ ] Approval gates: plan approve → execute; diff approve; budget.
- [ ] Scheduler: dependency order, concurrency limit, worktree allocation, verification tasks.
- [ ] Workflow templates that seed a graph (PR review, release notes, dependency audit).
- [ ] Verification tasks (tests/lint/typecheck) as first-class nodes with pass/fail artifacts.

**Acceptance:** a 5-task workflow with two explorers, one writer, one verifier and a human approval gate survives a restart and completes; the graph reflects reality (no fake progress).

**Why:** this is the useful meaning of "workflow." A DSL/editor is not included; templates seed the graph later.

---

### M6 — Interop and daily-driver polish (ongoing)

Tasks:

- [ ] MCP client with lazy tool-schema activation (avoid prefix bloat).
- [ ] LSP diagnostics (type errors, references) as a tool or post-edit check.
- [ ] `@` file/directory references in the composer.
- [ ] Image/screenshot input.
- [ ] `Question` tool + UI form (structured clarification, not permissions).
- [ ] Extend Read to images, PDFs and directory listings with bounded output.
- [ ] Shell: background commands, output spill to a file, explicit timeout and process-group kill.
- [ ] WebSearch with the same SSRF-safe fetch path.
- [ ] Evaluate a Code Mode `execute`-style tool sandbox for batched tool calls.
- [ ] Skill size/time budgets and cached summaries (aap shows skill loads can time out at ~12.7KB).
- [ ] Claude Code interop: read `.claude/agents/*.md`, skills, hooks; import/export transcripts.
- [ ] Headless protocol parity: stable JSON events, permission rules, session ids.
- [ ] Publish to npm with a proper install story; remove the `npm link` requirement.
- [ ] Benchmark suite (20 tasks + a Terminal-Bench/SWE-bench-lite subset), recorded through aap against an OpenCode baseline on the same model; publish the comparison.
- [ ] Record a StackPilot vs OpenCode comparison by `kind` (tool_result, search/agents, main) and by harness, not just total cost.
- [ ] Optional OpenCode/Pi adapters for interop/benchmarking, not core.

**Acceptance:** a new user can install, run, approve, fork, resume and export without reading the repo; the benchmark is reproducible.

---

## Sequencing rationale

```
M0 safety/truth
  └── M1 runtime/events
        ├── M2 agents
        │     └── M5 workflow
        └── M3 sessions
              └── M4 UI
                    └── M6 interop/polish
```

- M0 before M1: do not build observability on unsafe/incorrect numbers.
- M1 before everything: events are the API.
- M2 before M5: a task graph without real agents is a checklist.
- M3 before M4: the UI needs fork/resume to be useful.
- M6 last: ecosystem integration multiplies a working product; it does not create one.

If you must cut, cut M5 and M6. Do not cut M0–M3.

---

## Risks and mitigations

| Risk                                          | Likelihood | Impact    | Mitigation                                                                                                 |
| --------------------------------------------- | ---------- | --------- | ---------------------------------------------------------------------------------------------------------- |
| Runtime refactor destabilizes the working TUI | Medium     | High      | Additive adapter; keep `runTurn` and old path; ship behind `--experimental`; e2e first.                    |
| Scope creep into a full product               | High       | High      | Enforce milestones; "stop doing" list below; no UI before M1.                                              |
| UI becomes a tarpit                           | Medium     | High      | Web, not TUI; MVP-0 read-only; no design system; Playwright only on critical flows.                        |
| Subagent cost/status still wrong              | Medium     | High      | Acceptance tests compare against aap; parent+children reconciliation.                                      |
| Provider/API changes                          | Low        | Medium    | Adapter seam; recorded fixtures; fake transport.                                                           |
| Security incident (unapproved mutation)       | Medium     | Very high | M0 permission policy; deny-by-default in headless; worktrees; checkpoints; audit log.                      |
| Bus factor of one                             | High       | High      | Docs, tests, small PRs; this plan; no hidden magic.                                                        |
| Users don't want another agent                | High       | High      | Local-first + stack/cost control is a niche; benchmark and publish evidence; interop so users can migrate. |

---

## Stop doing (until the milestones land)

- No new built-in tools (except the `Task` tool in M5).
- No new TUI features beyond bug fixes (steer/inbox goes through the runtime).
- No new providers beyond Anthropic/Bedrock.
- No Claude Code feature-parity work.
- No workflow DSL/editor.
- No swarm/multi-agent marketing.
- No cloud/team features.
- No rewrite in Rust/Go.
- No RAG/vector database.

This list is as important as the roadmap. Every item is a way to avoid the hard part.

---

## Definition of done for the pivot

The project has successfully become "Option C" when:

1. A user can run several agents, see them live, approve/deny, abort and steer from one UI.
2. Every token and dollar is attributed to an agent and a turn, and matches an independent proxy.
3. A session can be forked, resumed, attached, rewound (conversation and files) and exported.
4. A crash at any point leaves a resumable session.
5. A task graph reflects the work and survives restarts.
6. The cache/stack dashboard shows why a turn cost what it cost.
7. The TUI still works for keyboard-first users.
8. A benchmark shows where StackPilot wins and where it does not.

Until 1–4 are true, do not call it a workflow product. It is a REPL with a good cache ledger.
