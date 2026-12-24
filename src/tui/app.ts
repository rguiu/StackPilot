// Full-screen TUI: a scrolling transcript pane, a live session/sidebar pane,
// a growing input box and a status footer — the layout Claude Code and
// opencode users expect, without a TUI framework dependency.
//
// The app owns the terminal (alternate screen, raw mode, bracketed paste) and
// drives a single redraw loop. Everything that used to print inline (streaming
// text, tool results, slash-command output) now appends to a TranscriptBuffer
// that the painter windows into the frame.
//
// Non-TTY runs never reach this module: main.ts routes them to the headless /
// plain REPL path.

import process from "node:process";
import { emitKeypressEvents } from "node:readline";
import { execShellPassthrough } from "../util/shell-exec.js";
import { bold, cyan, dim, yellow, SPINNER_FRAMES } from "./ansi.js";
import { Screen } from "./frame.js";
import { TranscriptBuffer } from "./transcript.js";
import { MarkdownRenderer } from "./markdown.js";
import {
  composeFrame,
  computeLayout,
  layoutInput,
  MAX_INPUT_ROWS,
  sidebarContentWidth,
  type Layout,
} from "./layout.js";
import {
  formatElapsed,
  renderSidebar,
  type McpServerInfo,
  type SidebarModel,
} from "./sidebar.js";
import {
  applyKey,
  createEditor,
  displayText,
  type EditorState,
  type KeyPress,
} from "./input.js";
import {
  handleSlashCommand,
  type CommandContext,
  type CommandUi,
} from "./commands.js";
import { createModeState, nextMode, type ModeState } from "../core/mode.js";
import {
  interrupted,
  permissionLabel,
  richToolOutput,
  statsLine,
  toolStartLine,
} from "./render.js";
import {
  runTurn,
  prewarmCache,
  type TurnIO,
  type TurnStats,
} from "../core/loop.js";
import { CacheLedger } from "../core/cache.js";
import { formatUsd } from "../core/cost.js";
import { InterruptController, isAbort } from "./interrupt.js";
import type { SessionStore } from "../session/store.js";
import type { Registry } from "../tools/index.js";
import type { TransportConfig } from "../transport/anthropic.js";
import { streamWithRetry } from "../transport/anthropic.js";
import type { HookConfig } from "../core/hooks.js";
import type { SessionState } from "../core/policies.js";
import type { ModelPricing } from "../config.js";

export interface AppDeps {
  cwd: string;
  store: SessionStore;
  registry: Registry;
  config: TransportConfig;
  system: string;
  pricing?: Record<string, ModelPricing>;
  autoCompactAtTokens?: number;
  hooks?: {
    preTool?: HookConfig;
    postTool?: HookConfig;
    sessionStart?: HookConfig;
    sessionEnd?: HookConfig;
    preCompact?: HookConfig;
    postCompact?: HookConfig;
  };
  sessionState?: SessionState;
  maxToolResultChars?: number;
  // Idle gap (ms) before a turn that triggers a cache keep-alive. 0 disables.
  cachePrewarmIdleMs?: number;
  maxIterations?: number;
  toolContractionRounds?: number;
  compactSummaryMaxChars?: number;
  mode?: ModeState;
  // Header/sidebar identity.
  version?: string;
  home?: string;
  // Skill names available to the Skill tool, for the sidebar.
  skills?: readonly string[];
  // MCP servers, once a client exists. Rendered as "none configured" when
  // empty so the section is never a lie and never missing.
  mcpServers?: readonly McpServerInfo[];
}

interface PermitPrompt {
  name: string;
  input: Record<string, unknown>;
  resolve(choice: { allowed: boolean; reason?: string }): void;
}

