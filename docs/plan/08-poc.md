# 08 — First chunk: a working POC

## POC in one line

A **read-only multi-agent investigation console**: start it read-only, ask a question in the browser, watch three explore agents run in parallel with live status/cost, click into their persisted child sessions, and reload the UI without losing events.

That is enough to prove the three riskiest assumptions in this plan — the evented runtime, agents-as-child-sessions, and a UI over an event stream — without first solving the full permission model.

---

## Why this POC

- It demonstrates the actual request: **active agents in a UI**, not another chat window.
- It is **read-only** (plan mode + explore agents), so it avoids the current subagent permission bypass and the approval-inbox work. That is a deliberate scope cut, not a replacement for M0.
- It reuses the existing loop, tools, session tree and cache logic. No rewrite.
- It produces the M1/M2 spine as a side effect: events, child sessions, cost attribution.
- It is small enough to finish in roughly **7–10 working days**.

---

## Demo script

```bash
stackpilot serve
# → local URL + one-time token
# no API key? `stackpilot serve --demo` uses a scripted model
```

In the browser:

1. Enter: “Map how auth, billing and background jobs work. Use parallel explorers.”
2. The main agent (plan mode) spawns three `explore` subagents.
3. The UI shows:

```
main (running, plan, $0.04)
├── explore:auth (running, tool: Grep, 12s, $0.01)
├── explore:billing (done, 8 tools, 22s, $0.02)
└── explore:jobs (queued)
```

4. Click an agent → its transcript and tool calls; the parent transcript shows the returned summary.
5. The main agent produces the final answer.
6. Reload the page / restart the UI process → it reconnects from the last event and shows the same state.
7. The session and all child sessions are on disk under `~/.stackpilot/projects/...`.

No writes, no permission prompts, no workflow editor.

---

## Build list

### 1. Event spine (2 days)

- Define `EngineEvent` (typed union, `seq`, `ts`, `sessionId`, `agentId`, `turnId`, `toolUseId`).
- Append events to a per-session `events.jsonl`; expose an in-process `EventBus`.
- Wrap `runTurn`’s `TurnIO` with an adapter that emits events; keep the TUI working by rendering those events.
- Emit: `session.created/status`, `turn.started`, `text.delta/completed`, `tool.started/finished`, `usage`, `agent.spawned/status/finished`, `error`.

### 2. Agent runtime (2 days)

- `AgentRuntime` owns a `SessionStore`, config, registry view, system prompt, policy and event sink.
- `prompt(text)` runs `runTurn` and emits events; `interrupt()` aborts.
- `usage`/`cost` events include the parent and children.
- Refactor `runApp`/headless to call the runtime, not `runTurn` directly.

### 3. Child agents (2 days)

- Spawn an `explore` child as a **separate session file** with `parentSessionId`, `parentToolUseId`, `agentType`, status.
- Run children concurrently when the model emits multiple `Agent` calls; preserve tool_result order.
- Return a summary to the parent; cap the result (e.g. 4–6k tokens) and keep the full child transcript addressable.
- Roll child usage/cost into the parent’s stats and events.
- For the POC, only `explore` is allowed; `general` is disabled. This keeps it read-only.

### 4. Server + UI (2 days)

- `stackpilot serve` starts an HTTP server on `127.0.0.1` with a one-time token.
- `POST /prompt`, `POST /interrupt`, `GET /events?after=<seq>`, `GET /sessions/:id`, `GET /agents`.
- One page, no framework build step: plain HTML/JS or a tiny Svelte/Vite app.
- Views for the POC:
  - prompt box + mode indicator;
  - streaming transcript with tool cards;
  - agent tree/table: type, status, current tool, elapsed, tokens, cost;
  - click an agent → its transcript;
  - reconnect indicator; `usage`/cost line.
- SSE is enough; no WebSocket, no auth beyond the localhost token.

### 5. Tests (1 day)

- Fake transport e2e: one turn with two parallel `Agent` calls; assert child sessions, events, cost rollup.
- Reconnect test: kill the UI, replay from `seq`, same state.
- Guard test: `general`/write tools cannot run in the POC.
- `npm test`, `typecheck`, `lint`, `prettier` green.

---

## Explicit non-goals

Do **not** build these in the POC:

- general/write subagents, per-agent permission rules, approval inbox;
- fork/rewind/checkpoints;
- task graph, workflow templates, DAG editor;
- MCP, LSP, images/PDF, WebSearch;
- multi-provider routing;
- polished design system, Electron, mobile;
- session picker, sharing, cloud.

If the POC works, these become the M0–M4 sequence in [05-roadmap.md](05-roadmap.md).

---

## Acceptance criteria

1. Three explore agents run concurrently and are visible with accurate status, current tool, tokens and cost.
2. Each child has a persisted session file; it can be opened after the run and after a process restart.
3. Parent cost/usage equals parent + children within rounding.
4. Reloading the UI reconnects from `seq` with no lost events.
5. The TUI still works unchanged.
6. No mutating tool can run in the POC (plan mode + explore-only).
7. The final answer is correct for a read-only investigation task on a real repo.

---

## Rough sequence

