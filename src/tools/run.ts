// Run: model-written JavaScript over a namespace of the agent's own tools.
//
// The win is round-trips. N tool calls normally means N assistant turns, each
// re-sending the whole conversation. Here the model writes one script that
// calls several tools, filters/aggregates the results itself, and returns only
// what it actually needs — one turn, one tool_result.
//
// Native and MCP tools are both ToolDef, so the namespace is built straight
// from the registry and covers both with no special-casing. `execute` receives
// `cwd` per call, so the namespace must be built per call, not per registry.

import type { CodeModeConfig } from "../config/types.js";
import { createVmSandbox, type SandboxProvider } from "../runtime/sandbox.js";
import { executeTool } from "./execute.js";
import type { Registry } from "./registry.js";
import {
  ToolInputError,
  type ToolDef,
  type ToolResult,
  type ToolUsage,
} from "./types.js";

// Read-only by design: side-effecting tools are not in the default allow list
// because the sandbox is not a boundary (see runtime/sandbox.ts) and a script
// can loop. An operator can widen this, but must do so knowingly.
export const DEFAULT_RUN_ALLOW: readonly string[] = [
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
];

export const DEFAULT_MAX_SCRIPT_MS = 15_000;
export const DEFAULT_MAX_RETURN_CHARS = 12_000;

export interface RunToolOptions {
  allow?: readonly string[];
  maxScriptMs?: number;
  maxReturnChars?: number;
  sandbox?: SandboxProvider;
}

// Stringify whatever the script returned and cap it. Strings pass through
// untouched (no JSON quoting) because that is the common case: a script that
// has already formatted its answer. The marker names the tool that cut it so
// the model can tell this apart from the result pager's truncation.
export function funnelValue(value: unknown, maxChars: number): string {
  if (value === undefined) return "(script returned no value)";
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      const json: unknown = JSON.stringify(value, null, 2);
      text = typeof json === "string" ? json : `(${typeof value} returned)`;
    } catch {
      // Circular structure or a throwing toJSON: fall back rather than
      // failing the whole script.
      text = "(unserialisable value)";
    }
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… [run: truncated ${text.length - maxChars} of ${text.length} chars]`;
}

function addUsage(acc: ToolUsage, usage: ToolUsage): void {
  acc.input_tokens = (acc.input_tokens ?? 0) + (usage.input_tokens ?? 0);
  acc.output_tokens = (acc.output_tokens ?? 0) + (usage.output_tokens ?? 0);
  acc.cache_read_input_tokens =
    (acc.cache_read_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  acc.cache_creation_input_tokens =
    (acc.cache_creation_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0);
}

export function createRunTool(
  registry: Registry,
  opts: RunToolOptions = {},
): ToolDef {
  const allow = new Set(opts.allow ?? DEFAULT_RUN_ALLOW);
  const maxReturnChars = opts.maxReturnChars ?? DEFAULT_MAX_RETURN_CHARS;
  const maxScriptMs = opts.maxScriptMs ?? DEFAULT_MAX_SCRIPT_MS;
  const sandbox = opts.sandbox ?? createVmSandbox();

  return {
    name: "Run",
    description:
      "Execute JavaScript that composes several tool calls in one round-trip. " +
      "Each tool listed at the end is available as `await ns.<ToolName>(args)` " +
      "— `args` is that tool's normal input object and the call resolves to " +
      "`{ output, isError }`. Top-level `await` and `return` both work; the " +
      "returned value (a string, or anything JSON-serialisable) is the only " +
      "thing sent back, so loop, filter and aggregate before returning. " +
      "The context has no console, require, process, fs or fetch. " +
      `Available tools: ${[...allow].join(", ")}.`,
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "JavaScript function body. Example: " +
            'const r = await ns.Grep({ pattern: "TODO", path: "src" }); ' +
            'return r.output.split("\\n").length;',
        },
      },
      required: ["code"],
    },
    // Not permitless: a human approves the script once, and the pre/post tool
    // hooks fire around it like any other tool. Not plan-safe either — a
    // script can call anything in the namespace.
    runPermitless: false,
    parallelSafe: false,
    planSafe: false,
    async execute(input, cwd, workspaceRoot): Promise<ToolResult> {
      const code = input.code;
      if (typeof code !== "string" || code.trim().length === 0) {
        throw new ToolInputError('"code" must be a non-empty string');
      }

      // Aggregated across every inner call so delegated work still lands in
      // /usage and the dollar meter (same contract as the Agent tool).
      const usage: ToolUsage = {};
      let sawUsage = false;
      let costUsd: number | null = null;

      const ns: Record<string, unknown> = Object.create(null) as Record<
        string,
        unknown
      >;
      for (const def of registry.defs) {
        // No recursion, and nothing the operator left out of the allow list.
        // `isScriptAllowed` is the second gate: it mirrors `isEnabled` unless
        // hard mode captured the pre-narrowing set, so a tool disabled through
        // `[tools].enabled` stays unreachable from a script too.
        if (def.name === "Run") continue;
        if (!allow.has(def.name)) continue;
        if (!registry.isScriptAllowed(def.name)) continue;
        ns[def.name] = async (args?: unknown): Promise<ToolResult> => {
          if (
            args !== undefined &&
            (typeof args !== "object" || args === null || Array.isArray(args))
          ) {
            throw new ToolInputError(
              `${def.name}: arguments must be an object`,
            );
          }
          const result = await executeTool(
            def,
            (args ?? {}) as Record<string, unknown>,
            cwd,
            workspaceRoot,
          );
          if (result.usage) {
            sawUsage = true;
            addUsage(usage, result.usage);
          }
          if (typeof result.costUsd === "number") {
            costUsd = (costUsd ?? 0) + result.costUsd;
          }
          return result;
        };
      }

      // Computed at call time, after the script ran: the namespace mutates
      // these while it executes.
      const finish = (result: ToolResult): ToolResult => ({
        ...result,
        ...(sawUsage ? { usage } : {}),
        ...(costUsd === null ? {} : { costUsd }),
      });

      try {
        const { value } = await sandbox.run(code, ns, { maxMs: maxScriptMs });
        return finish({
          output: funnelValue(value, maxReturnChars),
        });
      } catch (err) {
        return finish({
          output: `script failed: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        });
      }
    },
  };
}

// Hard mode: the model gets `Run` and nothing else, so composing tools inside
// a script is the only way to reach them. Keep-list entries stay first-class
// (an operator usually wants to keep an editor). Applied by the CLI after the
// ordinary enabled/active setup so it cannot be overwritten by [tools].enabled.
// `off` and `soft` are untouched.
export function applyCodeMode(
  registry: Registry,
  codeMode: CodeModeConfig | undefined,
): void {
  if (!codeMode?.enabled || codeMode.mode !== "hard") return;
  // Capture the script namespace BEFORE narrowing the direct-call surface.
  // `[tools].enabled` remains the authority on what may run at all; hard mode
  // only changes how it is reached, so the allow list is intersected with what
  // was enabled at this moment.
  const allow = new Set(codeMode.allow);
  registry.setScriptAllow(
    registry.enabledNames().filter((name) => allow.has(name)),
  );
  const keep = new Set<string>(["Run"]);
  for (const name of codeMode.keepTools) {
    if (registry.get(name)) keep.add(name);
  }
  const names = [...keep];
  registry.setEnabled(names);
  registry.setActive(names);
}
