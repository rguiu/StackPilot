# Tool overlap audit

The `/audit` command lists seven "potentially overlapping" tool pairs. This is
the review of those pairs and the decision for each.

**Decision:** no tool is removed. Each pair has a distinct affordance, and
there is no behavior baseline yet to justify removing a capability. Instead,
the tool descriptions now state the boundary and when to use which tool — the
same place the article recommends putting usage guidance.

| Pair                             | Decision                    | Why                                                                                                                                               |
| -------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Edit` + `Patch`                 | Keep both; cross-referenced | `Edit` is a single exact-string replacement. `Patch` applies a unified diff, including multi-hunk changes.                                        |
| `Grep` + `Bash`                  | Keep both                   | `Grep` is permitless and parallel-safe. `Bash` is a general, permission-gated escape hatch. The routing hint now lives in the `Grep` description. |
| `Glob` + `Bash`                  | Keep both                   | Same rationale: dedicated, permitless file discovery vs a general shell. The `Glob` description already says it replaces `find`/`ls`.             |
| `Read` + `ReadMore`              | Keep both                   | `Read` loads a file from disk. `ReadMore` expands a previously truncated tool result from session state.                                          |
| `SearchMemory` + `SearchFiles`   | Keep both; cross-referenced | Same local metadata index, different query shape: keyword vs file path.                                                                           |
| `SearchMemory` + `SearchHistory` | Keep both; cross-referenced | `SearchMemory` queries the local metadata index; `SearchHistory` queries raw recorded sessions through the aap proxy.                             |
| `SearchFiles` + `SearchHistory`  | Keep both; cross-referenced | Path lookup in the metadata index vs raw transcript search.                                                                                       |

## What changed

- `Edit` and `Patch` descriptions now point at each other.
- `Grep` and `Glob` descriptions say to prefer them over shell equivalents.
- `SearchMemory`, `SearchFiles`, and `SearchHistory` descriptions now state
  their data source and when to use a different one.

## Why not remove a tool

The article's rule is to keep narrow tools that enforce a boundary or that
testing shows are useful, and to remove overlapping single-purpose tools. The
overlap here is mostly adjacency, not duplication. Removing a tool without an
eval baseline would trade a small schema saving for an unmeasured capability
loss.

## Follow-up

Add eval tasks that require the right tool — for example, "find a session that
touched `src/core/cache.ts`" (should use `SearchFiles`) and "find a session
about cache regressions" (should use `SearchMemory`). If the model picks the
wrong tool repeatedly, consolidate or remove then.

The audit's `overlapping-tools` finding will remain: it is a name-based
heuristic, not a defect. This document is the disposition of that finding.
