# stackpilot

A lean coding agent with full control of the message stack. An independent
client that matches Claude Code's behavioral core, rebuilt smaller — not by
guessing, but by studying my own sessions recorded through the
[ai-agent-profiler](https://github.com/rguiu/ai-agent-profiler) proxy.

**Why?** Claude Code is the best coding agent, but it's a black box — you can't
see what's in the message stack, can't tune caching, can't experiment with
context policies. StackPilot gives you the same behavioral core with every layer
exposed and controllable. Same loop, matching tool schemas where they overlap,
and client-side cache awareness that Claude Code lacks (fingerprint diffing
predicts and verifies cache behavior before the server reports it).

**Built from traces, not docs.** Every feature was verified against my own
recorded Claude Code sessions: system prompt structure, tool schemas, cache
breakpoint placement, compaction protocol, transcript tree structure. All
traces were captured locally, from my own sessions, with my own API key — no
Claude Code source was used. StackPilot is an independent client for the
public Messages API. See [docs/protocol/](docs/protocol/) for the findings
and [fixtures/traces/](fixtures/traces/) for the golden traces.

**Early but functional.** Phases P0 through P5 are complete — streaming loop,
14 tools (including subagents and skills), prompt caching with client fingerprint
ledger, auto-compaction, dollar cost meter, hooks, session memory, and a TUI
with markdown rendering. P3b context policies (tool-result paging, read
deduplication, stack eviction) give stack control that Claude Code doesn't
expose. See [docs/PLAN.md](docs/PLAN.md) for the roadmap and
[OPTIMIZATION_IDEAS.md](docs/OPTIMIZATION_IDEAS.md) for what's next.

```bash
# Install globally from local checkout
npm install -g .

# Or link for development (symlinks to working copy)
npm link
```

## Quick start

```bash
# Set your API key (same as Claude Code uses)
export ANTHROPIC_API_KEY=sk-ant-...

# Interactive REPL
stackpilot

# One-shot (headless)
stackpilot -p "What does src/core/loop.ts do?"

# Resume last session
stackpilot -c

# Skip permission prompts
stackpilot --yolo

# JSON output (for scripting)
stackpilot -p "explain cache.ts" --json

# Static harness audit: prompt, tools, budgets (no API call)
stackpilot audit

# Print version + build commit (handy for spotting a stale global link)
stackpilot --version
```

> The `stackpilot` bin runs the compiled `dist/`, so `npm link` rebuilds
> automatically (via the `prepare` script). For fast iteration without a
> rebuild, run `npm run dev -- -p "…"` (executes `src/` through tsx).
> `stackpilot --version` prints the git commit the running binary was built
> from — if it doesn't match your checkout's HEAD, re-run `npm run build`.

### Choosing a backend

`~/.stackpilot/config.toml` can name the backend, so a bare `stackpilot` runs
without any exports:

```toml
[provider]
name = "ollama"                        # anthropic | bedrock | ollama
model = "deepseek-v4.1-flash:cloud"
```

Precedence, lowest first: the `env` block of `~/.claude/settings.json`, then the
`[provider]` table, then your shell environment. An explicit
`ANTHROPIC_BASE_URL=... stackpilot` or `--model` still wins for a one-off.

`name = "ollama"` needs no credential — Ollama ignores auth, but the transport
has to send one to start, so a placeholder is used. Ollama 0.40+ serves the
Anthropic Messages API directly, so there is no translation layer in between.

Two things worth setting for a local proxy:

```toml
maxTokens = 32000                        # thinking models need room
[provider]
baseUrl = "http://127.0.0.1:8080/ollama" # written by `aap route --write stackpilot`
```

`maxTokens` is the per-response output budget. A verbose reasoning model can
spend the whole 8192 default on thinking and get cut off before it emits a tool
call; the truncated turn is now noted in the session line instead of ending
silently.

Every request carries `x-stackpilot-session` with the conversation id, so a
profiling proxy such as aap attributes a run — and its subagents — to one trace
without a session id in the URL. `aap route --write stackpilot` writes the
`[provider]` block above for you.

#### OpenAI-compatible backends

The `[provider]` table above drives the Messages API. For a server that speaks
only OpenAI's `/chat/completions` — OpenAI, DeepSeek, Groq, LM Studio, vLLM,
OpenRouter, or a proxy's `/openai` and `/deepseek` routes — select the OpenAI
transport instead:

```bash
export STACKPILOT_PROVIDER=openai          # or "ollama" to read OLLAMA_BASE_URL
export OPENAI_BASE_URL=http://127.0.0.1:11434/v1
export STACKPILOT_MODEL=deepseek-v4.1-flash:cloud
stackpilot
```

With no credential at all and an `OLLAMA_BASE_URL` in the environment, this
transport is selected automatically, so a machine without an Anthropic key still
starts. `OPENAI_BASE_URL` alone does not select it — tooling sets that variable
for unrelated reasons — so a gateway is always explicit. `OLLAMA_API_KEY` /
`OPENAI_API_KEY` are optional and are sent as `Authorization: Bearer …` when
set. Tool calls, streaming, reasoning blocks and provider-reported cached tokens
are supported.

The local Ollama daemon (0.40+) accepts both shapes. Prefer the `[provider]`
route above for it: the Messages API path keeps `cache_control` markers intact,
which the OpenAI mapping cannot express.

### Amazon Bedrock

StackPilot speaks the Bedrock wire protocol (AWS binary event-stream) in
addition to the Anthropic Messages API. Enable it with the same switch Claude
Code uses:

```bash
export CLAUDE_CODE_USE_BEDROCK=1
export AWS_REGION=eu-west-1
# Model aliases resolve to Bedrock inference-profile ids:
export ANTHROPIC_MODEL=opus            # or sonnet / haiku
export ANTHROPIC_DEFAULT_OPUS_MODEL=eu.anthropic.claude-opus-4-8

stackpilot -p "hi"
```

**Config discovery.** StackPilot reads the `env` block of
`~/.claude/settings.json` (where Claude Code stores `CLAUDE_CODE_USE_BEDROCK`,
`AWS_REGION`, and the `ANTHROPIC_DEFAULT_*_MODEL` ids) and merges it under your
real shell env. So if Claude Code already works on Bedrock, StackPilot does too
with no extra exports — even from a plain shell that never sourced those vars.
Any variable you export explicitly overrides the stored value.

Auth resolves in this order:

- **Signing proxy / gateway** — set `ANTHROPIC_BEDROCK_BASE_URL` to a local
  proxy that performs SigV4; no AWS credentials needed in the client. (This is
  what `aap run` provides.)
- **Direct to AWS** — leave the base URL unset (defaults to
  `bedrock-runtime.<region>.amazonaws.com`) and provide static credentials
  (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / optional
  `AWS_SESSION_TOKEN`). Signing is done in-process (no `@aws-sdk` dependency).
  **Using an SSO profile** (`AWS_PROFILE`)? Export session credentials into the
  shell first — the in-process signer reads env vars, not the profile:

  ```bash
  eval "$(aws configure export-credentials --profile "$AWS_PROFILE" --format env)"
  stackpilot -p "hi"
  ```

## Features

### Core loop

Streaming REPL with the Anthropic Messages API. Tools execute in the current
working directory. Append-only JSONL session tree — sessions survive crashes,
support rewind/resume, and replay deterministically.

### TUI

Full-screen terminal UI: a header bar, a scrolling transcript pane, a live
session sidebar (model, context pressure, usage, cost, tasks, skills), a
growing input box and a status footer. Everything that used to print inline —
streaming markdown (headings, bold/italic, lists, fenced code blocks), tool
output, slash-command results — appends to a transcript buffer that the painter
windows into the frame.

- Redraws on a per-row diff inside a synchronized-output block, so an idle frame
  costs no writes.
- The sidebar drops whole sections (with a `…` marker) when the terminal is too
  short, and disappears entirely below 76 columns.
- Esc interrupts, Tab switches Build/Plan, `!` runs a shell command, bracketed
  paste keeps pasted newlines out of the prompt.
- Permission prompts keep session allowlists and deny-with-feedback.
- Text is measured in visible columns — ANSI sequences, CJK glyphs and emoji are
  handled — so the sidebar column never drifts.

Non-TTY runs (pipes, `-p`) never enter the full-screen path.

### Tools (14)

| Tool          | Description                                                              |
| ------------- | ------------------------------------------------------------------------ |
| Read          | Line-numbered file reading with offset/limit                             |
| Write         | File creation with auto mkdir                                            |
| Edit          | Exact-string replacement with `replace_all` support                      |
| Patch         | Unified diff application (multi-hunk, context-verified)                  |
| Bash          | Shell command execution (120s default timeout)                           |
| Grep          | ripgrep-backed search: `-i`, `-A`/`-B`/`-C`, `head_limit`, `output_mode` |
| Glob          | File discovery by pattern (own walk, no deps)                            |
| TodoWrite     | Session-scoped task list                                                 |
| Agent         | Subagent spawning with isolated context (explore/general types)          |
| Skill         | Project/user skill loading from `.stackpilot/skills/<name>/SKILL.md`     |
| SearchHistory | FTS over recorded sessions via the aap proxy                             |
| SearchMemory  | SQLite FTS over session metadata (`~/.stackpilot/memory/index.db`)       |
| SearchFiles   | File-touch search across past sessions                                   |
| ReadMore      | Expand truncated tool results (offset/limit paging)                      |

### Caching & cost

Client-side cache fingerprint ledger predicts hits before API calls and
verifies them after. Dollar cost meter with configurable pricing tables
(cross-validated against the aap proxy). 3 of 4 Anthropic cache breakpoints
used — static rules, dynamic instructions, moving messages.

### Harness audit

`stackpilot audit` assembles the same prompt, tool metadata, instructions, and
config a real session uses, then reports static findings: effort boosters,
verification rituals, prescribed delegation, duplicated tool guidance, prompt
and schema size, hidden budgets, overlapping tools, and missing resource
signals. `--json` emits the metrics + findings for a baseline diff;
`--strict` exits non-zero on high-severity findings. `/audit` runs the same
checks against the live session.

The companion smoke suite (`npm run eval`) runs real tasks through the CLI and
records pass/fail, cost, and tokens. See [evals/README.md](evals/README.md) for
the baseline workflow.

### Context policies

- **Tool-result paging:** truncates long outputs in the stack, stores full
  content in memory, expandable via ReadMore
- **Read deduplication:** hash-based detection of unchanged file reads
- **Stack eviction:** drops old tool_results from the message stack

### Instructions & skills

- **CLAUDE.md loading:** walks from `cwd` up to git root, loads
  `.stackpilot/CLAUDE.md` (preferred) or `CLAUDE.md` at each level, plus
  `~/.stackpilot/CLAUDE.md`
- **Skills:** project + user skill directories, YAML frontmatter SKILL.md
  files, listed in the system prompt
- **Git context:** branch, status, and recent commits injected into the
  system prompt at session start

### Hooks

Shell commands at lifecycle points (pre_tool, post_tool, session_start,
session_end). JSON context on stdin, env vars, 5s timeout, fail-open.
stdout fed back to the model as a system-reminder.

### Session memory

SQLite index at `~/.stackpilot/memory/index.db`. Extracts session metadata
on close: files touched, errors, commands, first prompt. Searchable across
sessions via SearchMemory and SearchFiles tools.

### Config

TOML config at `~/.stackpilot/config.toml` (or `$STACKPILOT_CONFIG`):
model, pricing, tools, auto-compact threshold, retries, hooks, thinking budget,
cheap model for compaction, max tool result chars.

### Cost routing

Optional cheap model for compaction/summarization (`cheapModel` in config).
Thinking budget pass-through for Sonnet/Opus.

## Slash commands

| Command          | Action                                        |
| ---------------- | --------------------------------------------- |
| `/help`          | Show help                                     |
| `/todos`         | Show task list                                |
| `/usage`         | Show turn stats                               |
| `/audit`         | Static harness check (prompt, tools, budgets) |
| `/compact`       | Manual compaction                             |
| `/config`        | Configure tools, auto-compact threshold       |
| `/exit`, `/quit` | Exit                                          |

## Architecture

```
src/
├── cli/main.ts          Entry point (REPL, -p, -c, --yolo, --json, audit)
├── config.ts            Env + TOML config resolution
├── core/
│   ├── loop.ts          Turn orchestration (request→tool→request)
│   ├── prompt.ts        System prompt builder + git context
│   ├── instructions.ts  CLAUDE.md hierarchical loader
│   ├── reducer.ts       Pure event-tree → API messages
│   ├── cache.ts         Cache_control + client fingerprint ledger
│   ├── compact.ts       Auto/manual compaction
│   ├── cost.ts          Dollar cost computation
│   ├── hooks.ts         Hook runner (pre/post tool, session)
│   ├── policies.ts      Context policies (paging, dedup, eviction)
│   ├── audit.ts         Static harness audit rules
│   └── subagent.ts      Isolated subagent turn loop
├── session/
│   ├── events.ts        SessionEvent types + validation
│   └── store.ts         JSONL append-only SessionStore
├── tools/
│   ├── fs.ts            Read, Write, Edit
│   ├── patch.ts         Patch (unified diff)
│   ├── shell.ts         Bash
│   ├── search.ts        Grep, Glob
│   ├── todo.ts          TodoWrite
│   ├── history.ts       SearchHistory
│   ├── memory.ts        SearchMemory, SearchFiles
│   ├── skill.ts         Skill
│   ├── agent.ts         Agent (subagent)
│   ├── readmore.ts      ReadMore
│   ├── index.ts         Registry + dispatch
│   └── types.ts         ToolDef contract
├── transport/
│   └── anthropic.ts     Streaming Messages API client
└── tui/
    ├── app.ts           TUI shell
    ├── screen.ts        Screen layout
    ├── markdown.ts      Markdown stream renderer
    ├── render.ts        Pure formatters (stats, diffs, prompts)
    └── ansi.ts          Zero-dep ANSI styling
```

## Development

```bash
npm install
npm run typecheck       # tsc --noEmit
npm run test            # vitest run
npm run lint            # eslint
npm run format:check    # prettier --check
npm run audit           # static harness audit
npm run eval            # smoke eval suite (real API calls)
```

Requires Node >= 20. ESM, strict mode. Runtime deps: `@clack/prompts`, `smol-toml`, `better-sqlite3`.

## Docs

- [PLAN.md](docs/PLAN.md) — roadmap, decisions, phase breakdown
- [IMPLEMENTATION.md](docs/IMPLEMENTATION.md) — architecture reference
- [CHANGELOG.md](docs/CHANGELOG.md) — chronological feature log
- [OPTIMIZATION_IDEAS.md](docs/OPTIMIZATION_IDEAS.md) — cache/tool/provider ideas
- [HARNESS_IDEAS.md](docs/HARNESS_IDEAS.md) — ideas from Anthropic's engineering writing
- [evals/README.md](evals/README.md) — smoke suite and baseline workflow
- [docs/protocol/](docs/protocol/) — Claude Code wire behavior analysis
