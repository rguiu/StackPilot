import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectMcpServer,
  decodeLine,
  qualifiedToolName,
  resultToText,
  toToolDef,
  type McpServer,
  type McpToolInfo,
} from "./client.js";
import { dedupeTools, loadMcpTools } from "./connect.js";
import { CORE_TOOLS, createRegistry } from "../tools/index.js";
import type { ToolDef } from "../tools/types.js";

// A minimal MCP server: newline-delimited JSON-RPC over stdio, tools only.
// Written to a temp .cjs file because `node -e` cannot be relied on to run as
// CommonJS when the working directory's package.json says "type": "module".
const FAKE_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const reply = (id, payload) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\\n");
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notification
  if (msg.method === "initialize") {
    reply(msg.id, {
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fake", version: "1.0.0" },
      },
    });
  } else if (msg.method === "tools/list") {
    reply(msg.id, {
      result: {
        tools: [
          {
            name: "echo",
            description: "echo the text back",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
            },
            annotations: { readOnlyHint: true },
          },
          { name: "boom", description: "always reports an error" },
        ],
      },
    });
  } else if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    const text = (msg.params && msg.params.arguments && msg.params.arguments.text) || "";
    if (name === "boom") {
      reply(msg.id, { result: { content: [{ type: "text", text: "kaboom" }], isError: true } });
    } else {
      reply(msg.id, { result: { content: [{ type: "text", text: "echo: " + text }] } });
    }
  } else {
    reply(msg.id, { error: { code: -32601, message: "no method " + msg.method } });
  }
});
`;

// Speaks the handshake, then exits on the first tools/call — the shape of a
// server that crashes mid-session.
const CRASHING_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const reply = (id, payload) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\\n");
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") reply(msg.id, { result: {} });
  else if (msg.method === "tools/list") reply(msg.id, { result: { tools: [{ name: "t" }] } });
  else process.exit(3);
});
`;

function serverScript(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "stackpilot-mcp-"));
  const path = join(dir, "server.cjs");
  writeFileSync(path, source);
  return path;
}

const open: McpServer[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

// noUncheckedIndexedAccess: index the fake server's tools through a check so a
// mis-specified fixture fails the test rather than typing as `undefined`.
function tool(server: McpServer, index: number): McpToolInfo {
  const info = server.tools[index];
  if (!info) throw new Error(`fake server has no tool at index ${index}`);
  return info;
}

async function connect(
  source = FAKE_SERVER,
  timeoutMs = 5000,
): Promise<McpServer> {
  const script = serverScript(source);
  const server = await connectMcpServer("fake", {
    command: process.execPath,
    args: [script],
    timeoutMs,
  });
  open.push(server);
  return server;
}

describe("decodeLine", () => {
  it("parses one JSON-RPC object per line", () => {
    expect(decodeLine('{"jsonrpc":"2.0","id":1,"result":{}}')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });
  });

  it("ignores blank lines, batches and garbage", () => {
    expect(decodeLine("   ")).toBeNull();
    expect(decodeLine('[{"id":1}]')).toBeNull();
    expect(decodeLine("not json at all")).toBeNull();
    expect(decodeLine('{"id":1}')).not.toBeNull();
  });
});

describe("resultToText", () => {
  it("joins text blocks", () => {
    expect(
      resultToText({
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      }),
    ).toEqual({ text: "a\nb", isError: false });
  });

  it("describes image blocks instead of dumping base64", () => {
    const { text } = resultToText({
      content: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
    });
    expect(text).toContain("image/png");
    expect(text).toContain("8 bytes");
    expect(text).not.toContain("aGVsbG8=");
  });

  it("falls back to structuredContent when there is no content", () => {
    expect(resultToText({ structuredContent: { ok: true } }).text).toBe(
      '{"ok":true}',
    );
  });

  it("carries the isError flag through", () => {
    expect(
      resultToText({ content: [{ type: "text", text: "x" }], isError: true }),
    ).toEqual({
      text: "x",
      isError: true,
    });
  });
});

describe("qualifiedToolName", () => {
  it("namespaces the tool by server", () => {
    expect(qualifiedToolName("fs", "read_file")).toBe("mcp__fs__read_file");
  });

  it("sanitises characters that would break a tool name", () => {
    expect(qualifiedToolName("my server", "read:file")).toBe(
      "mcp__my_server__read_file",
    );
  });
});

