// Minimal MCP (Model Context Protocol) stdio client.
//
// Scope, deliberately: tools only. A stdio server is spawned, handshaked, asked
// for its tool list, and every tool is projected into a ToolDef the existing
// registry can hold. Resources, prompts, sampling and the HTTP/SSE transport are
// not implemented — see docs/MCP.md for the current surface.
//
// Why this matters for the stack: an MCP server's schemas become part of the
// tool block, which is part of the cached prefix. So MCP tools are registered
// through the same progressive-activation machinery as native ones, and a
// server whose tools are rarely used never costs a cache rewrite.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ToolDef, ToolResult } from "../tools/types.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const DEFAULT_MCP_TIMEOUT_MS = 20_000;

export interface McpServerConfig {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  // Per-request timeout for initialize/tools/list/tools/call.
  timeoutMs?: number;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

// Newline-delimited JSON over a duplex stdio pair: one response per line, no
// Content-Length framing. Batch responses (an array) are not used here.
export function decodeLine(line: string): JsonRpcResponse | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return null;
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed;
  } catch {
    // A server that logs to stdout corrupts the channel; skip the frame rather
    // than tearing down the session.
    return null;
  }
}

// Flattens an MCP `tools/call` result into the text our tool layer expects.
// Content blocks are `{type:"text", text}` or `{type:"image", data}`; anything
// else is described rather than dumped.
export function resultToText(result: unknown): {
  text: string;
  isError: boolean;
} {
  if (typeof result !== "object" || result === null) {
    return { text: String(result), isError: false };
  }
  const r = result as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
  };
  const parts: string[] = [];
  if (Array.isArray(r.content)) {
    for (const block of r.content as unknown[]) {
      const b = block as {
        type?: string;
        text?: string;
        data?: string;
        mimeType?: string;
      };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else if (b.type === "image")
        parts.push(
          `[image ${b.mimeType ?? "unknown"}: ${b.data?.length ?? 0} bytes]`,
        );
      else parts.push(`[${b.type ?? "unknown"} content]`);
    }
  } else if (r.content !== undefined) {
    parts.push(
      typeof r.content === "string" ? r.content : JSON.stringify(r.content),
    );
  }
  if (r.structuredContent !== undefined && parts.length === 0) {
    parts.push(JSON.stringify(r.structuredContent));
  }
  return { text: parts.join("\n"), isError: r.isError === true };
}

// MCP tool names are not prefixed with the server, but two servers may collide,
// so every tool is registered as `mcp__<server>__<tool>` — the same convention
// Claude Code uses, which keeps the schemas familiar to the model.
export function qualifiedToolName(server: string, tool: string): string {
  const clean = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_");
  return `mcp__${clean(server)}__${clean(tool)}`;
}

export interface McpServer {
  name: string;
  tools: McpToolInfo[];
  // Calls one tool by its *unqualified* name. Kept on the interface so the
  // ToolDef projection has no access to the JSON-RPC plumbing.
  callTool(
    tool: string,
    input: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>;
  close(): void;
}

// Spawn + handshake + tools/list. Rejects on a failed start so a broken server
// config is reported, not silently ignored.
export async function connectMcpServer(
  name: string,
  config: McpServerConfig,
): Promise<McpServer> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const child: ChildProcessWithoutNullStreams = spawn(
    config.command,
    [...(config.args ?? [])],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(config.env ?? {}) },
    },
  );

  let nextId = 1;
  const pending = new Map<number, (res: JsonRpcResponse) => void>();
  let buffer = "";
  let stderr = "";
  // Set once the child can no longer answer (spawn failure or early exit).
  // Without this, a `spawn` ENOENT is an unhandled 'error' event that takes
  // the whole CLI down, and a server that dies mid-handshake leaves every
  // in-flight request parked until its timeout.
  let dead: Error | null = null;
  const failPending = (err: Error): void => {
    dead = err;
    for (const [id, resolve] of pending) {
      pending.delete(id);
      resolve({ id, error: { code: -32000, message: err.message } });
    }
  };
  child.on("error", (err: Error) => {
    failPending(new Error(err.message));
  });
  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    if (dead) return;
    const how =
      signal !== null ? `signal ${signal}` : `code ${code ?? "unknown"}`;
    failPending(
      new Error(
        `server exited (${how})${stderr ? ` (stderr: ${stderr.trim().slice(-200)})` : ""}`,
      ),
    );
  });
  child.stderr.on("data", (chunk: Buffer) => {
    // Keep the tail only: a chatty server must not grow memory unbounded.
    stderr = (stderr + chunk.toString()).slice(-2000);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const msg = decodeLine(line);
      if (!msg || typeof msg.id !== "number") continue; // notifications
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const send = (
    req: Omit<JsonRpcRequest, "jsonrpc">,
  ): Promise<JsonRpcResponse> =>
    new Promise((resolve, reject) => {
      if (dead) {
        reject(new Error(`${name}: server is not running (${dead.message})`));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(req.id);
        reject(
          new Error(
            `${name}: ${req.method} timed out after ${timeoutMs}ms${stderr ? ` (stderr: ${stderr.trim().slice(-200)})` : ""}`,
          ),
        );
      }, timeoutMs);
      pending.set(req.id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...req }) + "\n");
      } catch (err) {
        // EPIPE if the server died between the liveness check and the write.
        dead = err instanceof Error ? err : new Error(String(err));
        pending.delete(req.id);
        clearTimeout(timer);
        reject(new Error(`${name}: ${dead.message}`));
      }
    });

  const call = async (method: string, params?: unknown): Promise<unknown> => {
    const id = nextId++;
    const res = await send({ id, method, params });
    if (res.error) {
      throw new Error(`${name}: ${method} failed: ${res.error.message}`);
    }
    return res.result;
  };

  try {
    await call("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "stackpilot", version: "0.1.0" },
    });
    // Required by the spec; no response expected.
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    const listed = (await call("tools/list", {})) as { tools?: McpToolInfo[] };
    return {
      name,
      tools: Array.isArray(listed.tools) ? listed.tools : [],
      async callTool(tool, input) {
        const raw = await call("tools/call", { name: tool, arguments: input });
        return resultToText(raw);
      },
      close: () => {
        try {
          child.stdin.end();
          child.kill();
        } catch {
          // already gone
        }
      },
    };
  } catch (err) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    throw err;
  }
}

// Project one MCP tool into a ToolDef. Reads the server's `annotations` so the
// permission and parallelism decisions stay the server's call, defaulting to the
// safe answer (needs permission, serial) when the server says nothing.
export function toToolDef(
  serverName: string,
  server: McpServer,
  info: McpToolInfo,
): ToolDef {
  const readOnly = info.annotations?.readOnlyHint === true;
  return {
    name: qualifiedToolName(serverName, info.name),
    description: `[MCP:${serverName}] ${info.description ?? info.name}`,
    inputSchema: info.inputSchema ?? { type: "object", properties: {} },
    // A read-only server tool needs no permission prompt and is safe to run
    // concurrently. Anything else goes through the normal gate.
    runPermitless: readOnly,
    parallelSafe: readOnly,
    planSafe: readOnly,
    async execute(input): Promise<ToolResult> {
      try {
        const result = await server.callTool(info.name, input);
        return {
          output: result.text,
          ...(result.isError ? { isError: true } : {}),
        };
      } catch (err) {
        return {
          output: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}
