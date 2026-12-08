import { describe, expect, it } from "vitest";
import { parseArgs, versionString } from "./main.js";

describe("parseArgs", () => {
  it("defaults to an interactive, non-version run", () => {
    const a = parseArgs([]);
    expect(a).toEqual({
      continue_: false,
      yolo: false,
      json: false,
      version: false,
    });
  });

  it("parses -p / --print with a value", () => {
    expect(parseArgs(["-p", "hello"]).prompt).toBe("hello");
    expect(parseArgs(["--print", "hi there"]).prompt).toBe("hi there");
  });

  it("parses -v and --version", () => {
    expect(parseArgs(["-v"]).version).toBe(true);
    expect(parseArgs(["--version"]).version).toBe(true);
  });

  it("parses flags and --tools list", () => {
    const a = parseArgs(["--yolo", "--json", "--tools", "Read, Bash ,Grep"]);
    expect(a.yolo).toBe(true);
    expect(a.json).toBe(true);
    expect(a.tools).toEqual(["Read", "Bash", "Grep"]);
  });

  it("parses the serve command and port", () => {
    const a = parseArgs(["serve", "--port", "4321"]);
    expect(a.command).toBe("serve");
    expect(a.port).toBe(4321);
    expect(a.prompt).toBeUndefined();
  });

  it("parses ls, --all, and --resume", () => {
    expect(parseArgs(["ls"]).command).toBe("ls");
    expect(parseArgs(["ls", "--all"]).all).toBe(true);
    expect(parseArgs(["--resume", "abc123"]).resume).toBe("abc123");
    expect(parseArgs(["serve", "--demo"]).demo).toBe(true);
  });
});

describe("versionString", () => {
  it("reports the package version (with a commit when in a git checkout)", () => {
    const v = versionString();
    expect(v).toMatch(/^stackpilot \d+\.\d+\.\d+( \([0-9a-f]{7,}\))?$/);
  });
});
