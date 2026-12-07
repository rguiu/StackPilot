import { isCancel, select } from "@clack/prompts";
import { reduce } from "../core/reducer.js";
import { SessionStore } from "../session/store.js";
import { formatAge } from "../tui/render.js";
import process from "node:process";

export function openStore(
  cwd: string,
  continue_: boolean,
  resumeId?: string,
): SessionStore {
  if (resumeId) {
    const path = SessionStore.findBySessionId(resumeId, cwd);
    if (!path) {
      console.error(`no session ${resumeId} in this project`);
      process.exit(1);
    }
    const store = SessionStore.open(path);
    const n = reduce(store.all()).messages.length;
    console.error(`resumed ${store.sessionId} (${n} messages)`);
    return store;
  }
  if (continue_) {
    const newest = SessionStore.newestFor(cwd);
    if (newest) {
      const store = SessionStore.open(newest);
      const n = reduce(store.all()).messages.length;
      console.error(`resumed ${store.sessionId} (${n} messages)`);
      return store;
    }
    console.error("no previous session here — starting fresh");
  }
  return SessionStore.create(cwd);
}

export function listSessions(cwd: string, all: boolean): void {
  const summaries = all
    ? SessionStore.allSummaries()
    : SessionStore.summariesFor(cwd);
  if (summaries.length === 0) {
    console.log(all ? "no sessions" : "no sessions in this project");
    return;
  }
  const now = Date.now();
  for (const summary of summaries.slice(0, all ? 50 : 20)) {
    const preview = (summary.preview ?? "(no prompt)").replace(/\s+/g, " ");
    const where = all ? `  ${summary.path}` : "";
    console.log(
      `${summary.id.slice(0, 8)}  ${formatAge(now - summary.mtimeMs).padEnd(10)}  ${preview.slice(0, 70)}${where}`,
    );
  }
}

export async function pickSession(cwd: string): Promise<SessionStore> {
  const summaries = SessionStore.summariesFor(cwd);
  if (summaries.length === 0) {
    console.error("no previous session here — starting fresh");
    return SessionStore.create(cwd);
  }
  if (summaries.length === 1 && summaries[0])
    return SessionStore.open(summaries[0].path);

  const now = Date.now();
  const choice = await select({
    message: "Resume which session?",
    options: summaries.slice(0, 10).map((s) => ({
      value: s.path,
      label: `${s.id.slice(0, 8)} · ${formatAge(now - s.mtimeMs)} · ${(s.preview ?? "(no prompt)").slice(0, 50)}`,
    })),
  });
  if (isCancel(choice)) {
    console.error("cancelled");
    process.exit(0);
  }
  const store = SessionStore.open(choice);
  const n = reduce(store.all()).messages.length;
  console.error(`resumed ${store.sessionId} (${n} messages)`);
  return store;
}
