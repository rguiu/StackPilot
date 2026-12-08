import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_AUTO_COMPACT_AT_TOKENS,
  DEFAULT_CACHE_PREWARM_IDLE_MS,
  DEFAULT_COMPACT_SUMMARY_MAX_CHARS,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_SUBAGENT_MAX_ITERATIONS,
  DEFAULT_TOOL_CONTRACTION_ROUNDS,
  loadAppConfig,
  normalizeAnthropicModel,
  resolveBedrockModel,
  resolveConfig,
  saveConfigPatch,
  useBedrock,
} from "./config.js";

const dir = mkdtempSync(join(tmpdir(), "sp-config-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Env with credentials + an isolated config path.
function env(configFile: string): NodeJS.ProcessEnv {
  return {
    ANTHROPIC_API_KEY: "test-key",
    STACKPILOT_CONFIG: join(dir, configFile),
  };
}

describe("resolveConfig OpenAI-compatible selection", () => {
  it("auto-selects Ollama when no Anthropic key is present", () => {
    const cfg = resolveConfig(
      { OLLAMA_BASE_URL: "http://127.0.0.1:8080/v1" },
      {},
      dir,
    );
    expect(cfg.provider).toBe("openai");
    expect(cfg.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(cfg.model).toBe(DEFAULT_OLLAMA_MODEL);
    expect(cfg.apiKey).toBe("");
  });

  it("honors an explicit model and provider", () => {
    const cfg = resolveConfig(
      {
        OLLAMA_BASE_URL: "http://127.0.0.1:8080/v1",
        STACKPILOT_PROVIDER: "ollama",
        STACKPILOT_MODEL: "deepseek-custom",
      },
      {},
      dir,
    );
    expect(cfg.provider).toBe("openai");
    expect(cfg.model).toBe("deepseek-custom");
  });

  it("does not silently switch when Anthropic is forced", () => {
    expect(() =>
      resolveConfig(
        {
          OLLAMA_BASE_URL: "http://127.0.0.1:8080/v1",
          STACKPILOT_PROVIDER: "anthropic",
        },
        {},
        dir,
      ),
    ).toThrow(ConfigError);
  });
});

describe("loadAppConfig", () => {
  it("applies defaults when the file is missing", () => {
    const cfg = loadAppConfig(env("missing.toml"));
    expect(cfg.pricing).toEqual({});
    expect(cfg.enabledTools).toBeNull();
    expect(cfg.autoCompactAtTokens).toBe(DEFAULT_AUTO_COMPACT_AT_TOKENS);
    expect(cfg.confineToWorkspace).toBe(false);
  });

  it("parses confineToWorkspace and rejects non-booleans", () => {
    writeFileSync(join(dir, "confine.toml"), "confineToWorkspace = true\n");
    expect(loadAppConfig(env("confine.toml")).confineToWorkspace).toBe(true);

    writeFileSync(join(dir, "bad.toml"), 'confineToWorkspace = "yes"\n');
    expect(() => loadAppConfig(env("bad.toml"))).toThrow(
      /confineToWorkspace must be a boolean/,
    );
  });

  it("parses pricing, tools, and threshold", () => {
    writeFileSync(
      join(dir, "full.toml"),
      [
        "autoCompactAtTokens = 5000",
        "[tools]",
        'enabled = ["Read", "Grep"]',
        '[pricing."m-1"]',
        "inputPerMTok = 1.5",
        "outputPerMTok = 6.0",
        "cacheInputPerMTok = 0.15",
      ].join("\n"),
    );
    const cfg = loadAppConfig(env("full.toml"));
    expect(cfg.autoCompactAtTokens).toBe(5000);
    expect(cfg.enabledTools).toEqual(["Read", "Grep"]);
    expect(cfg.pricing["m-1"]).toEqual({
      inputPerMTok: 1.5,
      outputPerMTok: 6.0,
      cacheInputPerMTok: 0.15,
    });
  });

  it("fails fast on malformed pricing", () => {
    writeFileSync(
      join(dir, "bad.toml"),
      ['[pricing."m"]', 'inputPerMTok = "one"', "outputPerMTok = 2.0"].join(
        "\n",
      ),
    );
    expect(() => loadAppConfig(env("bad.toml"))).toThrow(ConfigError);
  });

  it("fails fast on invalid TOML", () => {
    writeFileSync(join(dir, "invalid.toml"), "not [ valid");
    expect(() => loadAppConfig(env("invalid.toml"))).toThrow(ConfigError);
  });

  it("rejects a negative threshold", () => {
    writeFileSync(join(dir, "neg.toml"), "autoCompactAtTokens = -1");
    expect(() => loadAppConfig(env("neg.toml"))).toThrow(ConfigError);
  });

  it("defaults cachePrewarmIdleMs to the disabled value", () => {
    const cfg = loadAppConfig(env("missing.toml"));
    expect(cfg.cachePrewarmIdleMs).toBe(DEFAULT_CACHE_PREWARM_IDLE_MS);
  });

  it("parses cachePrewarmIdleMs and rejects negatives", () => {
    writeFileSync(join(dir, "prewarm.toml"), "cachePrewarmIdleMs = 240000\n");
    expect(loadAppConfig(env("prewarm.toml")).cachePrewarmIdleMs).toBe(240000);

    writeFileSync(join(dir, "prewarm-neg.toml"), "cachePrewarmIdleMs = -1\n");
    expect(() => loadAppConfig(env("prewarm-neg.toml"))).toThrow(ConfigError);
  });

  it("defaults maxIterations to 200", () => {
    const cfg = loadAppConfig(env("missing.toml"));
    expect(cfg.maxIterations).toBe(DEFAULT_MAX_ITERATIONS);
  });

  it("defaults subagentMaxIterations to 80", () => {
    const cfg = loadAppConfig(env("missing.toml"));
    expect(cfg.subagentMaxIterations).toBe(DEFAULT_SUBAGENT_MAX_ITERATIONS);
  });

  it("overrides maxIterations and subagentMaxIterations from TOML", () => {
    writeFileSync(
      join(dir, "iters.toml"),
      "maxIterations = 300\nsubagentMaxIterations = 120\n",
    );
    const cfg = loadAppConfig(env("iters.toml"));
    expect(cfg.maxIterations).toBe(300);
    expect(cfg.subagentMaxIterations).toBe(120);
  });

  it("rejects negative maxIterations", () => {
    writeFileSync(join(dir, "max-neg.toml"), "maxIterations = -1");
    expect(() => loadAppConfig(env("max-neg.toml"))).toThrow(ConfigError);
  });

  it("rejects negative subagentMaxIterations", () => {
    writeFileSync(join(dir, "sub-neg.toml"), "subagentMaxIterations = -5");
    expect(() => loadAppConfig(env("sub-neg.toml"))).toThrow(ConfigError);
  });

  it("defaults progressiveTools to true", () => {
    const cfg = loadAppConfig(env("missing.toml"));
    expect(cfg.progressiveTools).toBe(true);
  });

  it("explicit progressiveTools = false still opts out", () => {
    writeFileSync(join(dir, "prog-off.toml"), "progressiveTools = false\n");
    expect(loadAppConfig(env("prog-off.toml")).progressiveTools).toBe(false);
  });

  it("defaults toolContractionRounds and compactSummaryMaxChars", () => {
    const cfg = loadAppConfig(env("missing.toml"));
    expect(cfg.toolContractionRounds).toBe(DEFAULT_TOOL_CONTRACTION_ROUNDS);
    expect(cfg.compactSummaryMaxChars).toBe(DEFAULT_COMPACT_SUMMARY_MAX_CHARS);
  });

  it("parses toolContractionRounds and compactSummaryMaxChars, 0 allowed", () => {
    writeFileSync(
      join(dir, "contraction.toml"),
      "toolContractionRounds = 0\ncompactSummaryMaxChars = 0\n",
    );
    const cfg = loadAppConfig(env("contraction.toml"));
    expect(cfg.toolContractionRounds).toBe(0);
    expect(cfg.compactSummaryMaxChars).toBe(0);
  });

  it("rejects negative toolContractionRounds and compactSummaryMaxChars", () => {
    writeFileSync(join(dir, "tcr-neg.toml"), "toolContractionRounds = -1");
    expect(() => loadAppConfig(env("tcr-neg.toml"))).toThrow(ConfigError);

    writeFileSync(join(dir, "csmc-neg.toml"), "compactSummaryMaxChars = -1");
    expect(() => loadAppConfig(env("csmc-neg.toml"))).toThrow(ConfigError);
  });

  it("accepts cacheTtl of 5m or 1h, rejects other strings", () => {
    writeFileSync(join(dir, "ttl-5m.toml"), 'cacheTtl = "5m"\n');
    expect(loadAppConfig(env("ttl-5m.toml")).transport.cacheTtl).toBe("5m");

    writeFileSync(join(dir, "ttl-1h.toml"), 'cacheTtl = "1h"\n');
    expect(loadAppConfig(env("ttl-1h.toml")).transport.cacheTtl).toBe("1h");

    writeFileSync(join(dir, "ttl-bad.toml"), 'cacheTtl = "1d"\n');
    expect(() => loadAppConfig(env("ttl-bad.toml"))).toThrow(
      /cacheTtl must be/,
    );
  });

  it("defaults code mode to off, read-only allowlist", () => {
    const cm = loadAppConfig(env("missing.toml")).codeMode;
    expect(cm.enabled).toBe(false);
    expect(cm.mode).toBe("off");
    expect(cm.directCallBudget).toBe(3);
    expect(cm.maxScriptMs).toBe(15000);
    expect(cm.maxReturnChars).toBe(12000);
    expect(cm.allow).toEqual(["Read", "Grep", "Glob", "WebFetch"]);
    expect(cm.keepTools).toEqual([]);
    for (const sideEffecting of ["Bash", "Edit", "Write", "Patch"]) {
      expect(cm.allow).not.toContain(sideEffecting);
    }
  });

  it("parses a [codemode] block", () => {
    writeFileSync(
      join(dir, "codemode.toml"),
      [
        "[codemode]",
        "enabled = true",
        'mode = "hard"',
        "direct_call_budget = 0",
        "max_script_ms = 5000",
        "max_return_chars = 100",
        'allow = ["Read"]',
        'keep_tools = ["Edit"]',
      ].join("\n"),
    );
    expect(loadAppConfig(env("codemode.toml")).codeMode).toEqual({
      enabled: true,
      mode: "hard",
      directCallBudget: 0,
      maxScriptMs: 5000,
      maxReturnChars: 100,
      allow: ["Read"],
      keepTools: ["Edit"],
    });
  });

  it("rejects a bad codemode mode and out-of-range numbers", () => {
    writeFileSync(
      join(dir, "cm-mode.toml"),
      ["[codemode]", 'mode = "turbo"'].join("\n"),
    );
    expect(() => loadAppConfig(env("cm-mode.toml"))).toThrow(/mode must be/);

    writeFileSync(
      join(dir, "cm-ms.toml"),
      ["[codemode]", "max_script_ms = 0"].join("\n"),
    );
    expect(() => loadAppConfig(env("cm-ms.toml"))).toThrow(/max_script_ms/);

    writeFileSync(
      join(dir, "cm-budget.toml"),
      ["[codemode]", "direct_call_budget = -1"].join("\n"),
    );
    expect(() => loadAppConfig(env("cm-budget.toml"))).toThrow(
      /direct_call_budget/,
    );

    writeFileSync(
      join(dir, "cm-allow.toml"),
      ["[codemode]", "allow = [1, 2]"].join("\n"),
    );
    expect(() => loadAppConfig(env("cm-allow.toml"))).toThrow(/allow/);
  });
});

describe("saveConfigPatch", () => {
  it("merges into an existing file without dropping other sections", () => {
    const file = join(dir, "merge.toml");
    writeFileSync(
      file,
      ['[pricing."m-1"]', "inputPerMTok = 1.0", "outputPerMTok = 5.0"].join(
        "\n",
      ),
    );
    const e = { ...env("merge.toml") };
    saveConfigPatch({ enabledTools: ["Read"] }, e);
    saveConfigPatch({ autoCompactAtTokens: 9000 }, e);

    const cfg = loadAppConfig(e);
    expect(cfg.enabledTools).toEqual(["Read"]);
    expect(cfg.autoCompactAtTokens).toBe(9000);
    expect(cfg.pricing["m-1"]?.inputPerMTok).toBe(1.0); // preserved
  });

  it("creates the file and parent directory when missing", () => {
    const e = {
      ANTHROPIC_API_KEY: "k",
      STACKPILOT_CONFIG: join(dir, "deep/new.toml"),
    };
    const path = saveConfigPatch({ enabledTools: [] }, e);
    expect(readFileSync(path, "utf8")).toContain("enabled");
    expect(loadAppConfig(e).enabledTools).toEqual([]);
  });
});

describe("Bedrock config", () => {
  it("useBedrock reads the CLAUDE_CODE_USE_BEDROCK switch", () => {
    expect(useBedrock({ CLAUDE_CODE_USE_BEDROCK: "1" })).toBe(true);
    expect(useBedrock({ CLAUDE_CODE_USE_BEDROCK: "true" })).toBe(true);
    expect(useBedrock({ CLAUDE_CODE_USE_BEDROCK: "0" })).toBe(false);
    expect(useBedrock({ CLAUDE_CODE_USE_BEDROCK: "false" })).toBe(false);
    expect(useBedrock({ CLAUDE_CODE_USE_BEDROCK: "" })).toBe(false);
    expect(useBedrock({})).toBe(false);
  });

  it("resolveBedrockModel maps names to inference-profile ids by family", () => {
    const env = {
      ANTHROPIC_DEFAULT_HAIKU_MODEL:
        "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "eu.anthropic.claude-opus-4-1-v1:0",
    };
    // Bare aliases.
    expect(resolveBedrockModel("haiku", env)).toBe(
      "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
    );
    expect(resolveBedrockModel("opus", env)).toBe(
      "eu.anthropic.claude-opus-4-1-v1:0",
    );
    // Anthropic-style names (e.g. the DEFAULT_MODEL fallback) match by family —
    // this is the aap-run case that produced a 400 before the fix.
    expect(resolveBedrockModel("claude-haiku-4-5", env)).toBe(
      "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
    );
    // A real Bedrock id / ARN passes through unchanged.
    expect(resolveBedrockModel("eu.anthropic.claude-x-v1:0", env)).toBe(
      "eu.anthropic.claude-x-v1:0",
    );
    expect(
      resolveBedrockModel("arn:aws:bedrock:eu-west-1::foundation-model/x", env),
    ).toBe("arn:aws:bedrock:eu-west-1::foundation-model/x");
    // No family match, no Bedrock id → fall back to the Haiku id, never a
    // bare Anthropic alias (which Bedrock rejects).
    expect(resolveBedrockModel("mystery-model", env)).toBe(
      "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
    );
  });

  // Pass an isolated home (no ~/.claude/settings.json) so these stay hermetic
  // regardless of the machine's real Claude Code config.
  const noHome = "/nonexistent-home";

  it("resolveConfig uses the Bedrock base URL, no API key required", () => {
    const cfg = resolveConfig(
      {
        CLAUDE_CODE_USE_BEDROCK: "1",
        ANTHROPIC_BEDROCK_BASE_URL: "http://127.0.0.1:8080",
        AWS_REGION: "eu-west-1",
        ANTHROPIC_MODEL: "haiku",
        ANTHROPIC_DEFAULT_HAIKU_MODEL:
          "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
      },
      {},
      noHome,
    );
    expect(cfg.provider).toBe("bedrock");
    expect(cfg.baseUrl).toBe("http://127.0.0.1:8080");
    expect(cfg.model).toBe("eu.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect(cfg.region).toBe("eu-west-1");
    expect(cfg.apiKey).toBe("");
  });

  it("resolveConfig falls back to the AWS host when no proxy URL is set", () => {
    const cfg = resolveConfig(
      { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
      {},
      noHome,
    );
    expect(cfg.baseUrl).toBe("https://bedrock-runtime.us-east-1.amazonaws.com");
  });

  it("still requires an API key in direct-Anthropic mode", () => {
    expect(() => resolveConfig({}, {}, noHome)).toThrow(ConfigError);
  });

  it("direct-Anthropic mode sets provider anthropic", () => {
    const cfg = resolveConfig({ ANTHROPIC_API_KEY: "k" }, {}, noHome);
    expect(cfg.provider).toBe("anthropic");
    expect(cfg.baseUrl).toBe("https://api.anthropic.com");
  });

  it("resolveConfig expands bare alias in direct-Anthropic path", () => {
    const cfg = resolveConfig(
      { ANTHROPIC_API_KEY: "k", ANTHROPIC_MODEL: "haiku" },
      {},
      noHome,
    );
    expect(cfg.provider).toBe("anthropic");
    expect(cfg.model).toBe("claude-haiku-4-5");
  });

  it("normalizeAnthropicModel expands bare family aliases", () => {
    expect(normalizeAnthropicModel("haiku")).toBe("claude-haiku-4-5");
    expect(normalizeAnthropicModel("Haiku")).toBe("claude-haiku-4-5");
    expect(normalizeAnthropicModel("sonnet")).toBe("claude-sonnet-4-5");
    expect(normalizeAnthropicModel("opus")).toBe("claude-opus-4-5");
  });

  it("normalizeAnthropicModel passes full model IDs through", () => {
    expect(normalizeAnthropicModel("claude-haiku-4-5")).toBe(
      "claude-haiku-4-5",
    );
    expect(normalizeAnthropicModel("claude-sonnet-4-5-20250929")).toBe(
      "claude-sonnet-4-5-20250929",
    );
    expect(normalizeAnthropicModel("claude-opus-4-5-20251101")).toBe(
      "claude-opus-4-5-20251101",
    );
  });

  it("normalizeAnthropicModel passes unknown models through unchanged", () => {
    expect(normalizeAnthropicModel("some-custom-model")).toBe(
      "some-custom-model",
    );
    expect(normalizeAnthropicModel("")).toBe("");
  });

  it("reads the Bedrock env from ~/.claude/settings.json when shell vars are unset", () => {
    // The exact failure the user hit: interactive shell has none of the
    // ANTHROPIC_* vars, but settings.json does. Effective env must pick them up.
    const settingsHome = mkdtempSync(join(tmpdir(), "sp-settings-"));
    mkdirSync(join(settingsHome, ".claude"), { recursive: true });
    writeFileSync(
      join(settingsHome, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          CLAUDE_CODE_USE_BEDROCK: "1",
          AWS_REGION: "eu-west-1",
          ANTHROPIC_MODEL: "opus",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "eu.anthropic.claude-opus-4-8",
        },
      }),
    );
    // Empty process env — everything comes from settings.json.
    const cfg = resolveConfig({}, {}, settingsHome);
    expect(cfg.provider).toBe("bedrock");
    expect(cfg.model).toBe("eu.anthropic.claude-opus-4-8");
    expect(cfg.region).toBe("eu-west-1");
    rmSync(settingsHome, { recursive: true, force: true });
  });
});
