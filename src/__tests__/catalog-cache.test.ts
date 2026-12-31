import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearQoderModelsMemCache,
  getCachedModelConfig,
  getCachedModels,
  isCacheStale,
  updateQoderModelsCache,
} from "../catalog.js";
import { clearCosyVersionMemCache } from "../cosy-version.js";
import { loadLiveFixture, responseFromFixture } from "./live-fixture.js";

function testHome(): string {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

const CACHE_PATHS = {
  global: join(testHome(), ".pi", "agent", "qoder", "qoder-models-cache.json"),
  cn: join(testHome(), ".pi", "agent", "qoder", "qoder-cn-models-cache.json"),
};
let originalCaches: Record<keyof typeof CACHE_PATHS, string | undefined>;

// Throttle the dynamic COSY-version refresh: these tests stub global fetch for
// the catalog and must not spend it on the (daily) releases check.
const COSY_CACHE_PATH = join(testHome(), ".pi", "agent", "qoder", "qoder-cosy-version-cache.json");

beforeEach(() => {
  clearQoderModelsMemCache();
  originalCaches = {
    global: existsSync(CACHE_PATHS.global) ? readFileSync(CACHE_PATHS.global, "utf8") : undefined,
    cn: existsSync(CACHE_PATHS.cn) ? readFileSync(CACHE_PATHS.cn, "utf8") : undefined,
  };
  for (const path of Object.values(CACHE_PATHS)) rmSync(path, { force: true });
  writeFileSync(COSY_CACHE_PATH, JSON.stringify({ checkedAt: Date.now() }));
  clearCosyVersionMemCache();
  clearQoderModelsMemCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(COSY_CACHE_PATH, { force: true });
  clearCosyVersionMemCache();
  for (const region of Object.keys(CACHE_PATHS) as Array<keyof typeof CACHE_PATHS>) {
    const path = CACHE_PATHS[region];
    const original = originalCaches[region];
    if (original === undefined) rmSync(path, { force: true });
    else writeFileSync(path, original, "utf8");
  }
  clearQoderModelsMemCache();
});

describe("Qoder model cache", () => {
  it("refreshes the COSY version before signing the catalog request", async () => {
    const cosyCachePath = join(testHome(), ".pi", "agent", "qoder", "qoder-cosy-version-cache.json");
    rmSync(cosyCachePath, { force: true });
    clearCosyVersionMemCache();

    const calls: string[] = [];
    let catalogHeaders: Record<string, string> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        if (String(url).includes("repo.qoder.com")) {
          calls.push("releases");
          return new Response(JSON.stringify([{ tag_name: "1.1.99", draft: false, prerelease: false }]), {
            status: 200,
          });
        }
        calls.push("catalog");
        catalogHeaders = init?.headers;
        return new Response(JSON.stringify({ chat: [{ key: "lite", enable: true, display_name: "Lite" }] }), {
          status: 200,
        });
      }),
    );

    try {
      await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

      // The catalog request must be signed with the version the refresh
      // just fetched (1.1.99, ahead of the bundled fallback), not the
      // stale identity; otherwise the gateway returns the reduced list.
      expect(calls).toEqual(["releases", "catalog"]);
      expect(catalogHeaders?.["Cosy-Version"]).toBe("1.1.99");
      expect(getCachedModels("global").map((model) => model.id)).toEqual(["Lite"]);
    } finally {
      rmSync(cosyCachePath, { force: true });
      clearCosyVersionMemCache();
    }
  });

  it.each([
    ["global", ["Lite", "GLM5.2"]],
    ["cn", ["Qwen3.7Plus"]],
  ] as const)("maps the %s recorded-format catalog to friendly picker ids", async (region, expectedIds) => {
    const interaction = loadLiveFixture(region).interactions.modelList;
    // URL-aware: updateQoderModelsCache first refreshes the COSY version
    // from repo.qoder.com; that call must not consume the catalog fixture.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) =>
        String(url).includes("repo.qoder.com") ? new Response("[]", { status: 200 }) : responseFromFixture(interaction),
      ),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", region);

    const cache = JSON.parse(readFileSync(CACHE_PATHS[region], "utf8"));
    expect(cache.models.map((model: { id: string }) => model.id)).toEqual(expectedIds);
    const catalog = interaction.response.body as { chat: Array<{ key: string; display_name: string }> };
    for (const entry of catalog.chat) {
      const friendlyId = entry.display_name.replace(/\s+/g, "");
      expect(cache.configs[friendlyId]?.key).toBe(entry.key);
      expect(cache.configs[entry.key]).toBeUndefined();
      expect(getCachedModelConfig(friendlyId, region)?.key).toBe(entry.key);
      expect(getCachedModelConfig(entry.key, region)).toBeNull();
    }
  });

  it("treats a cache fetched for another account as stale", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ chat: [{ key: "lite", enable: true, display_name: "Lite" }] }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-a", "A", "a@example.com", "global");

    expect(isCacheStale("global", "user-a")).toBe(false);
    expect(isCacheStale("global", "user-b")).toBe(true);
    // Without a userID the check keeps its legacy TTL-only behaviour.
    expect(isCacheStale("global")).toBe(false);
    expect(JSON.parse(readFileSync(CACHE_PATHS.global, "utf8")).userID).toBe("user-a");
  });

  it("coalesces concurrent refreshes for the same account", async () => {
    const resolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => resolvers.push(resolve)));
    vi.stubGlobal("fetch", fetchMock);

    const p1 = updateQoderModelsCache("token-a", "user-a", "A", "a@example.com", "global");
    const p2 = updateQoderModelsCache("token-a", "user-a", "A", "a@example.com", "global");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const body = JSON.stringify({ chat: [{ key: "lite", enable: true, display_name: "Lite" }] });
    for (const resolve of resolvers) resolve(new Response(body, { status: 200 }));
    await Promise.all([p1, p2]);
  });

  it("does not coalesce refreshes for different accounts", async () => {
    const resolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => resolvers.push(resolve)));
    vi.stubGlobal("fetch", fetchMock);

    const p1 = updateQoderModelsCache("token-a", "user-a", "A", "a@example.com", "global");
    const p2 = updateQoderModelsCache("token-b", "user-b", "B", "b@example.com", "global");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const body = JSON.stringify({ chat: [{ key: "lite", enable: true, display_name: "Lite" }] });
    for (const resolve of resolvers) resolve(new Response(body, { status: 200 }));
    await Promise.all([p1, p2]);
  });

  it("does not register raw live-catalog keys as public model ids", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              { key: "lite", enable: true, display_name: "Lite" },
              { key: "qfmodel", enable: true, display_name: "Qwen3.8-Flash" },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    expect(getCachedModels("global").map((model) => model.id)).toEqual(["Lite", "Qwen3.8-Flash"]);
    expect(getCachedModelConfig("Lite", "global")?.key).toBe("lite");
    expect(getCachedModelConfig("Qwen3.8-Flash", "global")?.key).toBe("qfmodel");
    expect(getCachedModelConfig("lite", "global")).toBeNull();
    expect(getCachedModelConfig("qfmodel", "global")).toBeNull();
  });

  it("prefers the assistant bucket over chat like qodercli's default scene", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [{ key: "lite", enable: true, display_name: "Lite" }],
            assistant: [
              { key: "lite", enable: true, display_name: "Lite" },
              { key: "xmodel", enable: true, display_name: "MiMo-V2.6-Pro" },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    expect(getCachedModels("global").map((model) => model.id)).toEqual(["Lite", "MiMo-V2.6-Pro"]);
    expect(getCachedModelConfig("MiMo-V2.6-Pro", "global")?.key).toBe("xmodel");
  });

  it("keeps the first entry when two display names collapse to one pi id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              { key: "gm51model", enable: true, display_name: "GLM 5.2" },
              { key: "gm52model", enable: true, display_name: "GLM5.2" },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    // Both names strip to "GLM5.2"; the picker must not show a duplicate and
    // the upstream key must resolve deterministically.
    expect(getCachedModels("global").map((model) => model.id)).toEqual(["GLM5.2"]);
    expect(getCachedModelConfig("GLM5.2", "global")?.key).toBe("gm51model");
  });

  it("omits catalog entries without a friendly display name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              { key: "q37fmodel", enable: true },
              { key: "qfmodel", enable: true, display_name: "Qwen3.8-Flash" },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    expect(getCachedModels("global").map((model) => model.id)).toEqual(["Qwen3.8-Flash"]);
    expect(getCachedModelConfig("q37fmodel", "global")).toBeNull();
  });

  it("keeps only enabled service models without adding auto as a fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              { key: "auto", enable: false, display_name: "Auto" },
              { key: "ultimate", enable: true, display_name: "Ultimate", is_reasoning: true },
              { key: "lite", enable: true, display_name: "Lite" },
              { key: "performance", enable: false, display_name: "Performance" },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    const cache = JSON.parse(readFileSync(CACHE_PATHS.global, "utf8"));
    expect(cache.models.map((model: { id: string }) => model.id)).toEqual(["Ultimate", "Lite"]);
    expect(cache.models.some((model: { id: string }) => model.id === "auto")).toBe(false);
  });

  it("keeps the Cantus model returned by the current catalog", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ chat: [{ key: "cmodel", enable: true, display_name: "Cantus" }] }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    const cache = JSON.parse(readFileSync(CACHE_PATHS.global, "utf8"));
    expect(cache.models.map((model: { id: string }) => model.id)).toEqual(["Cantus"]);
  });

  it("filters auto from a legacy fallback cache when the service did not enable it", () => {
    writeFileSync(
      CACHE_PATHS.global,
      JSON.stringify({
        updatedAt: Date.now(),
        models: [{ id: "auto" }, { id: "ultimate" }],
        configs: { ultimate: { key: "ultimate", enable: true } },
      }),
      "utf8",
    );
    clearQoderModelsMemCache();

    expect(getCachedModels("global").map((model) => model.id)).toEqual(["Ultimate"]);
  });

  it("keeps Auto when the service explicitly enables it (display-keyed configs)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              { key: "auto", enable: true, display_name: "Auto" },
              { key: "lite", enable: true, display_name: "Lite" },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    expect(getCachedModels("global").map((model) => model.id)).toEqual(["Auto", "Lite"]);
  });

  it("uses the advertised max_input_tokens when the catalog omits context_config", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [{ key: "lite", enable: true, display_name: "Lite", max_input_tokens: 180000 }],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    const cache = JSON.parse(readFileSync(CACHE_PATHS.global, "utf8"));
    expect(cache.models[0].contextWindow).toBe(180000);
  });

  it("records the catalog's default context tier, not the largest one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              {
                key: "gm51model",
                enable: true,
                display_name: "GLM 5.2",
                context_config: {
                  "200K": { token_count: 200000, is_default: true },
                  "400K": { token_count: 400000 },
                  "1M": { token_count: 1000000 },
                },
              },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    const cache = JSON.parse(readFileSync(CACHE_PATHS.global, "utf8"));
    expect(cache.models[0].contextWindow).toBe(200000);
  });

  it("leaves the published is_default tier untouched for the gateway", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              {
                key: "gm51model",
                enable: true,
                display_name: "GLM 5.2",
                context_config: {
                  small: { token_count: 200000, is_default: true },
                  large: { token_count: 400000, is_default: false },
                },
              },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    // The request builder forwards model_config verbatim, so rewriting
    // is_default here would opt every request into the 400K tier.
    const config = getCachedModelConfig("GLM5.2", "global");
    expect(config?.context_config?.small?.is_default).toBe(true);
    expect(config?.context_config?.large?.is_default).toBe(false);
  });

  it("recomputes the money knobs for a cache written by an older release", async () => {
    writeFileSync(
      CACHE_PATHS.global,
      JSON.stringify({
        updatedAt: Date.now(),
        userID: "user-id",
        models: [{ id: "GLM-5.4", name: "GLM-5.4", contextWindow: 1000000, maxTokens: 131072 }],
        configs: {
          "GLM-5.4": {
            key: "gmodel_latest",
            enable: true,
            display_name: "GLM-5.4",
            context_config: {
              "200K": { token_count: 200000, is_default: true },
              "1M": { token_count: 1000000 },
            },
          },
        },
      }),
      "utf8",
    );
    clearQoderModelsMemCache();

    const model = getCachedModels("global")[0];
    expect(model.contextWindow).toBe(200000);
    expect(model.maxTokens).toBe(64_000);
  });

  it("exposes the catalog price_factor as model metadata", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [
              { key: "cmodel", enable: true, display_name: "Cantus", price_factor: 3.2 },
              { key: "lite", enable: true, display_name: "Lite", price_factor: 0 },
              { key: "qfmodel", enable: true, display_name: "Qwen3.8-Flash" },
            ],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");

    const cache = JSON.parse(readFileSync(CACHE_PATHS.global, "utf8"));
    const byId: Record<string, { priceFactor?: number }> = Object.fromEntries(
      cache.models.map((model: { id: string }) => [model.id, model]),
    );
    expect(byId.Cantus.priceFactor).toBe(3.2);
    // 0 is a real multiplier, not a missing value.
    expect(byId.Lite.priceFactor).toBe(0);
    // Absent when the catalog does not report it (undefined is dropped by JSON).
    expect("priceFactor" in byId["Qwen3.8-Flash"]).toBe(false);
  });

  it("serves getCachedModelConfig from memory after the cache file is removed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            chat: [{ key: "lite", enable: true, display_name: "Lite" }],
          }),
      }),
    );

    await updateQoderModelsCache("access-token", "user-id", "Test User", "test@example.com", "global");
    expect(getCachedModelConfig("Lite", "global")?.key).toBe("lite");

    // Hot-path mem cache must keep serving without touching disk again.
    rmSync(CACHE_PATHS.global, { force: true });
    expect(existsSync(CACHE_PATHS.global)).toBe(false);
    expect(getCachedModelConfig("Lite", "global")?.key).toBe("lite");
    expect(getCachedModels("global").map((m) => m.id)).toEqual(["Lite"]);
  });

  it("resolves config by friendly id from a legacy raw-key cache shape", () => {
    // Older cache files keyed configs by the upstream key (e.g. `lite`) and
    // carried the display name inside each entry. The displayId index must fold
    // these in so requests resolve the config in O(1) without a full scan, and
    // still must not expose the raw upstream key as a public model id.
    writeFileSync(
      CACHE_PATHS.global,
      JSON.stringify({
        updatedAt: Date.now(),
        models: [{ id: "Lite", name: "Lite" }],
        configs: { lite: { key: "lite", display_name: "Lite", enable: true } },
      }),
      "utf8",
    );
    clearQoderModelsMemCache();

    expect(getCachedModelConfig("Lite", "global")?.key).toBe("lite");
    expect(getCachedModelConfig("lite", "global")).toBeNull();
  });

  it("coalesces concurrent model-list refreshes into a single request", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          chat: [{ key: "lite", enable: true, display_name: "Lite" }],
        }),
    });
    vi.stubGlobal("fetch", fetchMock);

    // auto-login, session_start and a token refresh can all fire at startup.
    await Promise.all([
      updateQoderModelsCache("token-a", "user", "Name", "e@q.com", "global"),
      updateQoderModelsCache("token-b", "user", "Name", "e@q.com", "global"),
      updateQoderModelsCache("token-c", "user", "Name", "e@q.com", "global"),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
