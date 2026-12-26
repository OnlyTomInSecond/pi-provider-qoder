import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEBUG_LOG_MAX_BYTES, debugLog, getQoderDebugLogPath } from "../debug.js";
import { clearQoderSettingsCache, writeQoderSettings } from "../qoder-settings.js";

beforeEach(() => {
  clearQoderSettingsCache();
  writeQoderSettings({});
  rmSync(getQoderDebugLogPath(), { force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearQoderSettingsCache();
  writeQoderSettings({});
  rmSync(getQoderDebugLogPath(), { force: true });
});

describe("debugLog", () => {
  it("is silent and writes nothing unless debug is enabled", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    debugLog("quiet");
    expect(spy).not.toHaveBeenCalled();
    expect(existsSync(getQoderDebugLogPath())).toBe(false);
  });

  it("appends the message and error stack to the log file instead of stderr", () => {
    writeQoderSettings({ debug: true });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("boom");
    debugLog("something failed", error);
    debugLog("note");

    expect(spy).not.toHaveBeenCalled();
    const content = readFileSync(getQoderDebugLogPath(), "utf8");
    expect(content).toContain("[pi-provider-qoder] something failed");
    expect(content).toContain("Error: boom");
    expect(content).toContain("[pi-provider-qoder] note");
  });

  it("trims the oldest entries once the file exceeds its size cap", () => {
    writeQoderSettings({ debug: true });
    const path = getQoderDebugLogPath();
    const padding = "x".repeat(20_000);
    const entries = `${"old entry\n".repeat(Math.ceil(DEBUG_LOG_MAX_BYTES / 10))}${padding}\n`;
    writeFileSync(path, `oldest-first-entry\n${entries}`, "utf8");
    debugLog("newest entry");

    const content = readFileSync(path, "utf8");
    expect(content).not.toContain("oldest-first-entry");
    expect(content).toContain("[pi-provider-qoder] newest entry");
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(DEBUG_LOG_MAX_BYTES);
  });
});