export async function runApp(deps: AppDeps): Promise<void> {
  const { store, registry, config, system } = deps;
  const stream = streamWithRetry(config);
  const screen = new Screen(process.stdout);
  const transcript = new TranscriptBuffer();
  const md = new MarkdownRenderer();
  const interrupt = new InterruptController();
  const ledger = new CacheLedger();
  const mode: ModeState = deps.mode ?? createModeState();
  const autoCompactState = { value: deps.autoCompactAtTokens ?? 0 };
  const turns: TurnStats[] = [];
  const sessionAllow = new Set<string>();
  const startedAt = Date.now();
  const prewarmIdleMs = deps.cachePrewarmIdleMs ?? 0;
  const version = deps.version ?? "";
  const home = deps.home ?? process.env.HOME ?? "";

  // --- UI state -----------------------------------------------------------
  let editor: EditorState = createEditor();
  // Deny-with-feedback input, when active.
  let feedback: EditorState | null = null;
  let permit: PermitPrompt | null = null;
  let busy = false;
  let activity = "";
  let spinnerFrame = 0;
  let scroll = 0;
  let activeSkill: string | null = null;
  let lastMainRows = 1;
  let lastElapsedSec = -1;
  let dirty = true;
  let suspended = false;
  let resolveLine: ((line: string | null) => void) | null = null;
  let lastTurnEndedAt = Date.now();

  // --- Sidebar model ------------------------------------------------------
  function sidebarModel(): SidebarModel {
    const total = turns.reduce(
      (acc, t) => ({
        requests: acc.requests + t.requests,
        tools: acc.tools + t.toolCalls,
        input: acc.input + t.usage.input_tokens,
        output: acc.output + t.usage.output_tokens,
        cacheR: acc.cacheR + t.usage.cache_read_input_tokens,
        cacheW: acc.cacheW + t.usage.cache_creation_input_tokens,
        cost: acc.cost + (t.costUsd ?? 0),
      }),
      {
        requests: 0,
        tools: 0,
        input: 0,
        output: 0,
        cacheR: 0,
        cacheW: 0,
        cost: 0,
      },
    );
    return {
      model: config.model,
      mode: mode.current,
      cwd: deps.cwd,
      home,
      sessionId: store.sessionId,
      startedAt,
      now: Date.now(),
      turns: turns.length,
      requests: total.requests,
      toolCalls: total.tools,
      inputTokens: total.input,
      outputTokens: total.output,
      cacheReadTokens: total.cacheR,
      cacheWriteTokens: total.cacheW,
      contextTokens: turns[turns.length - 1]?.lastRequestInputTokens ?? 0,
      contextLimit: autoCompactState.value,
      costUsd: total.cost,
      unpriced: turns.some((t) => t.costUsd === null && t.requests > 0),
      toolsEnabled: registry.enabledNames().length,
      toolsTotal: registry.defs.length,
      skills: deps.skills ?? [],
      activeSkill,
      mcpServers: deps.mcpServers ?? [],
      todos: registry.todoState.todos,
    };
  }

  // --- Rendering ----------------------------------------------------------
  const promptStr = `${cyan("\u203a")} `;
  const busyPrompt = `${dim("\u203a")} `;

  function currentEditor(): EditorState {
    return feedback ?? editor;
  }

  function render(): void {
    if (!screen.isActive) return;
    const cols = screen.cols;
    const rows = screen.rows;
    const layout = computeLayout(cols, rows);
    transcript.setWidth(layout.mainWidth);

    const st = currentEditor();
    const shown = displayText(st.buffer, st.pastes);
    const cursorOffset = displayText(
      st.buffer.slice(0, st.cursor),
      st.pastes,
    ).length;
    const input = layoutInput(
      shown,
      cursorOffset,
      layout.inputWidth,
      permit ? busyPrompt : promptStr,
      MAX_INPUT_ROWS,
    );

    const extras = permit ? permitLines(layout) : [];
    const mainRows = Math.max(
      1,
      layout.mainRows - (input.height - 1) - extras.length,
    );
    lastMainRows = mainRows;
    const main = transcript.visible(mainRows, scroll).concat(extras);

    const model = sidebarModel();
    const sidebar = layout.showSidebar
      ? renderSidebar(model, sidebarContentWidth(layout), mainRows)
      : [];

    const elapsed = formatElapsed(Date.now() - startedAt);
    const cost = model.requests === 0 ? "" : ` · ${formatUsd(model.costUsd)}`;
    const footerLeft = permit
      ? `${yellow("?")} waiting for permission`
      : busy
        ? `${SPINNER_FRAMES[spinnerFrame] ?? "-"} ${activity}`
        : `${dim("/help")} · ${dim("!")} shell · ${dim("tab")} mode · ${dim("esc")} interrupt`;
    const footerRight = `${elapsed}${cost} `;

    const showCursor =
      feedback !== null || (resolveLine !== null && !busy && permit === null);

    const frame = composeFrame({
      cols,
      rows,
      layout,
      headerLeft: `${bold("stackpilot")} ${dim(version)}`,
      headerRight: `${config.model} · ${mode.current} · ${store.sessionId.slice(0, 8)} `,
      main,
      sidebar,
      input,
      footerLeft,
      footerRight,
      showCursor,
    });
    screen.draw(frame);
  }

  function renderNow(): void {
    dirty = false;
    render();
  }

  function requestRender(): void {
    dirty = true;
  }

  function permitLines(layout: Layout): string[] {
    if (!permit) return [];
    const label = permissionLabel(permit.name, permit.input);
    if (feedback) {
      return [
        "",
        `${yellow("?")} ${bold("Denied — why?")}`,
        `  ${dim("enter to send · esc to skip")}`,
      ];
    }
    const keys = `${bold("y")} allow once  ${bold("a")} always  ${bold("n")} deny  ${bold("f")} deny with feedback`;
    void layout;
    return ["", `${yellow("?")} ${bold(label)}`, `  ${keys}`];
  }

  // --- Key handling -------------------------------------------------------
  function onKey(_str: string | undefined, key: KeyPress | undefined): void {
    if (!key || suspended) return;

    if (key.name === "pageup") {
      scroll = Math.min(scroll + 5, transcript.maxScroll(lastMainRows));
      renderNow();
      return;
    }
    if (key.name === "pagedown") {
      scroll = Math.max(0, scroll - 5);
      renderNow();
      return;
    }

    if (feedback) {
      handleFeedbackKey(key);
      return;
    }
    if (permit) {
      handlePermitKey(key);
      return;
    }
    if (busy) {
      if (key.name === "escape" || (key.ctrl && key.name === "c"))
        interrupt.abort();
      return;
    }
    if (!resolveLine) return;

    const { state, action } = applyKey(editor, key);
    editor = state;
    switch (action.type) {
      case "submit": {
        const resolve = resolveLine;
        resolveLine = null;
        scroll = 0;
        resolve(action.line);
        break;
      }
      case "exit": {
        const resolve = resolveLine;
        resolveLine = null;
        resolve(null);
        break;
      }
      case "tab":
        mode.current = nextMode(mode.current);
        break;
      case "redraw":
        screen.invalidate();
        break;
      case "clear":
      case "interrupt":
        scroll = 0;
        break;
      case "none":
        break;
    }
    renderNow();
  }

  function handlePermitKey(key: KeyPress): void {
    const p = permit;
    if (!p) return;
    switch (key.name) {
      case "y":
      case "return":
        finishPermit({ allowed: true });
        break;
      case "a":
        sessionAllow.add(p.name);
        finishPermit({ allowed: true });
        break;
      case "n":
        finishPermit({ allowed: false });
        break;
      case "f":
        feedback = createEditor();
        renderNow();
        break;
      case "escape":
        finishPermit({ allowed: false, reason: "aborted by user" });
        interrupt.abort();
        break;
      default:
        break;
    }
  }

  function handleFeedbackKey(key: KeyPress): void {
    if (!feedback) return;
    const { state, action } = applyKey(feedback, key);
    feedback = state;
    if (action.type === "submit") {
      finishPermit({ allowed: false, reason: action.line.trim() || undefined });
    } else if (action.type === "interrupt" || action.type === "exit") {
      finishPermit({ allowed: false });
    } else {
      renderNow();
    }
  }

  function finishPermit(choice: { allowed: boolean; reason?: string }): void {
    const p = permit;
    permit = null;
    feedback = null;
    if (p) p.resolve(choice);
    renderNow();
  }

  // --- Turn I/O -----------------------------------------------------------
  const io: TurnIO = {
    onText(delta) {
      const rendered = md.push(delta);
      if (rendered.length > 0) transcript.push(rendered);
      if (activity !== "responding…") {
        activity = "responding…";
        requestRender();
      }
      requestRender();
    },
    onToolStart(name, input) {
      const flushed = md.flush();
      md.reset();
      if (flushed.length > 0) transcript.push(flushed);
      transcript.blank();
      transcript.write(toolStartLine(name, input));
      if (name === "Skill" && typeof input.name === "string") {
        activeSkill = input.name;
      }
      activity = `running ${name}…`;
      scroll = 0;
      requestRender();
    },
    onToolEnd(name, output, isError) {
      transcript.write(richToolOutput(name, output, isError));
      activity = "thinking…";
      requestRender();
    },
    permit(name, input) {
      if (sessionAllow.has(name)) return Promise.resolve({ allowed: true });
      return new Promise((resolve) => {
        permit = { name, input, resolve };
        scroll = 0;
        renderNow();
      });
    },
  };

  // --- Slash commands -----------------------------------------------------
  const ui: CommandUi = {
    write(text) {
      transcript.write(text);
      transcript.blank();
      renderNow();
    },
    suspend() {
      suspended = true;
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      screen.suspend();
    },
    resume() {
      screen.resume();
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      suspended = false;
      renderNow();
    },
    setActivity(next) {
      busy = next !== null;
      activity = next ?? "";
      renderNow();
    },
    refresh() {
      renderNow();
    },
  };

  const cmdCtx: CommandContext = {
    store,
    registry,
    config,
    system,
    pricing: deps.pricing,
    interrupt,
    stream,
    hooks: deps.hooks
      ? {
          preCompact: deps.hooks.preCompact,
          postCompact: deps.hooks.postCompact,
        }
      : undefined,
    turns,
    autoCompactState,
    toolContractionRounds: deps.toolContractionRounds,
    compactSummaryMaxChars: deps.compactSummaryMaxChars,
    mode,
    ui,
  };

  // --- Turn loop ----------------------------------------------------------
  function readLine(): Promise<string | null> {
    editor = {
      ...editor,
      buffer: "",
      cursor: 0,
      historyIndex: -1,
      pastes: [],
      pasting: null,
    };
    return new Promise((resolve) => {
      resolveLine = resolve;
      renderNow();
    });
  }

  async function runOneTurn(line: string): Promise<void> {
    interrupt.reset();
    busy = true;
    activity = "thinking…";
    md.reset();
    scroll = 0;
    renderNow();

    const turnDeps = {
      cwd: deps.cwd,
      store,
      registry,
      config,
      system,
      io,
      ledger,
      pricing: deps.pricing,
      signal: interrupt.signal,
      stream,
      hooks: deps.hooks,
      sessionState: deps.sessionState,
      maxToolResultChars: deps.maxToolResultChars,
      autoCompactAtTokens: autoCompactState.value,
      maxIterations: deps.maxIterations,
      toolContractionRounds: deps.toolContractionRounds,
      compactSummaryMaxChars: deps.compactSummaryMaxChars,
      mode,
    };
    // The user was idle long enough that the cached prefix may have expired;
    // refresh it before the real request re-writes the whole prefix.
    if (prewarmIdleMs > 0 && Date.now() - lastTurnEndedAt >= prewarmIdleMs) {
      activity = "warming cache…";
      renderNow();
      await prewarmCache(turnDeps);
    }

    try {
      const stats = await runTurn(turnDeps, line);
      turns.push(stats);
      const flushed = md.flush();
      if (flushed.length > 0) transcript.push(flushed);
      transcript.blank();
      transcript.write(statsLine(stats));
      for (const note of stats.notes) transcript.write(dim(`\u26a0 ${note}`));
    } catch (err) {
      md.reset();
      if (isAbort(err)) {
        transcript.blank();
        transcript.write(interrupted());
      } else {
        throw err;
      }
    } finally {
      busy = false;
      activity = "";
      scroll = 0;
      lastTurnEndedAt = Date.now();
    }
  }

  function banner(): string {
    return [
      `${cyan("stackpilot")} ${dim("·")} ${config.model} ${dim("·")} session ${store.sessionId.slice(0, 8)}`,
      dim(`cwd ${deps.cwd}`),
      dim(
        "esc interrupts · tab switches mode · ! for shell · /help for commands",
      ),
    ].join("\n");
  }

  // --- Lifecycle ----------------------------------------------------------
  screen.enter();
  emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("keypress", onKey);

  const onResize = (): void => {
    screen.invalidate();
    renderNow();
  };
  process.stdout.on("resize", onResize);
  const onExit = (): void => {
    screen.exit();
  };
  process.once("exit", onExit);

  const timer = setInterval(() => {
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    const animating = busy && permit === null;
    if (animating) spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
    if (animating || sec !== lastElapsedSec) {
      lastElapsedSec = sec;
      dirty = true;
    }
    if (dirty) {
      dirty = false;
      render();
    }
  }, 80);

  transcript.write(banner());
  renderNow();

  try {
    for (;;) {
      const line = await readLine();
      if (line === null) break;
      const trimmed = line.trim();
      if (trimmed === "") continue;

      if (trimmed.startsWith("!")) {
        const cmd = trimmed.slice(1).trim();
        if (cmd) {
          screen.suspend();
          if (process.stdin.isTTY) process.stdin.setRawMode(false);
          try {
            execShellPassthrough(cmd, deps.cwd);
          } finally {
            if (process.stdin.isTTY) process.stdin.setRawMode(true);
            screen.resume();
            screen.invalidate();
            renderNow();
          }
        }
        continue;
      }

      if (trimmed.startsWith("/")) {
        const result = await handleSlashCommand(trimmed, cmdCtx);
        if (result === "break") break;
        renderNow();
        continue;
      }

      await runOneTurn(line);
    }
  } finally {
    clearInterval(timer);
    process.stdin.off("keypress", onKey);
    process.stdout.off("resize", onResize);
    process.off("exit", onExit);
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // stdin may already be closed
      }
    }
    process.stdin.pause();
    screen.exit();
  }

  process.stdout.write(
    dim(`session ${store.sessionId} saved · resume with -c`) + "\n",
  );
}
