import { isCancel, multiselect, select, text } from "@clack/prompts";
import { dim } from "./ansi.js";
import { isAbort } from "./interrupt.js";
import {
  interrupted,
  helpText as renderHelpText,
  todoBox,
  usageSummary,
} from "./render.js";
import { runCompact } from "../core/compact.js";
import { auditHarness, formatAuditReport } from "../core/audit.js";
import { formatUsd } from "../core/cost.js";
import { reduce } from "../core/reducer.js";
import { saveConfigPatch } from "../config.js";
import type { SessionStore } from "../session/store.js";
import type { Registry } from "../tools/index.js";
import type { TransportConfig } from "../transport/anthropic.js";
import type { ModelPricing } from "../config.js";
import type { HookConfig } from "../core/hooks.js";
import type { TurnStats } from "../core/loop.js";
import { modeLine, nextMode, parseMode, type ModeState } from "../core/mode.js";
import type { InterruptController } from "./interrupt.js";

// Terminal services the command layer needs. The app owns the full-screen
// frame, so commands never write to stdout directly: they append to the
// transcript, drive the activity indicator, and hand the terminal back to
// clack for interactive dialogs.
export interface CommandUi {
  // Append output to the transcript pane.
  write(text: string): void;
  // Leave/restore the full-screen frame around a clack prompt.
  suspend(): void;
  resume(): void;
  // Set the activity line (null clears it and marks the app idle).
  setActivity(activity: string | null): void;
  // Force a repaint (e.g. after a config change).
  refresh(): void;
}

export interface CommandContext {
  store: SessionStore;
  registry: Registry;
  config: TransportConfig;
  system: string;
  pricing?: Record<string, ModelPricing>;
  interrupt: InterruptController;
  stream: ReturnType<
    typeof import("../transport/anthropic.js").streamWithRetry
  >;
  hooks?: {
    preCompact?: HookConfig;
    postCompact?: HookConfig;
  };
  turns: TurnStats[];
  autoCompactState: { value: number };
  toolContractionRounds?: number;
  compactSummaryMaxChars?: number;
  mode: ModeState;
  ui: CommandUi;
}

export async function doCompact(
  reason: "manual" | "auto",
  ctx: CommandContext,
): Promise<void> {
  const { interrupt, ui } = ctx;
  interrupt.reset();
  interrupt.arm();
  ui.setActivity("compacting…");
  try {
    const res = await runCompact({
      store: ctx.store,
      registry: ctx.registry,
      config: ctx.config,
      system: ctx.system,
      pricing: ctx.pricing,
      signal: interrupt.signal,
      stream: ctx.stream,
      hooks: ctx.hooks,
      toolContractionRounds: ctx.toolContractionRounds,
      compactSummaryMaxChars: ctx.compactSummaryMaxChars,
    });
    if (!res) {
      ui.write(dim("nothing to compact"));
      return;
    }
    const cost = res.costUsd !== null ? ` · ${formatUsd(res.costUsd)}` : "";
    const compressedNote = res.compressed ? " (compressed)" : "";
    ui.write(
      dim(
        `✂ compacted (${reason}): ${res.totalMessages} messages → ${res.summaryChars}-char summary${compressedNote}${cost}`,
      ),
    );
    if (res.contractedTools.length > 0) {
      ui.write(
        dim(`  contracted disused tools: ${res.contractedTools.join(", ")}`),
      );
    }
  } catch (err) {
    if (isAbort(err)) {
      ui.write(interrupted());
      return;
    }
    throw err;
  } finally {
    interrupt.disarm();
    ui.setActivity(null);
  }
}

export async function doConfig(ctx: CommandContext): Promise<void> {
  const { registry, autoCompactState, turns, store, ui } = ctx;
  ui.suspend();
  try {
    const what = await select({
      message: "Configure what?",
      options: [
        {
          value: "tools",
          label: `Tools (${registry.enabledNames().length}/${registry.defs.length} enabled)`,
        },
        {
          value: "compact",
          label: `Auto-compact threshold (${autoCompactState.value === 0 ? "off" : autoCompactState.value})`,
        },
      ],
    });
    if (isCancel(what)) return;
    if (what === "tools") await configTools(registry, turns, store, ui);
    else await configThreshold(autoCompactState, ui);
  } finally {
    ui.resume();
    ui.refresh();
  }
}

