import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearQoderAuthMemCache } from "../auth/oauth.js";
import { clearQoderModelsMemCache } from "../catalog.js";
import { clearCosyVersionMemCache } from "../cosy-version.js";

const stateDir = join(process.env.HOME || "", ".pi", "agent", "qoder");
const modelCache = join(stateDir, "qoder-models-cache.json");
const cosyCache = join(stateDir, "qoder-cosy-version-cache.json");
const originalPats = Object.fromEntries(
  ["QODER_API_KEY", "QODER_PERSONAL_ACCESS_TOKEN", "QODER_PAT"].map((name) => [name, process.env[name]]),
);

beforeEach(() => {
  mkdirSync(stateDir, { recursive: true });
  rmSync(modelCache, { force: true });
  writeFileSync(cosyCache, JSON.stringify({ checkedAt: Date.now() }), "utf8");
  for (const name of Object.keys(originalPats)) delete process.env[name];
  clearQoderModelsMemCache();
  clearCosyVersionMemCache();
  clearQoderAuthMemCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [name, value] of Object.entries(originalPats)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(modelCache, { force: true });
  rmSync(cosyCache, { force: true });
  clearQoderModelsMemCache();
  clearCosyVersionMemCache();
  clearQoderAuthMemCache();
  vi.resetModules();
});

function stubFetch() {
  const fetchMock = vi.fn(async (url: unknown) => {
    expect(String(url)).toContain("/algo/api/v2/model/list");
    return new Response(JSON.stringify({ chat: [{ key: "lite", enable: true, display_name: "Lite" }] }), {
      status: 200,
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function boot() {
  const providers = new Map<string, Record<string, unknown>>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const pi = {
    registerProvider: (id: string, config: Record<string, unknown>) => providers.set(id, config),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerFlag: vi.fn(),
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  };
  const { default: register } = await import("../index.js");
  await register(pi as never as ExtensionAPI);
  return { providers, handlers };
}

function credential() {
  return {
    type: "oauth",
    access: "token",
    refresh: "",
    expires: Date.now() + 3600000,
    userID: "user-a",
    name: "Test User",
    email: "test@example.com",
  };
}

describe("deferred catalog refresh", () => {
  it("does not fetch the catalog while loading the extension", async () => {
    const fetchMock = stubFetch();
    const { providers } = await boot();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(((providers.get("qoder")?.models ?? []) as Array<{ id: string }>).some((m) => m.id === "Auto")).toBe(true);
  });

  it("refreshes the catalog only when refreshModels gets network access", async () => {
    const fetchMock = stubFetch();
    const { providers } = await boot();
    const refresh = providers.get("qoder")?.refreshModels as (ctx: unknown) => Promise<Array<{ id: string }>>;

    await refresh({ allowNetwork: false, credential: credential(), signal: new AbortController().signal });
    expect(fetchMock).not.toHaveBeenCalled();

    const models = await refresh({
      allowNetwork: true,
      credential: credential(),
      signal: new AbortController().signal,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(models.map((model) => model.id)).toEqual(["Lite"]);
  });

  it("leaves TUI session_start to the host refresh", async () => {
    const fetchMock = stubFetch();
    const { handlers } = await boot();
    const getApiKeyForProvider = vi.fn().mockResolvedValue("token");
    for (const handler of handlers.get("session_start") ?? []) {
      await handler(
        { type: "session_start", reason: "startup" },
        { mode: "tui", modelRegistry: { getApiKeyForProvider } },
      );
    }
    expect(getApiKeyForProvider).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
