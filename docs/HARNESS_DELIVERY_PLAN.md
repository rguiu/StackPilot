# Harness work delivery plan

Status: delivery plan for the audit, eval, and report work.
Base: `main` at `df7c1a2`.

## PR 1 — docs: article catalog + delivery plan

**Files**

- `docs/HARNESS_IDEAS.md`
- `docs/HARNESS_DELIVERY_PLAN.md`

Docs-only. No code. Merge first.

## PR 2 — refactor(tui): transcript buffer + compact tool output

**Files**

- `src/tui/screen.ts` (new)
- `src/tui/screen.test.ts` (new)
- `src/tui/app.ts`
- `src/tui/markdown.ts`
- `src/tui/markdown.test.ts`
- `src/tui/render.ts`
- `src/tui/render.test.ts`

Base: `main`. Merge before PR 3.

This PR contains the `richToolOutput` rewrite and the `screen.js` import.
The `/audit` help line is intentionally left for PR 3.

## PR 3 — feat(audit): static harness audit CLI + /audit

**Files**

- `src/core/audit.ts` (new)
- `src/core/audit.test.ts` (new)
- `src/cli/audit.ts` (new)
- `src/cli/args.ts`
- `src/cli/main.ts`
- `src/cli/main.test.ts`
- `src/config/env.ts`
- `src/config/toml.ts`
- `src/tui/commands.ts`
- `src/tui/render.ts` (only the `/audit` help line)
- `package.json` (`audit`, `audit:strict`)
- `README.md` (audit section, slash row, architecture, dev line)
- `evals/baselines/harness-2026-12-13.json` (optional baseline)

Stacked on PR 2 for the `render.ts` help line; the rest is independent.

## PR 4 — test(evals): smoke suite + runner

**Files**

- `scripts/eval.mjs` (new)
- `evals/smoke.json` (new)
- `evals/README.md` (new)
- `package.json` (`eval`)
- `.gitignore` (`evals/results/`)
- `README.md` (eval paragraph, dev line, docs link)

Stacked on PR 3 because both touch `package.json` and `README.md`.

## Merge order

```
PR 1 (docs)   independent
PR 2 (TUI) ──► PR 3 (audit) ──► PR 4 (evals)
```

## Shared files

- `src/tui/render.ts`: PR 2 owns the rich-output rewrite; PR 3 owns the
  `/audit` help line. Merge PR 2 first so PR 3's change is a clean one-line
  diff.
- `package.json` and `README.md`: PR 3 then PR 4.
- `src/tui/commands.ts`: PR 3 only.

## Not in git

- HTML report: `~/.stackpilot/reports/harness-report.html`
- cAItalog entry: `http://127.0.0.1:8788/d/stackpilot-harness-report/`
- `evals/results/` is ignored.

## Verification per PR

- **PR 1:** `npx prettier --check docs/HARNESS_IDEAS.md docs/HARNESS_DELIVERY_PLAN.md`
- **PR 2:** `npm run typecheck && npm run test && npm run lint && npm run format:check`
- **PR 3:** same, plus `npm run audit` and `npm run audit:strict`
- **PR 4:** `node --check scripts/eval.mjs`, then `npm run eval` with an API key
