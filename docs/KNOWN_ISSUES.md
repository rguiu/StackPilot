# Known Issues

Current, verified against the tree. This file is the single status source for
"known problems" — if something here is fixed, delete the entry in the same
commit that fixes it. Last audited: 2026-12-07 (442 tests, 42 files green,
`lint`/`typecheck`/`format:check` clean).

See [SESSION_REVIEW_2026-12-07.md](SESSION_REVIEW_2026-12-07.md) for how a real
session's telemetry was read, and [OPTIMIZATION_IDEAS.md](OPTIMIZATION_IDEAS.md)
for cost work that is not a defect.

---

## Resolved (kept for one release as a record)

These were listed here previously and are no longer true. Do not re-report them.

| Was reported                                    | Status    | Evidence                                                                                                                                                               |
| ----------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Subagents bypass the permission gate            | **Fixed** | `src/core/subagent.ts:241-255` blocks non-permitless tools unless `SubagentPolicy.allowedTools` names them; `policy.allowNestedAgents` is the depth guard (`:110-111`) |
| Subagent doesn't apply context policies         | **Fixed** | `src/core/subagent.ts:181-187` runs `pageToolResults` + `evictOldResults`; `:259-264` applies read dedup                                                               |
| Subagent cost not counted                       | **Fixed** | Child usage/cost is folded into `TurnStats` in `src/core/loop.ts` (see the `runTurn delegated usage/cost` test)                                                        |
| Content blocks typed `unknown` with casts       | **Fixed** | `src/types.ts:42` is a discriminated `ContentBlock` union                                                                                                              |
| TodoWrite's `readOnly` flag is misleading       | **Fixed** | Renamed to `runPermitless` (`src/tools/todo.ts:24`)                                                                                                                    |
| `process.cwd()` read inside loop and subagent   | **Fixed** | Both take `cwd` from deps                                                                                                                                              |
| `AgentState` lazy circular `registry` reference | **Fixed** | `src/tools/agent.ts:27` now takes `getRegistry: () => Registry`                                                                                                        |
| No TUI restore on SIGINT during a turn          | **Fixed** | `restoreTerminal()` in `src/cli/main.ts:265-281` unsets raw mode and restores the cursor on both SIGINT and SIGTERM                                                    |
| No `ls` / `--resume <id>`                       | **Fixed** | `stackpilot ls`, `--resume`, `stackpilot -c`                                                                                                                           |
| No single-writer session lock                   | **Fixed** | `src/session/lock.ts`                                                                                                                                                  |
| Progressive tool activation paid mid-session    | **Fixed** | `warmStartTools` (default `"auto"`) derives the warm set from recent sessions — `src/core/warmstart.ts`, 10 tests                                                      |
| No dollar cap on a session                      | **Fixed** | `maxCostUsd` / `--max-cost`, enforced by `runTurn` at a clean boundary (`src/core/loop.ts`), 5 tests                                                                   |
| TUI could not compose multi-line input          | **Fixed** | Trailing `\` continues the line: `src/tui/continuation.ts`, 16 tests; also fixes pasted blocks                                                                         |
| No model fallback on exhausted retries          | **Fixed** | `fallbackModels` walks a chain in `src/transport/stream.ts`, 7 tests                                                                                                   |
| No committed benchmark or baseline              | **Fixed** | `npm run bench` / `bench:smoke` — `scripts/bench.ts`, `src/bench/report.ts`, `benchmarks/`                                                                             |
| No MCP client                                   | **Fixed** | stdio tools-only client — `src/mcp/client.ts`, `src/mcp/connect.ts`, [MCP.md](MCP.md), 19 tests                                                                        |

## Open

### No end-to-end test across the CLI boundary

`src/core/loop.test.ts` drives `runTurn` with a fake transport, so the loop is
well covered. Nothing exercises `main.ts` → store → JSONL → events → stdout.
Every wiring bug so far has lived exactly there (flag ordering, session
ordering, snapshot status). See `src/cli/e2e.test.ts` for the harness that now
covers the headless path; the TUI and `serve` paths are still manual.

### Modules with no direct test

| Module                     | Why it matters                                 |
| -------------------------- | ---------------------------------------------- |
| `src/tools/readmore.ts`    | paging is a cost lever; regressions are silent |
| `src/tools/memory.ts`      | session metadata extraction                    |
| `src/tools/search.ts`      | Glob/Grep input validation                     |
| `src/tools/todo.ts`        | in-place state mutation                        |
| `src/tools/registry.ts`    | active/allowed sets drive the cache prefix     |
| `src/tui/app.ts`           | prompt loop, now also multi-line input         |
| `src/tui/commands.ts`      | slash-command dispatch                         |
| `src/session/events.ts`    | `assertWritable` is the persistence invariant  |
| `src/runtime/serve.ts`     | process wiring for `serve`                     |
| `src/transport/bedrock.ts` | SigV4 helper is tested; the transport is not   |

`src/mcp/*` is no longer on this list (see [MCP.md](MCP.md) and
`src/mcp/client.test.ts`, which drives a real child process).

### Code duplication

- `absPath` in `src/tools/fs.ts` and `src/tools/patch.ts`
- `toolUses` / `accumulateUsage` now live in `src/util/message.ts` (shared), but
  `loop.ts` and `subagent.ts` still each carry their own tool-dispatch loop —
  see "Subagent dispatch diverges from the loop" below.
- `!` shell passthrough is implemented twice: `src/tui/app.ts` and `src/cli/io.ts`

### Subagent dispatch diverges from the loop

`subagent.ts` re-implements dispatch (its own policy check, its own read dedup)
instead of calling `dispatchTool` from `src/core/tool-exec.ts`. It is correct
today, but every future policy — compaction contract, tool contraction, hooks —
has to be added in two places.

### `AppConfig` is mutated after load

`src/cli/main.ts:171` overrides `appConfig.maxCostUsd` from the CLI flag. The
config object is shared by reference with every consumer, so a flag becomes
indistinguishable from a file setting. A `resolveConfig(fileConfig, args)` step
would keep the "one source per value" property.

### No budget enforcement when pricing is unknown

`runTurn` cannot enforce `maxCostUsd` while `costUsd` is `null` (unknown model,
no pricing table). The turn runs unbounded and the user is told nothing. A note
on the first request would make that visible. Covered by a test that asserts the
current behaviour so a change is deliberate.
