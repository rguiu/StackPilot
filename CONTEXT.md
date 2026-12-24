# CONTEXT — where this repo stands and why

> Working notes for whoever picks this up next (human or agent). Not a
> reference doc: the architecture lives in [README.md](README.md) and
> [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md); open defects live in
> [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md). This file records only the
> recent work, the decisions taken while doing it, and what is unfinished.
>
> Last updated: 2026-12-24, at `main` = `6d1fa6c`; `feat/tui-sidebar` open as
> **PR #27**.

## Where the tree is

| Ref                | Commit    | State                                    |
| ------------------ | --------- | ---------------------------------------- |
| `main`             | `6d1fa6c` | merge of PR #26, CI green                |
| `feat/tui-sidebar` | `34c4979` | ahead of `main`, pushed, **PR #27 open** |

PR #26 ("Consolidated pending work") merged the nine stacked PRs #18–#25 into
`main` in one go; #18–#25 are closed and their content is verified present
(every branch tip was an ancestor of the merge). Two PRs are now open:
**#27 `feat/tui-sidebar`** (the full-screen TUI described below) and
**#17 `feat/codemode` (draft)**, deliberately excluded: it is a separate POC
lineage whose tree already carries its own copy of `src/transport/openai.ts`
(from `d16f130`), so it needs a rebase/dedup against `main`, not a merge.

## What this session did

Replaced the inline readline TUI with a single full-screen frame:
header bar · transcript pane (left) · sidebar pane (right) · growing input box
· footer. Committed as `5adbf97` on `feat/tui-sidebar`.

| Module                  | Role                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/tui/app.ts`        | App state, key handling, permission prompts, 80 ms render loop, turn I/O                                        |
| `src/tui/layout.ts`     | Pure geometry: `computeLayout`, `layoutInput`, `composeFrame`, `splitBar`                                       |
| `src/tui/sidebar.ts`    | Pure sidebar model → styled lines (session, context, usage, tasks, skills, MCP)                                 |
| `src/tui/transcript.ts` | Scrollback as data; wraps lazily, only the open (streaming) line is re-wrapped                                  |
| `src/tui/width.ts`      | ANSI-aware measurement: `visibleWidth`, `truncateVisible`, `ellipsizeMiddle`, `wrapVisible`, `wrapVisibleWords` |
| `src/tui/input.ts`      | Editor state, key bindings, bracketed-paste handling                                                            |
| `src/tui/frame.ts`      | The `Screen` painter: alt screen, raw mode, per-row diff, DECSET 2026 sync blocks                               |

The old inline path (`src/tui/screen.ts` `Transcript`) still exists because
`render.ts` uses `compactLines`/`sanitizeToolOutput` from it. Non-TTY runs never
reach `app.ts`; `src/cli/main.ts` routes them to the headless/plain REPL path.

### Layout invariants (load-bearing)

Every row returned by `composeFrame` is exactly `cols` **visible** columns —
ANSI stripped, wide glyphs counted as two. If that ever breaks, the terminal
wraps one row and the whole frame shifts down; everything else is cosmetic.

- `mainWidth + 1 + sidebarWidth === cols` when the sidebar shows.
- Sidebar appears only at `cols >= 76 && rows >= 16`; its width is
  `clamp(22, round(cols * 0.26), 38)`, content is `sidebarWidth - 2`.
- The input box uses `inputWidth`, which equals `mainWidth` — never the full
  terminal width, or a long prompt runs under the sidebar.
- Input box grows to `MAX_INPUT_ROWS = 6`; the transcript and sidebar both give
  up rows for it (`mainRows` is computed before the sidebar is rendered).
- The footer is the only row allowed to span the full width.

### Three defects found by driving the real TUI, and their fixes

Found by running the built binary in a pty and parsing the screen, not by
reading code. Worth re-checking this way after touching layout.

1. **Input box crossed the sidebar.** `layoutInput` was given `cols`, so a long
   prompt wiped out the rule. Fixed with `Layout.inputWidth` and painting the
   input rows inside the transcript column (`layout.ts`, `composeFrame`).
2. **Sidebar sliced mid-section.** It emits ~34 lines; a 24-row terminal leaves
   it 21. Sections now fit _whole_, in priority order
   (SESSION → CONTEXT → USAGE → TASKS → SKILLS → MCP), with a dim `…` when one
   was dropped; clips rather than overflows when even one section is too tall.
   The model name moved to its own line so the label column stops eliding it.
3. **Transcript hard-wrapped mid-word.** `wrapVisibleWords` breaks between
   words, keeps hanging indentation, carries SGR styling across the break, and
   still hard-splits a run longer than the width (URLs, minified lines).
   The input box deliberately keeps `wrapVisible` (hard wrap): an editor must
   not reflow typed text, and the cursor math maps offsets to rows exactly.

## Decisions worth not re-litigating

- **No TUI framework.** `frame.ts` is ~130 lines and owns the terminal. A
  dependency would have to beat that.
- **Sidebar is a fixed pane, not a scrolled one.** It cannot scroll with the
  transcript; it degrades by dropping sections instead.
- **Pure layout.** `computeLayout`/`composeFrame` do no I/O, so geometry is unit
  tested headlessly (146 tests across `src/tui/`).
- **Exact-width rows, always padded.** The painter writes only changed rows and
  does not erase first, so a short row would leave stale glyphs on screen.

## Running it locally

`stackpilot` is already `npm link`ed to this checkout, so the global bin is a
symlink into `dist/` — a rebuild _is_ the deploy:

```bash
npm run dev            # tsx src/cli/main.ts (source)
npm run build          # tsc → dist/ ; picks up changes for the global bin
npm test               # 39 files / 508 tests
npm run typecheck && npm run lint && npx prettier --check .
stackpilot --version   # prints "0.1.0 (<commit>)" — catches a stale link
```

Verified state at the last commit: `typecheck`, `lint`, `prettier`, 508 tests
clean; `dist/` rebuilt at `5adbf97` with no stale artifacts (tsc does not prune
`dist/`, so check for generated files whose source was deleted).

### How to see what it actually looks like

Unit tests prove the frame is geometrically exact but not that it _reads_ well.
Run the real binary under a pty at a fixed size and parse the ANSI into a grid
(`python3` with `pty.fork`, `TIOCSWINSZ`, then a small CUP/SGR parser). Capture
at 80x24, 100x30 and 120x40 at least: 80x24 is where the sidebar is shortest and
defects show first. A dummy `ANTHROPIC_API_KEY` is enough to reach the first
frame — no network call happens until a turn starts.

## Unfinished

- **PR #27 `feat/tui-sidebar` is open, awaiting CI/review.** `main` was a clean
  base before it; the diff is the TUI commit plus these docs (the branch used to
  be stacked on `review/all-pending`).
- **#17 needs a rebase/dedup** before it can land (see above).
- **README's `### TUI` section** describes the old inline readline UI. Updated
  to the full-screen panes in the same commit as this file — keep it in sync.
- **Sidebar MCP section** renders `none configured` whenever
  `deps.mcpServers` is empty; there is no MCP client yet, and the section is
  written to never lie about that.
- **No mouse support**, and transcript scrolling is line-based (`pgup`/`pgdn`,
  5 lines).
- The pty capture harness lives in `/tmp`, not in the repo. Check it in under
  `scripts/` if visual regressions become a recurring concern.
