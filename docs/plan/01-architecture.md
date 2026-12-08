# 01 — Architecture: loop, workflow, runtime

## The question

> Should StackPilot stop being a pure loop and become a workflow with a UI that shows active agents?

Short answer: **no, not in that framing.** Keep the loop. Add a runtime and a control plane around it. "Workflow" is a coordination layer, not a replacement for the turn loop.

---

## Why "loop vs workflow" is a false choice

A coding agent's unit of work is:

```
user intent → model decides next action → tool → observation → model decides again
```

That is a loop, and it must stay a loop because coding is **search under uncertainty**. The CLT-348 evaluation is the proof: the agent needed ~30 hypothesis steps before it found the real cause (a zod enum rejecting one `superseded` item). A fixed workflow would have run the wrong steps confidently. Claude Code, OpenCode, Pi and StackPilot are all loops for the same reason.

What people usually mean by "workflow" is one of three different things:

1. **A plan/task graph** — "here are the 6 things to do, in dependency order, who owns each."
2. **A lifecycle/scheduler** — "spawn an explorer, wait, then a writer, then a reviewer; pause for approval."
3. **A fixed pipeline** — "step 1 lint, step 2 test, step 3 release notes."

Only #3 is a workflow in the workflow-engine sense, and it is the _worst_ fit for the main dev loop. #1 and #2 are valuable, and they are **orchestration above the loop**, not a different loop.

**Design rule:** the loop remains the execution primitive. The runtime schedules loops. The UI observes and controls the runtime. The task graph describes intent. None of these replaces the turn loop.

---

## What is actually missing

StackPilot's problem is not "too much loop." It is **no runtime boundary**. Today:

```
main.ts
  └── runApp()                 ← readline, spinner, permissions, markdown, slash commands
        └── runTurn()          ← loop, tool dispatch, compaction
              └── TurnIO       ← callbacks into the terminal
```

Everything above `runTurn` is terminal-shaped. `TurnIO` has no ids, no usage events, no agent lifecycle, no way to represent two agents at once. There is no object that owns "a running agent" independently of a terminal.

The fix is a third layer:

```
core/        pure: reducer, policies, cache, compact, cost, prompt
runtime/     NEW: agent lifecycle, events, sessions, permissions, scheduler, subagents
clients/     TUI, web, headless JSON, SDK
```

This is the same shape OpenCode arrived at: a server owns sessions and emits events; TUI, desktop and web are clients. It is also the shape Claude Code is converging on with background agents and an agent view. You do not need their code to adopt the shape.

---

## Target architecture

```
┌────────────────────────────── clients ──────────────────────────────┐
│  TUI (keyboard-first)      Web control plane      Headless / SDK     │
│  transcript, prompts       agents, tasks, diffs   JSON events        │
└───────────────▲─────────────────────▲───────────────────▲───────────┘
                │   commands + event stream (SSE / WS / stdio)        │
┌───────────────┴─────────────────────────────────────────────────────┐
│                         Runtime / Controller                        │
│                                                                     │
│  SessionStore (single writer)   Session index (SQLite)              │
│  Agent tree     Task graph      Permission broker     Scheduler     │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐              │
│  │ AgentRuntime │  │ AgentRuntime │  │ AgentRuntime │  (children)  │
│  │ main         │  │ explorer     │  │ worker       │              │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘              │
│         └─────────────────┴─────────────────┘                      │
│                     EngineEvent log (append-only)                   │
└───────────────┬─────────────────────────────────────────────────────┘
                │
┌───────────────┴─────────────────────────────────────────────────────┐
│ core/ (pure)        transport/ (provider adapters)     tools/        │
│ reducer, policies,  Anthropic, Bedrock, (OpenAI)       registry,     │
│ cache, compact,     cache strategy per provider         MCP bridge   │
│ cost, prompt                                                         │
└─────────────────────────────────────────────────────────────────────┘
```

Key properties:

- **One writer per session.** The runtime owns the file; clients send commands. No multi-process append races.
- **Events are the API.** Every client renders the same event stream. No terminal-specific callback interface.
- **Agents are sessions.** A subagent is a child session with its own event stream and cost, not an ephemeral function call.
- **Permissions are requests.** A tool call blocks on a broker request that any client can answer. The terminal is no longer privileged.
- **The core stays pure.** `runTurn` can remain close to what it is; the runtime wraps it.

---

## Engine event protocol

Define a typed, sequenced event union. Persist events to an append-only log per session (or per agent). Replay them for recovery, tests, and UI reconnection.

Minimum set:

```ts
type EngineEvent =
  | { type: "session.created"; sessionId; cwd; model; parentSessionId? }
  | { type: "session.status"; status: "idle" | "running" | "waiting" | "failed" | "interrupted" }
  | { type: "turn.started"; turnId; userText }
  | { type: "text.delta"; turnId; text }
  | { type: "text.completed"; turnId; text }
  | { type: "tool.started"; turnId; toolUseId; name; input }
  | { type: "tool.finished"; turnId; toolUseId; name; output; isError; durationMs }
  | { type: "permission.asked"; requestId; agentId; tool; input; risk }
  | { type: "permission.replied"; requestId; allowed; reason? }
  | { type: "agent.spawned"; agentId; parentAgentId; agentType; task; model }
  | { type: "agent.status"; agentId; status; currentTool?; turn? }
  | { type: "agent.finished"; agentId; summary; usage; costUsd }
  | { type: "usage"; turnId; usage; costUsd; cacheVerdict? }
  | { type: "compact.started" | "compact.finished"; ... }
  | { type: "task.updated"; taskId; status; owner? }
  | { type: "error"; message; recoverable }
```

Every event carries `seq` (monotonic per session), `ts`, `sessionId`, and optional `agentId` / `turnId` / `toolUseId`.

Why this specific design:

- **UI reconnect:** send events after `seq`; no lost state.
- **Cost attribution:** `usage` and `agent.finished` carry usage/cost; subagents are no longer invisible.
- **Testing:** assert event sequences, not terminal strings.
- **Crash recovery:** replay to the last event; detect dangling `tool.started` without `tool.finished`.
- **Audit:** the event log is the truth; the conversation JSONL is the model-visible subset.

Do not conflate the **conversation log** (user/assistant events the reducer uses for the API) with the **runtime event log**. They have different audiences and retention. The runtime log can include UI/telemetry events that never go to the model.

---

## Permission broker

Today `TurnIO.permit` is a terminal callback. Replace it with:

```ts
interface PermissionRequest {
  id: string;
  agentId: string;
  tool: string;
  input: Record<string, unknown>;
  risk: "read" | "write" | "exec" | "network";
  options: ("once" | "session" | "always" | "deny")[];
}

interface PermissionBroker {
  ask(
    req: PermissionRequest,
  ): Promise<{ allowed: boolean; scope?: Scope; reason?: string }>;
  reply(id: string, decision: Decision): void;
  pending(): PermissionRequest[];
}
```

Rules:

- The request is persisted as an event; the UI can answer after a reconnect.
- Any client can answer; first answer wins; timeout → deny.
- Scope is explicit: `once`, `tool-session`, `rule` (e.g. `Bash(git status*)`), `agent-session`.
- Policies are evaluated before asking: allow rules, deny rules, path confinement, plan mode.
- Subagents inherit a **policy**, not the parent's session allowlist blindly. A `general` child should have its own allowlist; an `explore` child gets read-only tools and no prompts.
- Headless mode can be configured with rules/allowlists, not just `--yolo`.

This is also the seam for a future sandbox: the broker can route a tool call to a sandboxed executor without changing the loop.

---

## Agent runtime and subagents

An agent runtime owns:

- a session id and a `SessionStore` writer;
- a model/provider config and system prompt;
- a tool registry view (allow/active sets);
- a policy (permissions, max turns, cost budget);
- a loop invocation (`runTurn` or a refactored equivalent);
- an event stream.

Subagent model:

```
parent session
  └── child session (agentId, agentType, parentToolUseId)
        ├── own JSONL / event log
        ├── own usage and cost
        └── returns a summary tool_result to the parent
```

Lifecycle: `queued → running → waiting_permission → done | failed | interrupted | cancelled`.

Agent tool semantics should become:

- `spawn(agentType, task, { background, model, isolation })`
- `wait(agentId, timeout?)`
- `send(agentId, message)` (steer or queue)
- `cancel(agentId)`
- `list()` / `status()`

Important constraints:

- **Depth limit** (default 1 or 2). Exclude `Agent` from child tools unless explicitly allowed.
- **Per-type tool allowlist** (`explore` = Read/Grep/Glob/Search; `general` = explicit list).
- **Per-type model** (cheap model for explore, parent model for general).
- **Per-agent cost budget** and max turns; abort when exceeded.
- **Worktree isolation** for write-capable agents; read-only agents share the cwd.
- **Permission policy** per type; no silent bypass.

A subagent should never be able to do something the parent could not authorize. That sounds obvious; the current code violates it.

