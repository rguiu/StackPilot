# 03 — Sessions, forking, resuming, rewinding

## Current state

The data model is ahead of the product.

**What exists:**

- `src/session/store.ts`: append-only JSONL, one file per session, under `~/.stackpilot/projects/<cwd-slug>/<uuid>.jsonl`.
- `src/session/events.ts`: `uuid`, `parentUuid`, `message`, `isCompactSummary`, arbitrary metadata.
- `src/core/reducer.ts`: walks the newest leaf back to root, supports branches by construction, resets at compaction summaries.
- `-c` / `--continue`: newest session for the cwd, or an arrow-key picker.
- `fixtures/transcripts/rewind-session.jsonl`: a real Claude Code transcript that replays bit-exact.

**What does not exist:**

- `/fork`, `/branches`, `/switch`, `/rewind`, `/name`, `/export`, `/import`.
- `--resume <id>`, `attach`, cross-project listing.
- A session index; `summariesFor` parses every file to build previews.
- Child sessions for subagents.
- File checkpoints; rewinding messages does not restore files.
- Single-writer locking across processes.
- Live attach to a running session; no daemon.
- Subagent session ids: a parent cannot continue a previous child conversation; the child is not addressable at all.

The core insight: `parentUuid` already gives you a tree. Fork is mostly **API and UX**, not a new storage engine. That is good news.

---

## Target object model

Separate five concepts that are currently conflated:

1. **Session** — a conversation tree. Has `sessionId`, `project`, `cwd`, `model`, `provider`, `title`, `status`, `createdAt`, `updatedAt`, `leafUuid`, `parentSessionId?`, `parentToolUseId?`, `agentType?`.
2. **Branch** — a labeled pointer into the tree. A fork creates a branch from a node; switching moves the active leaf. Not every branch needs a name, but named branches are useful ("try-haiku", "alt-fix").
3. **Agent run** — a child session spawned by an `Agent` tool call. It is a session with a parent link, an agent type, a status and its own cost. External evidence: OpenCode v2's `subagent` tool returns a `sessionID` the parent can pass back to continue the child, and supports `background` execution. That is the behavior to copy; see [07-opencode-aap-findings.md](07-opencode-aap-findings.md).
4. **Checkpoint** — a workspace snapshot associated with a message/turn, used for file rewind. Separate from the conversation branch.
5. **Task / artifact** — orchestration metadata: task graph nodes, produced diffs/reports. See [01-architecture.md](01-architecture.md).

A session is not a file. A file is one representation. The runtime owns the session; the JSONL is the durable conversation log; the event log is the runtime record.

---

## Storage layout

Current flat layout:

```
~/.stackpilot/projects/<slug>/<session-uuid>.jsonl
```

Proposed (backward compatible):

```
~/.stackpilot/
  projects/<slug>/
    <session-uuid>.jsonl                 # main conversation (existing format)
    <session-uuid>/
      agents/<agent-uuid>.jsonl          # child agent conversations
      events.jsonl                        # runtime events (optional separate log)
      checkpoints/<turn-id>/...           # file snapshots (optional)
  index.db                                # sessions, agents, tasks, usage, cost
```

Why a directory per session:

- Child agents get their own writer and file; no concurrent append to one file.
- Deleting/exporting a session is a directory operation.
- The main JSONL stays where it is, so old sessions keep working.

Do not put runtime events in the conversation JSONL by default. The reducer tolerates unknown event types, but mixing UI telemetry with the model-visible log makes the file noisy. Keep a separate `events.jsonl` (or a SQLite event table) for the runtime, and keep the conversation log clean.

If you prefer a single file for portability (Pi does this), make it an export format, not the live store.

---

## Fork semantics

There are three different "forks"; do not blur them.

### 1. Message fork

Append a new event whose `parentUuid` is the fork point. The old continuation remains as an abandoned branch. This is already how the reducer works.

Rules:

