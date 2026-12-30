import { readFileSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { contextWindowFromCatalog } from "../catalog.js";
import {
  clearQoderSettingsCache,
  getQoderSettingsPath,
  normalizeQoderSettings,
  readQoderSettings,
  resolveContextWindowOverride,
  resolveMaxOutputTokens,
  resolveReasoningReplay,
  writeQoderSettings,
} from "../qoder-settings.js";
import { applySettingsArguments, describeQoderSettings } from "../settings-ui.js";

beforeEach(() => {
  clearQoderSettingsCache();
  writeQoderSettings({});
});

describe("normalizeQoderSettings", () => {
  it("keeps valid values and drops legacy/unknown fields", () => {
    expect(
      normalizeQoderSettings({
        contextWindow: 400000,
        maxOutputTokens: 65536,
        replayReasoning: "last",
        useMaxContext: true,
        webTools: false,
        debug: true,
        streamIdleTimeoutMs: 60000,
      }),
    ).toEqual({ contextWindow: 400000, maxOutputTokens: 65536, replayReasoning: "last" });
  });

  it("keeps null as the explicit 'catalog default' marker and drops invalid values", () => {
    expect(normalizeQoderSettings({ contextWindow: null })).toEqual({ contextWindow: null });
    expect(
      normalizeQoderSettings({ contextWindow: -1, maxOutputTokens: 999999, replayReasoning: "sometimes" }),
    ).toEqual({});
  });
});

describe("settings file", () => {
  it("round-trips through the qoder state directory and drops legacy keys on save", () => {
    writeFileSync(
      getQoderSettingsPath(),
      JSON.stringify({ maxOutputTokens: 65536, replayReasoning: "all", webTools: false, debug: true }),
      "utf8",
    );
    clearQoderSettingsCache();
    const saved = writeQoderSettings(readQoderSettings());
    expect(saved).toEqual({ maxOutputTokens: 65536, replayReasoning: "all" });
    expect(JSON.parse(readFileSync(getQoderSettingsPath(), "utf8"))).toEqual(saved);
  });

  it("treats a corrupt file as no overrides", () => {
    writeFileSync(getQoderSettingsPath(), "{not json", "utf8");
    clearQoderSettingsCache();
    expect(readQoderSettings()).toEqual({});
  });
});

describe("resolvers", () => {
  it("defaults to qodercli values and reads persisted settings", () => {
    expect(resolveMaxOutputTokens()).toBe(64_000);
    expect(resolveContextWindowOverride()).toBeUndefined();
    expect(resolveReasoningReplay()).toBe("none");
    writeQoderSettings({ maxOutputTokens: 65536, contextWindow: 400000, replayReasoning: "last" });
    expect(resolveMaxOutputTokens()).toBe(65536);
    expect(resolveContextWindowOverride()).toBe(400000);
    expect(resolveReasoningReplay()).toBe("last");
  });

  it("applies the persisted context window on top of a catalog entry, capped to its largest tier", () => {
    const entry = {
      context_config: { "200K": { token_count: 200000, is_default: true }, "1M": { token_count: 1000000 } },
    };
    expect(contextWindowFromCatalog(entry)).toBe(200000);
    writeQoderSettings({ contextWindow: 400000 });
    expect(contextWindowFromCatalog(entry)).toBe(400000);
    writeQoderSettings({ contextWindow: 2000000 });
    expect(contextWindowFromCatalog(entry)).toBe(1000000);
  });
});

describe("applySettingsArguments", () => {
  it("parses the non-interactive forms", () => {
    expect(applySettingsArguments("context 400000", {}).settings).toEqual({ contextWindow: 400000 });
    expect(applySettingsArguments("context default", { contextWindow: 400000 }).settings).toEqual({
      contextWindow: null,
    });
    expect(applySettingsArguments("output 65536", {}).settings).toEqual({ maxOutputTokens: 65536 });
    expect(applySettingsArguments("reasoning all", {}).settings).toEqual({ replayReasoning: "all" });
    expect(applySettingsArguments("reset", { maxOutputTokens: 65536 })).toEqual({
      settings: {},
      message: "Qoder settings reset to defaults.",
    });
  });

  it("clears the output override with 'default'", () => {
    const result = applySettingsArguments("output default", { maxOutputTokens: 65536, replayReasoning: "last" });
    expect(result.settings).toEqual({ replayReasoning: "last" });
  });

  it("rejects invalid or removed switches with usage", () => {
    for (const args of [
      "context nope",
      "output 0",
      "output 999999",
      "reasoning sometimes",
      "web off",
      "debug on",
      "wat",
    ]) {
      const result = applySettingsArguments(args, {});
      expect(result.error, args).toBe(true);
      expect(result.message).toContain("Usage");
      expect(result.settings).toBeUndefined();
    }
  });

  it("shows the effective values", () => {
    const summary = describeQoderSettings({ contextWindow: 400000, maxOutputTokens: 65536, replayReasoning: "last" });
    expect(summary).toContain("Context window: 400000 tokens");
    expect(summary).toContain("Max output tokens: 65536");
    expect(summary).toContain("Replay prior reasoning: last");
    expect(applySettingsArguments("show", {}).message).toContain("Context window: catalog default");
  });
});
