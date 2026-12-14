import { describe, expect, it } from "vitest";
import { editTool } from "./fs.js";
import { patchTool } from "./patch.js";
import { globTool, grepTool } from "./search.js";
import { createSearchFilesTool, createSearchMemoryTool } from "./memory.js";
import { searchHistoryTool } from "./history.js";

const db = {} as never;

describe("tool descriptions", () => {
  it("disambiguates Edit and Patch", () => {
    expect(editTool.description).toContain("Patch");
    expect(patchTool.description).toContain("Edit");
  });

  it("points shell-equivalent searches at the dedicated tools", () => {
    expect(grepTool.description.toLowerCase()).toContain("shelling out");
    expect(globTool.description.toLowerCase()).toContain("shelling out");
  });

  it("disambiguates the session search tools", () => {
    expect(createSearchMemoryTool(db).description).toContain("SearchHistory");
    expect(createSearchMemoryTool(db).description).toContain("SearchFiles");
    expect(createSearchFilesTool(db).description).toContain("SearchMemory");
    expect(searchHistoryTool.description).toContain("SearchMemory");
  });
});
