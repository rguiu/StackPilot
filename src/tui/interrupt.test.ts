import { afterEach, describe, expect, it } from "vitest";
import { InterruptController, ModeController } from "./interrupt.js";

afterEach(() => {
  process.stdin.removeAllListeners("keypress");
});

describe("ModeController", () => {
  it("does not accumulate keypress listeners across prompts", () => {
    const ctl = new ModeController(() => {});
    const before = process.stdin.listenerCount("keypress");

    // One arm/disarm pair per prompt; ten prompts used to trip Node's
    // MaxListenersExceededWarning.
    for (let i = 0; i < 15; i++) {
      ctl.arm();
      ctl.disarm();
    }

    expect(process.stdin.listenerCount("keypress")).toBe(before);
  });

  it("cycles mode on tab only while armed", () => {
    let tabs = 0;
    const ctl = new ModeController(() => {
      tabs++;
    });

    ctl.arm();
    process.stdin.emit("keypress", "\t", { name: "tab" });
    expect(tabs).toBe(1);

    ctl.disarm();
    process.stdin.emit("keypress", "\t", { name: "tab" });
    expect(tabs).toBe(1);

    ctl.dispose();
    expect(process.stdin.listenerCount("keypress")).toBe(0);
  });
});

describe("InterruptController", () => {
  it("aborts on escape only while armed and leaves no listener", () => {
    const ctl = new InterruptController();
    const before = process.stdin.listenerCount("keypress");

    ctl.arm();
    process.stdin.emit("keypress", "\u001b", { name: "escape" });
    expect(ctl.signal.aborted).toBe(true);

    ctl.disarm();
    expect(process.stdin.listenerCount("keypress")).toBe(before);
  });
});
