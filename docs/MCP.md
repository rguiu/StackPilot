# MCP client

StackPilot speaks the Model Context Protocol to **stdio servers only**, and only
for **tools**. `src/mcp/client.ts` is the protocol; `src/mcp/connect.ts` is the
startup glue that turns config into registry entries.

## Why tools-only

A server's tool schemas become part of the tool block, and the tool block is
part of the cached prefix. So MCP tools are the interesting part of the protocol
for this project's cost thesis: a server whose tools are rarely used should cost
nothing until the first call. Resources, prompts, sampling and the HTTP/SSE
transport do not touch the prefix and are not implemented — adding them is a
feature, not a fix.

## Configuration

```toml
# ~/.stackpilot/config.toml
[mcpServers.fs]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "."]
env = { LOG_LEVEL = "error" }
timeoutMs = 20000   # per request; default 20000
```

Every key except `command` is optional. `timeoutMs` must be > 0.

## What happens at startup

1. `loadMcpTools()` spawns each configured server, sends `initialize`, then
   `notifications/initialized`, then `tools/list`.
2. Each listed tool is projected into a `ToolDef` named
   `mcp__<server>__<tool>` (`qualifiedToolName`), so two servers exporting
   `read_file` cannot collide.
3. The defs are appended **after** the built-ins by `createRegistry`'s
   `extraTools` option. The native schema order is therefore unchanged for
   anyone who configures no servers, and a server cannot shadow `Read` or
   `Bash` (a colliding name is dropped, built-in wins).
4. Connections are closed in `fireSessionEnd`, including on SIGINT/SIGTERM. A
   leaked child would keep the event loop alive and the process would hang.

## Failure policy

One broken server must not cost the user the session:

- spawn failure, handshake failure, or timeout → the server is reported on
  stderr and **skipped**; other servers and all native tools still work.
- a server that dies mid-session rejects its in-flight calls
  (`server exited (code 3)`, with the stderr tail) instead of hanging until the
  timeout. `spawn`'s `error` event is handled for the same reason: unhandled it
  is an uncaught exception that takes the CLI down.
- a tool-level error (`result.isError`) is returned as `{ output, isError: true }`
  — the model sees the failure and can react; it is not a transport error.

## Permissions and parallelism

`toToolDef` reads the server's `annotations`:

| Annotation     | Effect                                          |
| -------------- | ----------------------------------------------- |
| `readOnlyHint` | `runPermitless`, `parallelSafe`, `planSafe` set |
| anything else  | permission gate applies, runs serially          |

The default (no annotations) is the safe answer. A server that lies about
`readOnlyHint` gets permitless execution — treat third-party servers as code.

## Cost behaviour

MCP tools go through the same progressive-activation machinery as native tools,
so they are inactive until first use unless named in `warmStartTools`. The first
call activates the schema and rewrites the cached prefix once; after that it is
part of the stable prefix like any other tool. If a server exports dozens of
tools you use occasionally, leave `warmStartTools` alone rather than listing
them — the warm set is for tools used on most turns.

## Not implemented

- HTTP/SSE transport (stdio only)
- resources, prompts, sampling, roots, notifications other than the handshake
- server-initiated requests (`ping`, `elicitation`) — an id we did not issue is
  ignored
- batch JSON-RPC (an array response is skipped)

## Tests

`src/mcp/client.test.ts` drives a real child process (a fake server written to a
temp `.cjs` file), so framing, handshake, tool projection, error mapping and the
crash paths are exercised end to end rather than mocked.
