// Startup glue between config and the registry: connect every configured MCP
// server, project its tools, and keep the live connections so they can be shut
// down with the session.
//
// Failure policy: one broken server must not cost the user the session. A
// server that fails to start or handshake is reported on stderr and skipped;
// the other servers (and every native tool) still work.

import type { McpServerSpec } from "../config/types.js";
import type { ToolDef } from "../tools/types.js";
import {
  connectMcpServer,
  toToolDef,
  qualifiedToolName,
  type McpServer,
} from "./client.js";

export interface McpLoadResult {
  tools: ToolDef[];
  // Server names that failed to start, with the reason, for stderr reporting.
  failures: { name: string; error: string }[];
  close(): void;
}

export async function loadMcpTools(
  servers: Record<string, McpServerSpec> | undefined,
  log: (msg: string) => void = () => {},
): Promise<McpLoadResult> {
  const tools: ToolDef[] = [];
  const failures: { name: string; error: string }[] = [];
  const live: McpServer[] = [];

  for (const [name, spec] of Object.entries(servers ?? {})) {
    try {
      const server = await connectMcpServer(name, spec);
      live.push(server);
      const projected = server.tools.map((info) =>
        toToolDef(name, server, info),
      );
      tools.push(...projected);
      log(`mcp: ${name}: ${projected.length} tool(s)`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      failures.push({ name, error });
      log(`mcp: ${name}: failed to start: ${error}`);
    }
  }

  return {
    tools,
    failures,
    close() {
      for (const server of live) {
        try {
          server.close();
        } catch {
          // already gone
        }
      }
      live.length = 0;
    },
  };
}

// Tool names are qualified per server, but a server can also export duplicates
// of the same tool name; dedupe here so the registry never holds two defs with
// one name (which would make `get(name)` order-dependent).
export function dedupeTools(tools: readonly ToolDef[]): ToolDef[] {
  const seen = new Set<string>();
  const out: ToolDef[] = [];
  for (const tool of tools) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    out.push(tool);
  }
  return out;
}

export { qualifiedToolName };
