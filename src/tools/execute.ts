// Single dispatch point for a tool implementation: contains every throw so a
// bad tool can never abort the turn or leave a tool_use without a result.

import { ToolInputError, type ToolDef, type ToolResult } from "./types.js";

export async function executeTool(
  def: ToolDef,
  input: Record<string, unknown>,
  cwd: string,
  workspaceRoot?: string,
): Promise<ToolResult> {
  try {
    return await def.execute(input, cwd, workspaceRoot);
  } catch (err) {
    if (err instanceof ToolInputError) {
      return { output: `invalid input: ${err.message}`, isError: true };
    }
    // Any other exception (EACCES/ENOSPC from a write, a malformed upstream
    // response, an unexpected throw in tool code) becomes a clean error
    // result. Letting it escape here would abort the whole turn — and the
    // tool_use block would be left without its required tool_result sibling.
    return {
      output: `tool "${def.name}" failed: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }
}
