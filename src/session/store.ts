// Session persistence: append-only JSONL, one file per session, laid out like
// Claude Code's (~/.stackpilot/projects/<cwd-slug>/<session-uuid>.jsonl).
// All I/O lives here; tree logic is in core/reducer.ts (pure).

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import {
  assertWritable,
  parseEventLines,
  type SessionEvent,
} from "./events.js";
import { acquireSessionLock } from "./lock.js";
import { firstTextBlock } from "../util/message.js";

export function projectSlug(cwd: string): string {
  return cwd.replace(/[/.]/g, "-");
}

export function projectsDir(home: string = homedir()): string {
  return join(home, ".stackpilot", "projects");
}

export interface SessionSummary {
  path: string;
  id: string;
  mtimeMs: number;
  preview: string | null;
}

// First user prompt text in a session (Claude transcripts use both string
// and block-array content; tool_result-only user events are skipped).
export function firstUserText(events: readonly SessionEvent[]): string | null {
  for (const e of events) {
    if (e.type !== "user" || !e.message) continue;
    const text = firstTextBlock(e.message.content);
    if (text) return text;
  }
  return null;
}

function summariesIn(dir: string): SessionSummary[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: SessionSummary[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    // Runtime/event sidecars share the project directory; they are not
    // conversation sessions and must not appear in pickers or `ls`.
    if (entry.endsWith(".runtime.jsonl") || entry.endsWith(".events.jsonl")) {
      continue;
    }
    const path = join(dir, entry);
    let mtimeMs: number;
    let events: SessionEvent[];
    try {
      mtimeMs = statSync(path).mtimeMs;
      events = parseEventLines(readFileSync(path, "utf8"));
    } catch {
      continue; // unreadable session file — skip, don't crash the picker
    }
    out.push({
      path,
      id: basename(entry, ".jsonl"),
      mtimeMs,
      preview: firstUserText(events),
    });
  }
  return out;
}

export class SessionStore {
  readonly sessionId: string;
  readonly path: string;
  private events: SessionEvent[];
  private writing = false;
  private readonly releaseLock: () => void;

  private constructor(
    path: string,
    sessionId: string,
    events: SessionEvent[],
    releaseLock: () => void,
  ) {
    this.path = path;
    this.sessionId = sessionId;
    this.events = events;
    this.releaseLock = releaseLock;
  }

  static create(cwd: string, home?: string): SessionStore {
    const id = randomUUID();
    const dir = join(projectsDir(home), projectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    return new SessionStore(path, id, [], acquireSessionLock(path));
  }

  static open(path: string): SessionStore {
    const release = acquireSessionLock(path);
    try {
      const events = parseEventLines(readFileSync(path, "utf8"));
      return new SessionStore(path, basename(path, ".jsonl"), events, release);
    } catch (err) {
      release();
      throw err;
    }
  }

  // Release the single-writer lock. Optional: process exit also releases it.
  close(): void {
    this.releaseLock();
  }

  // Newest session file for a cwd, or null.
  static newestFor(cwd: string, home?: string): string | null {
    const newest = SessionStore.summariesFor(cwd, home)[0];
    return newest?.path ?? null;
  }

  // All sessions for a cwd, newest first, with a preview of the first user
  // prompt (for resume pickers).
  static summariesFor(cwd: string, home?: string): SessionSummary[] {
    return summariesIn(join(projectsDir(home), projectSlug(cwd))).sort(
      (a, b) => b.mtimeMs - a.mtimeMs,
    );
  }

  // All sessions across every project on this machine, newest first.
  static allSummaries(home?: string): SessionSummary[] {
    const root = projectsDir(home);
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: SessionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      out.push(...summariesIn(join(root, entry.name)));
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  // Find a session id in the current project (resume by id).
  static findBySessionId(
    id: string,
    cwd: string,
    home?: string,
  ): string | null {
    return (
      SessionStore.summariesFor(cwd, home).find((s) => s.id === id)?.path ??
      null
    );
  }

  all(): readonly SessionEvent[] {
    return this.events;
  }

  // Append is the only mutation. parentUuid is explicit — passing it wrong
  // corrupts the tree, so no defaults. Returns the stored event (with uuid).
  append(event: {
    type: string;
    parentUuid: string | null;
    message?: SessionEvent["message"];
    isCompactSummary?: boolean;
    meta?: Record<string, unknown>;
  }): SessionEvent {
    if (this.writing) {
      throw new Error(
        "concurrent append to session store — events must be serialized",
      );
    }
    this.writing = true;
    try {
      const full: SessionEvent = {
        ...event,
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
      };
      assertWritable(full);
      appendFileSync(this.path, JSON.stringify(full) + "\n", "utf8");
      this.events.push(full);
      return full;
    } finally {
      this.writing = false;
    }
  }
}
