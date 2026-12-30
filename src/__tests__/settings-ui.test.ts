import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearQoderSettingsCache, readQoderSettings, writeQoderSettings } from "../qoder-settings.js";
import { registerQoderSettingsUi } from "../settings-ui.js";

interface FakeUi {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  notes: Array<{ message: string; level: string | undefined }>;
  handler: (args: string, ctx: ExtensionContext) => Promise<void>;
}

function harness(answers: Array<string | undefined>, options: { hasUI?: boolean } = {}): FakeUi {
  const notes: Array<{ message: string; level: string | undefined }> = [];
  let handler: FakeUi["handler"] = async () => {};
  const pi = {
    registerCommand: (name: string, command: { handler: FakeUi["handler"] }) => {
      expect(name).toBe("qoder-settings");
      handler = command.handler;
    },
  } as unknown as ExtensionAPI;
  const queue = [...answers];
  const ctx = {
    hasUI: options.hasUI ?? true,
    ui: {
      select: async () => queue.shift(),
      input: async () => queue.shift(),
      notify: (message: string, level?: string) => notes.push({ message, level }),
    },
  } as unknown as ExtensionContext;
  return {
    pi,
    ctx,
    notes,
    get handler() {
      return handler;
    },
  } as FakeUi;
}

afterEach(() => {
  clearQoderSettingsCache();
  writeQoderSettings({});
});

describe("registerQoderSettingsUi", () => {
  it("registers the command and applies non-interactive arguments", async () => {
    const apply = vi.fn();
    const fake = harness([]);
    registerQoderSettingsUi(fake.pi, apply);

    await fake.handler("reasoning all", fake.ctx);
    expect(readQoderSettings()).toEqual({ replayReasoning: "all" });
    expect(fake.notes.at(-1)?.message).toContain("Replay prior reasoning: all");
    await fake.handler("context 400000", fake.ctx);
    expect(readQoderSettings().contextWindow).toBe(400000);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("reports invalid or removed arguments without persisting", async () => {
    const apply = vi.fn();
    const fake = harness([]);
    registerQoderSettingsUi(fake.pi, apply);
    for (const args of ["reasoning sometimes", "web off", "debug on"]) {
      await fake.handler(args, fake.ctx);
    }
    expect(readQoderSettings()).toEqual({});
    expect(apply).not.toHaveBeenCalled();
    expect(fake.notes.at(-1)?.level).toBe("warning");
  });

  it("walks the menu: pick reasoning, then Done", async () => {
    const fake = harness(["Replay prior reasoning: none", "all — qodercli behavior, most Credits", "Done"]);
    registerQoderSettingsUi(fake.pi, () => {});
    await fake.handler("", fake.ctx);
    expect(readQoderSettings()).toEqual({ replayReasoning: "all" });
  });

  it("sets a custom context window and validates input", async () => {
    const fake = harness(["Context window: catalog default", "Custom…", "300000", "Done"]);
    registerQoderSettingsUi(fake.pi, () => {});
    await fake.handler("", fake.ctx);
    expect(readQoderSettings()).toEqual({ contextWindow: 300000 });

    const bad = harness(["Context window: catalog default", "Custom…", "lots", "Done"]);
    registerQoderSettingsUi(bad.pi, () => {});
    await bad.handler("", bad.ctx);
    expect(bad.notes.at(-1)?.level).toBe("warning");
  });

  it("resets everything and prints a summary without a UI", async () => {
    writeQoderSettings({ maxOutputTokens: 65536, replayReasoning: "all" });
    const fake = harness(["Reset to defaults", "Done"]);
    registerQoderSettingsUi(fake.pi, () => {});
    await fake.handler("", fake.ctx);
    expect(readQoderSettings()).toEqual({});

    const headless = harness([], { hasUI: false });
    registerQoderSettingsUi(headless.pi, () => {});
    await headless.handler("", headless.ctx);
    expect(headless.notes.at(-1)?.message).toContain("Context window");
  });
});
