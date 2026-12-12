import { afterEach, describe, expect, it, vi } from "vitest";
import { clearQoderSettingsCache, readQoderSettings, writeQoderSettings } from "../qoder-settings.js";

/**
 * The entrypoint must register the web tools by default, gate them on the
 * `/qoder-settings` switch, and turn a live edit into an active-set change.
 */

const patEnvNames = ["QODER_API_KEY", "QODER_PERSONAL_ACCESS_TOKEN", "QODER_PAT"] as const;

afterEach(() => {
  for (const name of [...patEnvNames, "QODER_WEB_TOOLS"]) delete process.env[name];
  clearQoderSettingsCache();
  writeQoderSettings({});
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** A pi stand-in: records tools, commands and the active tool set. */
function harness(active: string[] = ["read", "bash"]) {
  let activeTools = [...active];
  const tools = new Set<string>();
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  const pi = {
    registerProvider: vi.fn(),
    registerTool: ({ name }: { name: string }) => tools.add(name),
    registerCommand: (_name: string, definition: typeof command) => {
      command = definition;
    },
    on: vi.fn(),
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => {
      activeTools = [...names];
    },
  };
  return {
    pi,
    tools,
    get active() {
      return activeTools;
    },
    /** The scripted `/qoder-settings` UI answers the menu needs. */
    ctx: { hasUI: true, ui: { select: async () => undefined, input: async () => undefined, notify: () => {} } },
    get command() {
      return command;
    },
  };
}

async function boot(fake: ReturnType<typeof harness>) {
  const { default: register } = await import("../index.js");
  await register(fake.pi as never);
}

describe("web tools at startup", () => {
  it("registers both tools", async () => {
    const fake = harness();
    await boot(fake);
    expect([...fake.tools]).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
  });

  it("registers neither when the setting is off", async () => {
    writeQoderSettings({ webTools: false });
    const fake = harness();
    await boot(fake);
    expect(fake.tools.size).toBe(0);
  });

  it("honors QODER_WEB_TOOLS=0 over a default-enabled setting", async () => {
    process.env.QODER_WEB_TOOLS = "0";
    const fake = harness();
    await boot(fake);
    expect(fake.tools.size).toBe(0);
  });
});

describe("toggling from /qoder-settings", () => {
  it("deactivates the tools when switched off and reactivates them when switched on", async () => {
    const fake = harness(["read", "bash", "web_search", "web_fetch"]);
    await boot(fake);
    expect(fake.command).toBeDefined();

    // `web off` persists, then the settings apply hook deactivates them.
    await fake.command?.handler("web off", fake.ctx);
    expect(readQoderSettings().webTools).toBe(false);
    expect(fake.active).toEqual(["read", "bash"]);

    await fake.command?.handler("web on", fake.ctx);
    expect(readQoderSettings().webTools).toBe(true);
    expect(fake.active).toEqual(["read", "bash", "web_search", "web_fetch"]);
  });

  it("does not add the tools back when the user had them disabled manually", async () => {
    const fake = harness(["read", "bash"]);
    await boot(fake);
    // Already on and not active: another setting edit must not force them active.
    await fake.command?.handler("debug on", fake.ctx);
    expect(fake.active).toEqual(["read", "bash"]);
  });
});
