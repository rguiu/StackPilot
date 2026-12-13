import { describe, expect, it } from "vitest";
import {
  auditExitCode,
  auditHarness,
  formatAuditReport,
  type AuditFinding,
  type AuditMetrics,
} from "./audit.js";

const metrics: AuditMetrics = {
  systemChars: 0,
  systemTokensApprox: 0,
  instructionsChars: 0,
  skillsChars: 0,
  ruleLines: 0,
  toolCount: 0,
  toolSchemaChars: 0,
  toolDescriptionChars: 0,
};

const finding = (
  rule: string,
  severity: AuditFinding["severity"],
): AuditFinding => ({
  rule,
  severity,
  title: rule,
  detail: rule,
});

describe("auditHarness", () => {
  it("does not report high findings for a minimal clean prompt", () => {
    const report = auditHarness({
      system: "You are a coding agent.",
      tools: [{ name: "Read", description: "Read a file." }],
    });
    expect(report.findings.filter((f) => f.severity === "high")).toHaveLength(
      0,
    );
    expect(report.metrics.toolCount).toBe(1);
    expect(report.metrics.systemChars).toBeGreaterThan(0);
  });

  it("flags effort boosters", () => {
    const report = auditHarness({
      system: "IMPORTANT: be extra careful on every task.",
      tools: [],
    });
    expect(report.findings.some((f) => f.rule === "boosters")).toBe(true);
  });

  it("flags verification rituals and prescribed delegation", () => {
    const report = auditHarness({
      system: [
        "Double-check your work before replying.",
        "- Use Agent for every research task.",
      ].join("\n"),
      tools: [],
    });
    const rules = report.findings.map((f) => f.rule);
    expect(rules).toContain("verification-rituals");
    expect(rules).toContain("mandatory-delegation");
  });

  it("flags scripted reasoning as high severity", () => {
    const report = auditHarness({
      system: "Think step by step, then answer.",
      tools: [],
    });
    expect(
      report.findings.some(
        (f) => f.rule === "scripted-reasoning" && f.severity === "high",
      ),
    ).toBe(true);
  });

  it("flags overlapping tools", () => {
    const report = auditHarness({
      system: "You are a coding agent.",
      tools: [
        { name: "Edit", description: "Exact string replacement." },
        { name: "Patch", description: "Apply a unified diff." },
      ],
    });
    const overlap = report.findings.find((f) => f.rule === "overlapping-tools");
    expect(overlap?.detail).toContain("Edit + Patch");
  });

  it("flags oversized instructions", () => {
    const report = auditHarness({
      system: "You are a coding agent.",
      instructions: "x".repeat(13_000),
      tools: [],
    });
    const size = report.findings.find((f) => f.rule === "instruction-size");
    expect(size?.severity).toBe("high");
  });

  it("flags an undersized iteration budget", () => {
    const report = auditHarness({
      system: "You are a coding agent.",
      tools: [],
      config: { maxIterations: 10 },
    });
    expect(
      report.findings.find((f) => f.rule === "small-iteration-budget")
        ?.severity,
    ).toBe("medium");
  });
});

describe("formatAuditReport", () => {
  it("renders a header and findings", () => {
    const text = formatAuditReport({
      metrics,
      findings: [finding("boosters", "medium")],
    });
    expect(text).toContain("StackPilot harness audit");
    expect(text).toContain("[MEDIUM] boosters");
  });

  it("reports a clean result", () => {
    const text = formatAuditReport({ metrics, findings: [] });
    expect(text).toContain("No findings");
  });
});

describe("auditExitCode", () => {
  it("fails strict mode on high findings only", () => {
    const high = { metrics, findings: [finding("x", "high")] };
    const medium = { metrics, findings: [finding("x", "medium")] };
    expect(auditExitCode(high, true)).toBe(1);
    expect(auditExitCode(medium, true)).toBe(0);
    expect(auditExitCode(high, false)).toBe(0);
  });
});
