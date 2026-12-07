// Tool contract. Schemas stay Claude-familiar (models are trained on these
// shapes — see PLAN.md #9); implementations are ours.

export interface ToolUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
  // Optional usage/cost produced by a composite tool (currently Agent). The
  // loop folds these into TurnStats so delegated work is not invisible in
  // /usage or the dollar meter.
  usage?: ToolUsage;
  costUsd?: number | null;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  runPermitless: boolean;
  // Safe to run concurrently with other parallel-safe tools from the same
  // assistant turn: no side effects, no shared mutable state, no permission
  // prompt, no long-lived network/abort concerns. Read-only local tools
  // (Read/Grep/Glob and friends) set this; everything else runs serially.
  // Undefined is treated as false — opt in explicitly.
  parallelSafe?: boolean;
  // Plan mode is read-only. A tool may declare itself safe in plan mode
  // (e.g. Agent(explore)); otherwise non-permitless tools are refused.
  planSafe?: boolean | ((input: Record<string, unknown>) => boolean);
  execute(
    input: Record<string, unknown>,
    cwd: string,
    workspaceRoot?: string,
  ): Promise<ToolResult>;
}

export class ToolInputError extends Error {}

export function requireString(
  input: Record<string, unknown>,
  key: string,
): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolInputError(`"${key}" must be a non-empty string`);
  }
  return value;
}

export function optionalString(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ToolInputError(`"${key}" must be a string`);
  }
  return value;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [truncated ${text.length - max} of ${text.length} chars]`;
}
