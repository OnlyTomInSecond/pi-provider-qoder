import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The entrypoint registers both web tools on startup and leaves their active
 * state under pi's own tool controls (not forced back by `/qoder-settings`).
 */

const patEnvNames = ["QODER_API_KEY", "QODER_PERSONAL_ACCESS_TOKEN", "QODER_PAT"] as const;

afterEach(() => {
  for (const name of patEnvNames) delete process.env[name];
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("web tools at startup", () => {
  it("registers both tools and keeps manual deactivation across settings edits", async () => {
    let active = ["read", "bash"];
    const tools = new Set<string>();
    let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
    const pi = {
      registerProvider: vi.fn(),
      registerTool: ({ name }: { name: string }) => tools.add(name),
      registerCommand: (_name: string, def: typeof command) => {
        command = def;
      },
      on: vi.fn(),
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
    };
    const { default: register } = await import("../index.js");
    await register(pi as never);
    expect([...tools]).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));

    await command?.handler("reasoning all", { ui: { notify: () => {} } });
    expect(active).toEqual(["read", "bash"]);
  });
});