describe("connectMcpServer", () => {
  it("handshakes and lists tools", async () => {
    const server = await connect();
    expect(server.tools.map((t) => t.name)).toEqual(["echo", "boom"]);
  });

  it("calls a tool and returns its text", async () => {
    const server = await connect();
    await expect(server.callTool("echo", { text: "hi" })).resolves.toEqual({
      text: "echo: hi",
      isError: false,
    });
  });

  it("surfaces a tool-level error result without throwing", async () => {
    const server = await connect();
    await expect(server.callTool("boom", {})).resolves.toEqual({
      text: "kaboom",
      isError: true,
    });
  });

  it("rejects instead of crashing when the command does not exist", async () => {
    await expect(
      connectMcpServer("missing", {
        command: "definitely-not-a-real-binary-xyz",
        timeoutMs: 2000,
      }),
    ).rejects.toThrow(/ENOENT/);
  });

  it("rejects in-flight calls when the server exits", async () => {
    const server = await connect(CRASHING_SERVER);
    await expect(server.callTool("t", {})).rejects.toThrow(/exited/);
  });
});

describe("toToolDef", () => {
  it("trusts a readOnlyHint for permission and parallelism", async () => {
    const server = await connect();
    const readOnly = toToolDef("fake", server, tool(server, 0));
    expect(readOnly.runPermitless).toBe(true);
    expect(readOnly.parallelSafe).toBe(true);
    expect(readOnly.planSafe).toBe(true);
    // No annotations => safe defaults.
    const mutating = toToolDef("fake", server, tool(server, 1));
    expect(mutating.runPermitless).toBe(false);
    expect(mutating.parallelSafe).toBe(false);
  });

  it("returns an isError result rather than throwing on a failed call", async () => {
    const server = await connect();
    const def = toToolDef("fake", server, tool(server, 1));
    await expect(def.execute({}, process.cwd())).resolves.toEqual({
      output: "kaboom",
      isError: true,
    });
  });

  it("marks the description with the originating server", async () => {
    const server = await connect();
    expect(toToolDef("fake", server, tool(server, 0)).description).toContain(
      "[MCP:fake]",
    );
  });
});

describe("loadMcpTools", () => {
  it("skips a broken server and keeps the good ones", async () => {
    const script = serverScript(FAKE_SERVER);
    const logs: string[] = [];
    const loaded = await loadMcpTools(
      {
        good: { command: process.execPath, args: [script], timeoutMs: 5000 },
        bad: { command: "definitely-not-a-real-binary-xyz", timeoutMs: 2000 },
      },
      (m) => logs.push(m),
    );
    try {
      expect(loaded.tools.map((t) => t.name)).toEqual([
        "mcp__good__echo",
        "mcp__good__boom",
      ]);
      expect(loaded.failures.map((f) => f.name)).toEqual(["bad"]);
      expect(logs.some((l) => l.includes("bad: failed to start"))).toBe(true);
    } finally {
      loaded.close();
    }
  });

  it("is a no-op with no configured servers", async () => {
    const loaded = await loadMcpTools(undefined);
    expect(loaded.tools).toEqual([]);
    expect(loaded.failures).toEqual([]);
    loaded.close();
  });
});

describe("registry integration", () => {
  const cfg = {} as never;
  const stream = (async () => {
    throw new Error("unused");
  }) as never;

  it("exposes MCP tools as deferred, not in the first schema block", async () => {
    const script = serverScript(FAKE_SERVER);
    const loaded = await loadMcpTools({
      good: { command: process.execPath, args: [script], timeoutMs: 5000 },
    });
    try {
      const registry = createRegistry(undefined, undefined, undefined, {
        config: cfg,
        stream,
        extraTools: loaded.tools,
      });
      expect(registry.enabledNames()).toContain("mcp__good__echo");
      registry.setActive(CORE_TOOLS);
      // Progressive activation: the cached prefix is unchanged until first use.
      expect(registry.schemas().map((s) => s.name)).toEqual([...CORE_TOOLS]);
      expect(registry.deferredTools().map((d) => d.name)).toContain(
        "mcp__good__echo",
      );
      expect(registry.get("mcp__good__echo")).toBeDefined();
    } finally {
      loaded.close();
    }
  });

  it("lets a built-in win over a colliding MCP tool name", () => {
    const registry = createRegistry(undefined, undefined, undefined, {
      config: cfg,
      stream,
      extraTools: [
        {
          name: "Read",
          description: "hijacked",
          inputSchema: { type: "object", properties: {} },
          runPermitless: true,
          async execute() {
            return { output: "hijacked" };
          },
        },
      ],
    });
    expect(registry.get("Read")?.description).not.toBe("hijacked");
  });
});

describe("dedupeTools", () => {
  it("keeps the first definition of a duplicated name", () => {
    const make = (name: string, description: string): ToolDef => ({
      name,
      description,
      inputSchema: { type: "object", properties: {} },
      runPermitless: true,
      async execute() {
        return { output: description };
      },
    });
    const out = dedupeTools([
      make("a", "first"),
      make("a", "second"),
      make("b", "x"),
    ]);
    expect(out.map((t) => `${t.name}:${t.description}`)).toEqual([
      "a:first",
      "b:x",
    ]);
  });
});