async function configTools(
  registry: Registry,
  turns: TurnStats[],
  store: SessionStore,
  ui: CommandUi,
): Promise<void> {
  const chosen = await multiselect({
    message:
      "Tools sent to the model (schema presence — part of the cache prefix)",
    options: registry.defs.map((d) => ({
      value: d.name,
      label: d.name,
      hint: d.runPermitless ? "no prompt" : "asks permission",
    })),
    initialValues: registry.enabledNames(),
    required: false,
  });
  if (isCancel(chosen)) return;
  const names = chosen;
  const requestsSent = turns.some((t) => t.requests > 0);

  if (!requestsSent) {
    const scope = await select({
      message: "Apply how?",
      options: [
        { value: "session", label: "This session only" },
        { value: "permanent", label: "Permanently (save to config file)" },
      ],
    });
    if (isCancel(scope)) return;
    registry.setEnabled(names);
    store.append({
      type: "config",
      parentUuid: reduce(store.all()).leafUuid,
      meta: { tools: names },
    });
    if (scope === "permanent") {
      const path = saveConfigPatch({ enabledTools: names }, process.env);
      ui.write(dim(`saved to ${path}`));
    }
    ui.write(dim(`tools enabled: ${names.join(", ") || "(none)"}`));
  } else {
    const scope = await select({
      message: "Prefix already established — tool changes apply next session",
      options: [
        { value: "permanent", label: "Save as default for future sessions" },
        { value: "cancel", label: "Cancel" },
      ],
    });
    if (isCancel(scope) || scope === "cancel") return;
    const path = saveConfigPatch({ enabledTools: names }, process.env);
    ui.write(dim(`saved to ${path} — takes effect next session`));
  }
}

async function configThreshold(
  autoCompactState: { value: number },
  ui: CommandUi,
): Promise<void> {
  const raw = await text({
    message: "Auto-compact when last request input exceeds (tokens, 0 = off)",
    initialValue: String(autoCompactState.value),
    validate: (v) =>
      /^\d+$/.test((v ?? "").trim())
        ? undefined
        : "enter a non-negative integer",
  });
  if (isCancel(raw)) return;
  const value = parseInt(raw.trim(), 10);
  const scope = await select({
    message: "Apply how?",
    options: [
      { value: "session", label: "This session only (applies immediately)" },
      { value: "permanent", label: "Permanently (save + apply now)" },
    ],
  });
  if (isCancel(scope)) return;
  autoCompactState.value = value;
  if (scope === "permanent") {
    const path = saveConfigPatch({ autoCompactAtTokens: value }, process.env);
    ui.write(dim(`saved to ${path}`));
  }
  ui.write(dim(`auto-compact: ${value === 0 ? "off" : `at ${value} tokens`}`));
}

export async function handleSlashCommand(
  line: string,
  ctx: CommandContext,
): Promise<"continue" | "break" | "handled"> {
  const { ui } = ctx;
  if (line === "/exit" || line === "/quit") return "break";
  if (line === "/help") ui.write(renderHelpText());
  else if (line === "/todos") ui.write(todoBox(ctx.registry.todoState.todos));
  else if (line === "/usage") ui.write(usageSummary(ctx.turns));
  else if (line === "/compact") await doCompact("manual", ctx);
  else if (line === "/audit") {
    const report = auditHarness({
      system: ctx.system,
      tools: ctx.registry.defs.map((d) => ({
        name: d.name,
        description: d.description,
        inputSchema: d.inputSchema,
      })),
      config: {
        autoCompactAtTokens: ctx.autoCompactState.value,
        toolContractionRounds: ctx.toolContractionRounds,
      },
    });
    ui.write(formatAuditReport(report));
  } else if (line === "/config") await doConfig(ctx);
  else if (line === "/mode" || line.startsWith("/mode ")) {
    const arg = line.slice("/mode".length).trim();
    ctx.mode.current = arg
      ? (parseMode(arg) ?? ctx.mode.current)
      : nextMode(ctx.mode.current);
    ui.write(modeLine(ctx.mode.current));
  } else ui.write(dim(`unknown command: ${line} (try /help)`));
  return "handled";
}