- Fork at a `user` or `assistant` event boundary, not mid-tool.
- If the fork point is an assistant event with `tool_use`, the branch must include the matching `tool_result` or synthesize one; otherwise the API rejects the branch.
- A fork creates a new `sessionId`? Two options:
  - **Same file, new branch** (cheap, keeps history together).
  - **New session file, copied prefix** (cleaner for export/share, more I/O).
- Recommendation: same file for local branches; new file on "fork to new session" or export. Store a `branch` id in metadata for UI grouping.

### 2. Workspace fork

The conversation branch is independent of the working tree. Options:

- **No workspace change** (message-only fork): the user may then ask the agent to try a different approach on the current files.
- **Git worktree**: create a worktree at the current HEAD (or at the turn's checkpoint); the forked agent works there. Best for parallel writers.
- **File snapshot restore**: restore touched files to the checkpoint associated with the fork point. Best when not in git.

Always tell the user which one happened. Never silently revert files.

### 3. Agent fork

A subagent can fork the parent conversation (Claude Code has a "fork" subagent mode) to reuse context with a different prompt/model. This is useful for "try this fix in a worktree with the same context" but expensive. Defer until agents are first-class; treat it as a spawn option.

### Recommended CLI/API

```
stackpilot ls [--project] [--all]
stackpilot resume [<session-id>]           # picker if omitted
stackpilot fork <session-id> --at <event-id|turn> [--worktree|--snapshot|--message-only]
stackpilot branches <session-id>
stackpilot switch <branch>
stackpilot rewind <event-id|turn> [--files]
stackpilot name <title>
stackpilot export <session-id> [--html|--md|--jsonl]
stackpilot import <file.jsonl>
```

Server endpoints (mirroring the shape OpenCode proved):

```
GET  /sessions
POST /sessions
GET  /sessions/:id
POST /sessions/:id/prompt
POST /sessions/:id/interrupt
POST /sessions/:id/fork
POST /sessions/:id/revert      # stage / commit / clear
GET  /sessions/:id/events?after=<seq>
GET  /sessions/:id/messages
POST /sessions/:id/permission/:requestId/reply
GET  /sessions/:id/diff
```

Do not invent a protocol before M1; copy this shape and keep it small.

---

## Resume and attach

Three different needs:

1. **Resume after exit** — open the session file, replay, continue. Already works for newest; add by id.
2. **Attach to a live run** — a daemon is running the agent; a second client connects to the event stream and can send prompts/interrupts. Requires the runtime server.
3. **Recover after crash** — replay the event log; detect incomplete turns; backfill or mark interrupted; resume.

Design:

- The daemon is the single writer. It holds a lease/lock per session.
- Clients never write JSONL directly; they send commands.
- `resume` when no daemon is running starts one and attaches.
- `attach` when a daemon is running connects; if not, it starts one.
- The TUI can stay a local client; the web UI is another.

This also solves concurrent `stackpilot -c` corruption: one daemon, many clients.

If you do not want a daemon yet, at minimum add a lock file and a PID/heartbeat so a second process refuses to write.

---

## Rewind and file checkpoints

This is the part users will judge. Claude Code's rewind restores both conversation and files (checkpoints). StackPilot currently has neither product surface.

Separate the two:

- **Conversation rewind** — move the active leaf to an earlier event. Cheap, always available, no file changes.
- **File rewind** — restore files to the state at that point. Requires checkpoints.

Checkpoint strategies, in order of preference:

1. **Git ref per turn** (if the repo is clean enough): record `HEAD` + a patch of the working tree, or create a temporary commit/ref. Restoring is exact for tracked files; untracked files need a snapshot. Do not `git reset --hard` without confirmation.
2. **Content-addressed snapshots of touched files**: before a mutating tool, store the file's prior bytes keyed by hash; record `{path, hash}` in the checkpoint. Restore only touched files. Works outside git. Storage cost is proportional to changes; dedupe by hash.
3. **Hybrid**: snapshot touched files always; use git for a human-readable diff and for new/deleted files.

Rules:

- Snapshot before `Write`, `Edit`, `Patch`, and destructive Bash (hard to detect; at least snapshot before file-mutating tools).
- A checkpoint is associated with the turn/tool call, not the message only.
- `rewind` defaults to conversation + touched files? No: default to **conversation only**, with `--files` explicit. Destructive operations should be explicit.
- Show a diff preview before restoring files.
- Never restore files from another branch without telling the user.

Acceptance test: edit a file, rewind to before the edit, confirm the file and conversation both match the checkpoint; branch from there; the old branch is intact.

---

## Session index

Add a SQLite index (the repo already uses `better-sqlite3` for memory):

```sql
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  project TEXT,
  cwd TEXT,
  title TEXT,
  model TEXT,
  provider TEXT,
  status TEXT,            -- idle | running | waiting | failed | interrupted
  created_at TEXT,
  updated_at TEXT,
  leaf_uuid TEXT,
  cost_usd REAL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER
);
CREATE TABLE agents (...);   -- child sessions
CREATE TABLE tasks (...);    -- task graph
CREATE TABLE events (...);   -- optional: runtime events for query/replay
```

Why: a UI needs a fast list, filtering, parent/child trees, cost rollups and search. Parsing every JSONL on every open does not scale.

Do not make SQLite the source of truth for the conversation; it is an index. The JSONL remains portable and replayable. Rebuild the index from files if lost.

---

## Export, import, share

- **Export HTML** — self-contained transcript with markdown, tool cards, diffs, cost. Pi does this well; users expect it.
- **Export Markdown** — for docs/handoff.
- **Export JSONL** — exact format; import back.
- **Import Claude Code JSONL** — the reducer already replays it; add a command and a validation report (event counts, active path, abandoned branches).
- **Share** — local-first default. A `stackpilot share` that uploads to a gist/service must redact secrets and require explicit opt-in. Do not build a hosted service now.
- **Session diff** — compare two branches: file diff, cost, turns, tools. Useful for A/B and for "what did the fork change?"

---

## Crash recovery

The current loop already backfills missing `tool_result` blocks on interrupt. Extend to process death:

1. On startup, load the session; find the last `assistant` event with `tool_use` blocks that have no matching `tool_result`.
2. Mark the turn interrupted; either backfill synthetic results or resume the tool phase if it is safe (read-only tools only).
3. For child agents, mark `interrupted`; do not leave a parent waiting forever.
4. Reconcile the session index with the file.
5. If a tool was mutating and its result is unknown, do not blindly re-run it; ask the user or require a checkpoint.

Fault-injection tests: `SIGKILL` during streaming, during a tool batch, during compaction, during a subagent, during a file write. Every case must leave a resumable session.

---

## What not to build

- **Conversation merge.** Merging two conversation branches is not meaningful; merge code with git. Do not build a three-way chat merge.
- **Fork on every message in the UI by default.** It clutters the tree and encourages branches nobody inspects. Offer fork on demand, with a reason/label.
- **A custom VCS.** Use git worktrees and file snapshots. Do not build a content-addressed filesystem.
- **Cloud sync.** Local-first is the brand.
- **Session garbage collection UI before an index.** First make listing fast; then add archive/delete.

---

## Acceptance criteria for M3

- `stackpilot resume <id>` works across projects, from the index.
- `stackpilot fork <id> --at <event>` creates a replayable branch; both branches replay deterministically.
- `/branches` lists branch points and leaves; `/switch` moves the active leaf.
- Rewind conversation works for every event type; file rewind restores only touched files with a diff preview.
- `attach` from a second terminal sees the live stream and can answer a permission.
- Kill -9 in each phase leaves a resumable session with no dangling `tool_use`.
- Importing the Claude Code fixture produces the same counts as the reducer test.
- Export HTML/MD/JSONL round-trips a session.

If these pass, sessions are a product, not a data model.