---

## Task graph (the useful part of "workflow")

Do not build a workflow DSL first. Build a **task graph the model maintains** and the UI renders.

A task node:

```ts
interface Task {
  id: string;
  title: string;
  detail?: string;
  status: "todo" | "doing" | "blocked" | "done" | "failed";
  ownerAgentId?: string;
  dependsOn: string[];
  files?: string[];
  acceptance?: string;
  artifacts?: ArtifactRef[];
}
```

The model updates it through a `Task` tool (an evolution of `TodoWrite`, not a new concept). The runtime persists it in session metadata. The UI shows a board or DAG.

Why this is better than a DSL:

- The model is good at decomposing work; a user-authored YAML DAG is a burden and will be wrong.
- The graph can change as evidence arrives; that is the point of a coding agent.
- The UI gives humans the steering wheel: reassign, pause, approve, cancel.
- Later, a declarative workflow can _seed_ a graph (e.g. "PR review" template), but the graph is the runtime object.

What a workflow adds on top, once agents are real:

- templates for repeatable chores (PR review, release notes, dependency audit);
- approval gates (plan → approve → execute);
- verification steps (tests, lint, typecheck) as first-class tasks;
- worktree merge/cleanup.

Do not call the current `TodoWrite` a workflow. It is a checklist.

---

## Steering and inbox

A real runtime lets the user interact while the agent works. Two delivery modes (borrowed from OpenCode/Pi semantics):

- **steer** — deliver after the current tool finishes; interrupts remaining tools in the current batch; the model sees it on the next request.
- **queue** — deliver after the current turn completes.

This requires:

- non-blocking input (the TUI currently blocks on `rl.question`);
- an inbox per agent;
- runtime events for `inbox.enqueued` / `inbox.delivered`.

This is a higher-value UX feature than a prettier transcript, and it is only possible with the runtime.

---

## Provider seam

Do not build 15 providers now. Define the seam so per-agent routing and test doubles are possible:

```ts
interface ProviderAdapter {
  id: "anthropic" | "bedrock" | "openai-compatible";
  capabilities: {
    promptCache: boolean;
    cacheBreakpoints: 0 | 2 | 4;
    thinking: boolean;
    images: boolean;
    toolUse: boolean;
  };
  stream(cfg, req, onEvent, signal): Promise<StreamResult>;
  buildRequest?(...): unknown;
}
```

Move Anthropic-specific cache marker placement behind the adapter's `cacheStrategy`. Keep the pure fingerprint logic provider-agnostic (hash the request, not the provider's headers). Bedrock becomes a transport adapter, not a fork of the request builder.

This also gives you a clean test double: a fake adapter that emits scripted events.

---

## Migration from the current code

The refactor can be additive. Do not big-bang rewrite.

1. **Introduce `EngineEvent` + `EventBus`.** Wrap `runTurn`'s `TurnIO` with an adapter that emits events; keep the TUI working by rendering those events.
2. **Extract `AgentRuntime`.** It owns a store, config, registry, system prompt, policy and event sink. `runApp` becomes a client that calls `runtime.prompt(text)` and renders events.
3. **Add the broker.** Replace `io.permit` with a broker call; the TUI implements one client of the broker. Headless implements another (rules).
4. **Add the local server.** Expose `sessions`, `prompt`, `interrupt`, `events`, `permission.reply`, `fork`, `resume`. The TUI and web UI both connect.
5. **Persist subagents.** Spawn a child runtime with a child store; stream its events to the parent bus; return a summary result.
6. **Add the session index and commands.** `ls`, `resume <id>`, `fork`, `branches`, `name`.
7. **Add the task graph.** `Task` tool + persistence + UI.
8. **Add worktrees/checkpoints.** Only after the above.

Backward compatibility:

- Keep the JSONL conversation format; add event types the reducer ignores.
- Keep `-p`, `-c`, `--json`, `--yolo` working.
- Keep the TUI usable throughout; ship the new path behind `--experimental` until M2.

---

## Non-goals

Explicitly not part of this architecture:

- distributed execution or cloud workers;
- a general-purpose workflow engine (Temporal-style) as the primary runtime;
- microservices;
- event sourcing purity/CQRS abstractions beyond what recovery needs;
- multi-tenant collaboration;
- an Electron app.

Local-first, single-user, one machine is the product. That is a feature, not a limitation.

---

## The one-sentence architecture

**A pure stack-controlling core wrapped in a single-writer, evented agent runtime, with thin clients — TUI, web, headless — that all speak the same event protocol.**
