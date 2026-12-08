// Local POC server: HTTP + SSE for the read-only investigation console.
// No framework, no build step: the page is a single inline document.

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { PocRuntime } from "./poc.js";

export interface PocServer {
  url: string;
  token: string;
  close(): Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function tokenFrom(req: IncomingMessage, url: URL): string | null {
  const header = req.headers["x-poc-token"];
  if (typeof header === "string") return header;
  return url.searchParams.get("token");
}

async function readBody(
  req: IncomingMessage,
  limit = 100_000,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf: Uint8Array = Buffer.isBuffer(chunk)
      ? chunk
      : new Uint8Array(chunk);
    size += buf.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(buf);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const buf of chunks) {
    all.set(buf, offset);
    offset += buf.length;
  }
  return new TextDecoder().decode(all);
}

function renderHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>StackPilot — investigation console</title>
<style>
  :root { color-scheme: light dark; --bg:#0f1115; --panel:#161a22; --line:#2a3140; --text:#e8ecf3; --muted:#8b95a7; --accent:#7aa2ff; --ok:#61d48a; --warn:#f4b860; --err:#ff6b6b; }
  @media (prefers-color-scheme: light) { :root { --bg:#f5f7fb; --panel:#fff; --line:#dbe1ec; --text:#1b2230; --muted:#637086; --accent:#2f5fd0; --ok:#1c8f4c; --warn:#a66a00; --err:#c22b2b; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; gap:16px; align-items:baseline; flex-wrap:wrap; padding:14px 18px; border-bottom:1px solid var(--line); background:var(--panel); position:sticky; top:0; z-index:2; }
  header h1 { font-size:15px; margin:0; letter-spacing:.2px; }
  .muted { color:var(--muted); }
  .pill { border:1px solid var(--line); border-radius:999px; padding:2px 9px; font-size:12px; }
  .pill.running { border-color:var(--accent); color:var(--accent); }
  .pill.done { border-color:var(--ok); color:var(--ok); }
  .pill.failed { border-color:var(--err); color:var(--err); }
  main { display:grid; grid-template-columns: minmax(0,1fr) 380px; gap:16px; padding:16px; max-width:1400px; margin:0 auto; }
  @media (max-width: 980px) { main { grid-template-columns: 1fr; } }
  section { background:var(--panel); border:1px solid var(--line); border-radius:10px; min-width:0; }
  section h2 { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0; padding:10px 14px; border-bottom:1px solid var(--line); }
  #transcript { padding:12px 14px; min-height:320px; max-height:calc(100vh - 250px); overflow:auto; }
  .msg { margin:0 0 12px; white-space:pre-wrap; word-break:break-word; }
  .msg.user { border-left:3px solid var(--accent); padding-left:10px; }
  .msg.assistant { padding-left:10px; }
  .msg.error { color:var(--err); padding-left:10px; }
  .tool { border:1px solid var(--line); border-radius:8px; margin:0 0 12px; overflow:hidden; }
  .tool > summary { cursor:pointer; padding:7px 10px; background:color-mix(in srgb, var(--panel), var(--line) 35%); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  .tool pre { margin:0; padding:10px; max-height:260px; overflow:auto; font-size:12px; white-space:pre-wrap; }
  .tool.err > summary { color:var(--err); }
  #agents { padding:8px; max-height:calc(100vh - 250px); overflow:auto; }
  .agent { display:grid; grid-template-columns: 1fr auto; gap:4px 10px; padding:9px 8px; border-radius:8px; cursor:pointer; border:1px solid transparent; }
  .agent:hover { border-color:var(--line); background:color-mix(in srgb, var(--panel), var(--line) 18%); }
  .agent .name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .agent .sub { grid-column:1 / -1; color:var(--muted); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .agent.child { margin-left:14px; border-left:2px solid var(--line); }
  .agent .cost { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; color:var(--muted); }
  #detail { padding:12px 14px; border-top:1px solid var(--line); max-height:280px; overflow:auto; display:none; }
  #detail pre { margin:0; font-size:12px; white-space:pre-wrap; }
  form { display:flex; gap:8px; padding:12px 14px; border-top:1px solid var(--line); }
  textarea { flex:1; min-height:44px; max-height:140px; resize:vertical; background:var(--bg); color:var(--text); border:1px solid var(--line); border-radius:8px; padding:9px 10px; font:inherit; }
  button { background:var(--accent); color:#fff; border:0; border-radius:8px; padding:9px 14px; font:inherit; cursor:pointer; }
  button.secondary { background:transparent; color:var(--text); border:1px solid var(--line); }
  button:disabled { opacity:.5; cursor:not-allowed; }
  #connection { font-size:12px; color:var(--muted); }
  #connection.bad { color:var(--warn); }
  .empty { color:var(--muted); padding:10px 4px; }
</style>
</head>
<body>
<header>
  <h1>StackPilot <span class="muted">investigation console</span></h1>
  <span class="pill" id="status">connecting</span>
  <span class="muted" id="model"></span>
  <span class="muted" id="cwd"></span>
  <span class="muted" id="cost"></span>
  <span id="connection"></span>
</header>
<main>
  <section>
    <h2>Transcript</h2>
    <div id="transcript"><div class="empty">Ask a read-only investigation question. The main agent can spawn parallel explore agents.</div></div>
    <form id="prompt-form">
      <textarea id="prompt" placeholder="e.g. Map how auth, billing and background jobs work. Use parallel explorers."></textarea>
      <button id="send" type="submit">Send</button>
      <button id="interrupt" class="secondary" type="button" disabled>Stop</button>
    </form>
  </section>
  <section>
    <h2>Agents</h2>
    <div id="agents"></div>
    <div id="detail"><pre></pre></div>
  </section>
</main>
<script>
(function () {
  "use strict";
  var token = new URLSearchParams(location.search).get("token") || "";
  var state = { mainId: null, agentMap: {}, transcript: [], running: false, lastSeq: 0, cost: null, status: "idle" };
  var es = null;

  var $ = function (id) { return document.getElementById(id); };
  var transcript = $("transcript");
  var agentsEl = $("agents");
  var detailEl = $("detail");
  var detailPre = detailEl.querySelector("pre");
  var promptEl = $("prompt");
  var sendEl = $("send");
  var interruptEl = $("interrupt");

  function api(path, options) {
    var opts = options || {};
    opts.headers = Object.assign({ "x-poc-token": token }, opts.headers || {});
    return fetch(path, opts);
  }

  function fmtCost(v) {
    if (v === null || v === undefined) return "";
    return "$" + (v < 0.1 ? v.toFixed(4) : v.toFixed(2));
  }
  function fmtTok(n) { return (n || 0).toLocaleString(); }

  function setConnection(label, bad) {
    var el = $("connection");
    el.textContent = label;
    el.className = bad ? "bad" : "";
  }

  function renderHeader() {
    var status = $("status");
    status.textContent = state.running ? "running" : state.status;
    status.className = "pill " + (state.running ? "running" : state.status);
    $("model").textContent = state.model || "";
    $("cwd").textContent = state.cwd || "";
    var total = state.cost === null ? "" : fmtCost(state.cost);
    $("cost").textContent = total ? "session " + total : "";
    sendEl.disabled = state.running;
    interruptEl.disabled = !state.running;
  }

  function addAgent(a) {
    state.agentMap[a.id] = a;
    renderAgents();
  }

  function updateAgent(id, patch) {
    var a = state.agentMap[id];
    if (!a) return;
    Object.assign(a, patch);
    renderAgents();
  }

  function renderAgents() {
    agentsEl.textContent = "";
    var list = Object.keys(state.agentMap).map(function (k) { return state.agentMap[k]; });
    list.sort(function (a, b) {
      if (a.agentType === "main") return -1;
      if (b.agentType === "main") return 1;
      return (a.startedAt || 0) - (b.startedAt || 0);
    });
    if (!list.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No agents yet.";
      agentsEl.appendChild(empty);
      return;
    }
    list.forEach(function (a) {
      var row = document.createElement("div");
      row.className = "agent" + (a.agentType === "main" ? "" : " child");
      row.onclick = function () { openAgent(a.id); };
      var name = document.createElement("div");
      name.className = "name";
      name.textContent = a.agentType === "main" ? "main" : (a.task || a.agentType);
      var status = document.createElement("span");
      status.className = "pill " + a.status;
      status.textContent = a.status;
      var sub = document.createElement("div");
      sub.className = "sub";
      var bits = [];
      if (a.agentType !== "main") bits.push(a.agentType);
      if (a.currentTool) bits.push("tool: " + a.currentTool);
      bits.push(fmtTok(a.usage && a.usage.input_tokens) + " in / " + fmtTok(a.usage && a.usage.output_tokens) + " out");
      if (a.costUsd !== null && a.costUsd !== undefined) bits.push(fmtCost(a.costUsd));
      sub.textContent = bits.join(" · ");
      var cost = document.createElement("div");
      cost.className = "cost";
      cost.textContent = a.status === "running" ? "live" : "";
      row.appendChild(name);
      row.appendChild(status);
      row.appendChild(sub);
      row.appendChild(cost);
      agentsEl.appendChild(row);
    });
  }

  function appendTranscript(item) {
    state.transcript.push(item);
    renderTranscript();
  }

  function updateTool(toolUseId, patch) {
    for (var i = state.transcript.length - 1; i >= 0; i--) {
      var t = state.transcript[i];
      if (t.kind === "tool" && t.toolUseId === toolUseId) {
        Object.assign(t, patch);
        renderTranscript();
        return;
      }
    }
  }

  function renderTranscript() {
    transcript.textContent = "";
    if (!state.transcript.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "Ask a read-only investigation question. The main agent can spawn parallel explore agents.";
      transcript.appendChild(empty);
      return;
    }
    state.transcript.forEach(function (item) {
      if (item.kind === "tool") {
        var details = document.createElement("details");
        details.className = "tool" + (item.isError ? " err" : "");
        var summary = document.createElement("summary");
        summary.textContent = (item.isError ? "✗ " : "▶ ") + item.name + (item.running ? " …" : "") + (item.input ? "  " + JSON.stringify(item.input).slice(0, 160) : "");
        details.appendChild(summary);
        var pre = document.createElement("pre");
        pre.textContent = item.output || "";
        details.appendChild(pre);
        transcript.appendChild(details);
        return;
      }
      var div = document.createElement("div");
      div.className = "msg " + item.kind;
      div.textContent = item.text || "";
      transcript.appendChild(div);
    });
    transcript.scrollTop = transcript.scrollHeight;
  }

  function appendDelta(text) {
    var last = state.transcript[state.transcript.length - 1];
    if (last && last.kind === "assistant") {
      last.text += text;
    } else {
      state.transcript.push({ kind: "assistant", text: text });
    }
    renderTranscript();
  }

  function handle(e) {
    switch (e.type) {
      case "session.created":
        state.mainId = e.sessionId;
        state.model = e.model;
        state.cwd = e.cwd;
        addAgent({ id: e.sessionId, agentType: "main", status: "idle", usage: {}, costUsd: null, startedAt: Date.now() });
        renderHeader();
        break;
      case "session.status":
        state.status = e.status;
        state.running = e.status === "running";
        updateAgent(e.agentId || state.mainId, { status: e.status });
        renderHeader();
        break;
      case "turn.started":
        state.running = true;
        state.transcript = [{ kind: "user", text: e.text }];
        renderHeader();
        renderTranscript();
        break;
      case "text.delta":
        if (!e.agentId || e.agentId === state.mainId) appendDelta(e.text);
        break;
      case "tool.started":
        if (!e.agentId || e.agentId === state.mainId) {
          appendTranscript({ kind: "tool", toolUseId: e.toolUseId, name: e.name, input: e.input, output: "", running: true });
        }
        break;
      case "tool.finished":
        if (!e.agentId || e.agentId === state.mainId) {
          updateTool(e.toolUseId, { output: (e.output || "").slice(0, 8000), isError: e.isError, running: false });
        }
        break;
      case "usage":
        if (!e.agentId || e.agentId === state.mainId) {
          if (state.cost === null) state.cost = 0;
          if (e.costUsd !== null) state.cost += e.costUsd;
          renderHeader();
        }
        if (e.agentId) {
          var a = state.agentMap[e.agentId];
          if (a) {
            a.usage = e.usage;
            if (e.costUsd !== null) a.costUsd = (a.costUsd || 0) + e.costUsd;
            renderAgents();
          }
        }
        break;
      case "agent.spawned":
        addAgent({ id: e.agentId, agentType: e.agentType, parentId: e.parentSessionId, task: e.task, status: "queued", usage: {}, costUsd: null, startedAt: Date.now() });
        break;
      case "agent.status":
        updateAgent(e.agentId, { status: e.status, currentTool: e.currentTool });
        break;
      case "agent.finished":
        updateAgent(e.agentId, { status: e.isError ? "failed" : "done", currentTool: undefined, costUsd: e.costUsd, usage: e.usage, summary: e.summary });
        break;
      case "turn.finished":
        state.running = false;
        state.status = "idle";
        state.cost = e.costUsd;
        renderHeader();
        break;
      case "error":
        state.running = false;
        appendTranscript({ kind: "error", text: e.message });
        renderHeader();
        break;
    }
  }

  function connect() {
    if (es) es.close();
    setConnection("connecting", false);
    es = new EventSource("/api/events?after=" + state.lastSeq + "&token=" + encodeURIComponent(token));
    es.onopen = function () { setConnection("live", false); };
    es.onerror = function () { setConnection("reconnecting", true); };
    es.onmessage = function (msg) {
      try {
        var e = JSON.parse(msg.data);
        if (e.seq > state.lastSeq) state.lastSeq = e.seq;
        handle(e);
      } catch (err) {
        setConnection("bad event", true);
      }
    };
  }

  function openAgent(id) {
    api("/api/sessions/" + encodeURIComponent(id)).then(function (r) {
      if (!r.ok) throw new Error("not found");
      return r.json();
    }).then(function (data) {
      detailEl.style.display = "block";
      detailPre.textContent = JSON.stringify(data.messages, null, 2);
      detailEl.scrollIntoView({ block: "nearest" });
    }).catch(function () {
      detailEl.style.display = "block";
      detailPre.textContent = "could not load session " + id;
    });
  }

  $("prompt-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var text = promptEl.value.trim();
    if (!text || state.running) return;
    promptEl.value = "";
    api("/api/prompt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: text }) })
      .then(function (r) { if (!r.ok) throw new Error("prompt failed"); })
      .catch(function (err) { appendTranscript({ kind: "error", text: String(err) }); });
  });
  interruptEl.addEventListener("click", function () {
    api("/api/interrupt", { method: "POST" }).catch(function () {});
  });
  promptEl.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      $("prompt-form").requestSubmit();
    }
  });

  api("/api/state").then(function (r) {
    if (!r.ok) throw new Error("state failed");
    return r.json();
  }).then(function (s) {
    state.mainId = s.sessionId;
    state.model = s.model;
    state.cwd = s.cwd;
    state.status = s.status;
    state.running = s.running;
    state.cost = s.costUsd;
    s.agents.forEach(addAgent);
    renderHeader();
  }).catch(function () {}).finally(connect);
})();
</script>
</body>
</html>`;
}

export function startPocServer(
  runtime: PocRuntime,
  options: { port?: number; token?: string } = {},
): Promise<PocServer> {
  const token = options.token ?? randomUUID();
  const server = createServer((req, res) => {
    void handleRequest(req, res, runtime, token);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${address.port}/?token=${encodeURIComponent(token)}`;
      resolve({
        url,
        token,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => {
              done();
            });
          }),
      });
    });
  });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: PocRuntime,
  token: string,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (url.pathname === "/api/health") {
    json(res, 200, { ok: true });
    return;
  }

  if (tokenFrom(req, url) !== token) {
    text(
      res,
      401,
      "missing or invalid token — open the URL printed by `stackpilot serve`",
    );
    return;
  }

  if (
    req.method === "GET" &&
    (url.pathname === "/" || url.pathname === "/index.html")
  ) {
    const html = renderHtml();
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
    });
    res.end(html);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    json(res, 200, runtime.snapshot());
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    const lastId = req.headers["last-event-id"];
    const afterRaw = Array.isArray(lastId) ? lastId[0] : lastId;
    const after = Number(afterRaw ?? url.searchParams.get("after") ?? 0) || 0;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const send = (event: ReturnType<PocRuntime["history"]>[number]): void => {
      if (res.writableEnded) return;
      res.write(`id: ${event.seq}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    for (const event of runtime.history(after)) send(event);
    const unsubscribe = runtime.subscribe(send);
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 15_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/prompt") {
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      json(res, 400, { error: "invalid JSON body" });
      return;
    }
    const prompt =
      typeof body === "object" && body !== null && "text" in body
        ? (body as { text?: unknown }).text
        : undefined;
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      json(res, 400, { error: "text must be a non-empty string" });
      return;
    }
    if (runtime.running) {
      json(res, 409, { error: "a turn is already running" });
      return;
    }
    json(res, 202, { ok: true });
    void runtime.prompt(prompt).catch(() => {
      // The runtime emits an `error` event; the UI renders it. The HTTP
      // response is already sent, so there is nothing else to do.
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/interrupt") {
    runtime.interrupt();
    json(res, 200, { ok: true });
    return;
  }

  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
  if (req.method === "GET" && sessionMatch?.[1]) {
    const messages = runtime.sessionMessages(
      decodeURIComponent(sessionMatch[1]),
    );
    if (!messages) {
      json(res, 404, { error: "session not found" });
      return;
    }
    json(res, 200, messages);
    return;
  }

  json(res, 404, { error: "not found" });
}
