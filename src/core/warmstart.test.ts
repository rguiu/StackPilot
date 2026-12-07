import { describe, expect, it } from "vitest";
import {
  WARM_START_MIN_SHARE,
  deriveWarmStart,
  toolsUsedInTranscript,
} from "./warmstart.js";
import type { ContentBlock } from "../types.js";

function assistant(tools: string[]): string {
  const content: ContentBlock[] = tools.map((name, i) => ({
    type: "tool_use",
    id: `tu_${i}`,
    name,
    input: {},
  }));
  return JSON.stringify({
    type: "assistant",
    uuid: `u${Math.random()}`,
    parentUuid: null,
    message: { role: "assistant", content },
  });
}

function user(text: string): string {
  return JSON.stringify({
    type: "user",
    uuid: `u${Math.random()}`,
    parentUuid: null,
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

const transcript = (tools: string[]) =>
  [user("do it"), assistant(tools)].join("\n");

describe("toolsUsedInTranscript", () => {
  it("collects tool_use names from assistant events only", () => {
    const raw = transcript(["Read", "Bash", "Read"]);
    expect([...toolsUsedInTranscript(raw)]).toEqual(["Read", "Bash"]);
  });

  it("ignores tool names mentioned in user text", () => {
    const raw = [user("please use Bash"), assistant(["Read"])].join("\n");
    expect([...toolsUsedInTranscript(raw)]).toEqual(["Read"]);
  });

  it("survives a half-written final line", () => {
    const raw = transcript(["Read"]) + '\n{"type":"assistant","mess';
    expect([...toolsUsedInTranscript(raw)]).toEqual(["Read"]);
  });
});

describe("deriveWarmStart", () => {
  const available = ["Read", "Grep", "Glob", "Bash", "Write", "Edit", "Agent"];

  it("picks tools used in enough of the sampled sessions", () => {
    // Bash in 2/3, Write in 1/3 -> only Bash clears the 0.5 threshold.
    const files: Record<string, string> = {
      "/s1.jsonl": transcript(["Read", "Bash"]),
      "/s2.jsonl": transcript(["Read", "Bash"]),
      "/s3.jsonl": transcript(["Read", "Write"]),
    };
    const warm = deriveWarmStart({
      cwd: "/repo",
      available,
      alwaysActive: ["Read", "Grep", "Glob"],
      readFile: (p) => files[p] ?? "",
      listSessions: () => [
        { path: "/s1.jsonl" },
        { path: "/s2.jsonl" },
        { path: "/s3.jsonl" },
      ],
    });
    expect(warm).toEqual(["Bash"]);
  });

  it("never returns an always-active tool", () => {
    const files: Record<string, string> = {
      "/s1.jsonl": transcript(["Read", "Grep", "Bash"]),
    };
    const warm = deriveWarmStart({
      cwd: "/repo",
      available,
      alwaysActive: ["Read", "Grep", "Glob"],
      minShare: 0.5,
      readFile: (p) => files[p] ?? "",
      listSessions: () => [{ path: "/s1.jsonl" }],
    });
    expect(warm).toEqual(["Bash"]);
  });

  it("never returns a tool that is not available (disabled by config)", () => {
    const files: Record<string, string> = {
      "/s1.jsonl": transcript(["Bash", "Agent"]),
    };
    const warm = deriveWarmStart({
      cwd: "/repo",
      available: ["Read", "Bash"],
      alwaysActive: ["Read"],
      readFile: (p) => files[p] ?? "",
      listSessions: () => [{ path: "/s1.jsonl" }],
    });
    expect(warm).toEqual(["Bash"]);
  });

  it("samples only the newest N sessions", () => {
    const files: Record<string, string> = {
      "/new.jsonl": transcript(["Bash"]),
      "/old.jsonl": transcript(["Write"]),
    };
    const warm = deriveWarmStart({
      cwd: "/repo",
      available,
      sampleSessions: 1,
      readFile: (p) => files[p] ?? "",
      listSessions: () => [{ path: "/new.jsonl" }, { path: "/old.jsonl" }],
    });
    expect(warm).toEqual(["Bash"]);
  });

  it("returns [] when there is no history", () => {
    expect(
      deriveWarmStart({
        cwd: "/repo",
        available,
        listSessions: () => [],
      }),
    ).toEqual([]);
  });

  it("skips unreadable transcripts without lowering the denominator", () => {
    const files: Record<string, string> = {
      "/ok.jsonl": transcript(["Bash"]),
    };
    const warm = deriveWarmStart({
      cwd: "/repo",
      available,
      readFile: (p) => {
        if (p === "/gone.jsonl") throw new Error("ENOENT");
        return files[p] ?? "";
      },
      listSessions: () => [{ path: "/gone.jsonl" }, { path: "/ok.jsonl" }],
    });
    // 1 of 1 readable session used Bash -> above threshold.
    expect(warm).toEqual(["Bash"]);
  });

  it("defaults the threshold to half the sampled sessions", () => {
    expect(WARM_START_MIN_SHARE).toBe(0.5);
  });
});
