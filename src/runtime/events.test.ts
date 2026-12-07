import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EventLog } from "./events.js";

const home = mkdtempSync(join(tmpdir(), "sp-events-"));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("EventLog", () => {
  it("assigns monotonic seq, replays after a cursor, and notifies subscribers", () => {
    const log = new EventLog(join(home, "events.jsonl"));
    const seen: number[] = [];
    const unsubscribe = log.subscribe((event) => seen.push(event.seq));

    const a = log.append({
      type: "session.created",
      sessionId: "s1",
      cwd: "/tmp",
      model: "m",
    });
    const b = log.append({
      type: "turn.started",
      sessionId: "s1",
      turnId: "t1",
      text: "hi",
    });

    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);
    expect(seen).toEqual([1, 2]);
    expect(log.after(0)).toHaveLength(2);
    expect(log.after(1).map((e) => e.seq)).toEqual([2]);

    unsubscribe();
    log.append({
      type: "session.status",
      sessionId: "s1",
      status: "idle",
    });
    expect(seen).toEqual([1, 2]);
  });

  it("reloads a log and continues the sequence", () => {
    const path = join(home, "reload.jsonl");
    const first = new EventLog(path);
    first.append({
      type: "session.created",
      sessionId: "s1",
      cwd: "/tmp",
      model: "m",
    });
    first.append({
      type: "turn.started",
      sessionId: "s1",
      turnId: "t1",
      text: "hi",
    });

    const second = new EventLog(path);
    const next = second.append({
      type: "session.status",
      sessionId: "s1",
      status: "idle",
    });
    expect(next.seq).toBe(3);
    expect(second.all()).toHaveLength(3);
  });
});