| Day | Work                                                                |
| --: | ------------------------------------------------------------------- |
| 1–2 | `EngineEvent`, event log, bus, `TurnIO` adapter; TUI renders events |
| 3–4 | `AgentRuntime`; prompt/interrupt; usage/cost events                 |
| 5–6 | Explore child sessions; parallel spawn; result cap; cost rollup     |
| 7–8 | Local server + one-page UI: transcript, agent tree, reconnect       |
|   9 | Tests, fake transport, guardrails                                   |
|  10 | Buffer, docs, demo on a real repo                                   |

---

## Files likely touched

```
src/runtime/events.ts          NEW  EngineEvent, event log, bus
src/runtime/agent-runtime.ts   NEW  AgentRuntime wrapper
src/runtime/subagent-runtime.ts NEW child explore sessions
src/runtime/server.ts          NEW  HTTP + SSE
src/web/poc/                   NEW  one-page UI
src/core/loop.ts               small event adapter, no behavior change
src/tui/app.ts                 render events instead of TurnIO callbacks
src/cli/main.ts                `serve --plan` wiring
docs/plan/08-poc.md            this file
```

---

## Risks and cut lines

- **Event refactor destabilizes the TUI.** Keep it additive; the TUI still runs `runTurn` behind the adapter. Ship behind `--experimental` until the POC passes.
- **Parallel Agent calls.** `Agent` is currently not parallel-safe. For the POC, spawn children directly from a dedicated runtime path and let them run concurrently; do not generalize the loop until the event model is proven.
- **UI scope creep.** One page, one view. No design system, no task board, no fork tree yet.
- **Cost correctness.** The aap/OpenCode evidence shows subagent cost is easy to lose. Make the e2e test assert parent + child totals before touching the UI.
- **Security.** The POC is read-only by construction. Do not enable `general` or write tools just to make the demo richer.

---

## What comes after the POC

1. **M0** — full subagent permission gating, depth limit, cost attribution, session lock.
2. **M1** — general runtime, permission broker, stable JSON events, model-aware compaction.
3. **M2** — general/background agents, resumable `sessionID`, result caps, worktrees.
4. **M3** — fork/branch/resume/rewind/checkpoints.
5. **M4** — the full control-plane UI (composer, approval inbox, cost dashboards, branch tree).

The POC is the smallest thing that makes the rest worth building. If it fails, it fails cheaply and tells you which assumption is wrong.

---

## Implementation notes (branch `feat/poc-agent-runtime-ui`)

Shipped:

- `src/runtime/events.ts` — typed `EngineEvent`, sequenced append-only log, subscribe/replay.
- `src/runtime/poc.ts` — `PocRuntime`, `runTurn` event adapter, child explore sessions, cost rollup, snapshot/interrupt.
- `src/runtime/poc-server.ts` — local HTTP + SSE server, one-page UI, one-time token, reconnect via SSE ids.
- `src/runtime/serve.ts` — `stackpilot serve [--port N] [--demo]` wiring: read-only registry (`Read`, `Grep`, `Glob`, `Agent`), explore-only, Agent promptless/parallel.
- `src/core/subagent.ts` — optional `SubagentHooks` (child store + events) without changing the default ephemeral behavior.
- `src/core/loop.ts` — `onUsage` + `toolUseId` in `TurnIO`, additive.
- `src/tools/agent.ts` — pluggable `runAgent`, allowed subagent types, result cap, cost in the summary.

Current limits:

- one main session per `serve` process; no session picker/attach;
- child sessions are persisted JSONL but the POC does not resume them after a process restart (the event log does replay);
- localhost token only, no TLS; one page, no fork/rewind/task graph;
- `costUsd` is `null` when no pricing matches the model.

Tests: 356 at the POC commit; 369 after M0 hardening (event-log, runtime, parallel-spawn, server, policy, lock, resume/list and CLI parsing tests).

---

## M0 hardening landed in this branch

- **Subagent permission gate:** non-permitless child tools are blocked by default (`SubagentPolicy.allowedTools`). General subagents are read-only unless a caller explicitly allowlists a tool.
- **No recursive agents:** the `Agent` tool is not advertised to children and is blocked at dispatch unless `allowNestedAgents` is explicitly enabled.
- **Plan mode:** `Agent(explore)` is plan-safe; general Agent is refused. The mode reminder now says so.
- **Delegated cost/usage:** `ToolResult` can carry usage/cost; the loop folds child usage and cost into `TurnStats`, `/usage` and the dollar meter.
- **Single-writer sessions:** a PID/host lock (`.jsonl.lock`) rejects a second writer and reclaims stale locks from dead processes.
- **Prompt rules:** no chained shell separators; `<system-reminder>` semantics.
- **Sessions:** `stackpilot ls`, `ls --all`, and `--resume <id>` (current project), backed by the existing summary scan; runtime sidecars are excluded from the list.
- **Docs drift:** README tool/test/cache-breakpoint claims corrected; `docs/OPTIMIZATION_IDEAS.md` updated.
- **Tests:** 369 passing, including child-write denial, no-Agent-to-children, cost rollup, plan-safe Agent, session-lock, resume/list, and sidecar-filtering tests.

Still open in M0: the 10-task benchmark script and a focused large-Read bounds test.
