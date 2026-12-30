import { afterEach, describe, expect, it, vi } from "vitest";
import { clearQoderSettingsCache, writeQoderSettings } from "../qoder-settings.js";
import {
  filterWebSearchHits,
  formatWebSearch,
  parseFetchedPage,
  parseWebSearchHits,
  QODER_WEB_TOOL_NAMES,
  registerQoderWebTools,
} from "../web-tools.js";

vi.mock("../auth/oauth.js", () => ({
  resolveQoderIdentity: vi.fn().mockResolvedValue({
    userID: "test-user",
    email: "test@example.com",
    name: "Test User",
    machineID: "test-machine",
  }),
}));

// Imported after the mock so the tool module picks up the stub.
const { decodeQoderBody } = await import("./helpers.js");

describe("parseWebSearchHits", () => {
  it("maps the backend's pageItems and drops hits without a link", () => {
    const hits = parseWebSearchHits({
      requestId: "r1",
      pageItems: [
        { title: "A", link: "https://a.test", snippet: "sa", publishedTime: "2026-01-02" },
        { title: "B", link: "" },
        { title: "C", link: "https://c.test" },
      ],
    });
    expect(hits).toEqual([
      { title: "A", link: "https://a.test", snippet: "sa", publishedTime: "2026-01-02" },
      { title: "C", link: "https://c.test", snippet: "", publishedTime: "" },
    ]);
  });

  it("treats a missing list as no results", () => {
    expect(parseWebSearchHits({})).toEqual([]);
  });

  it("raises a non-zero backend errorCode", () => {
    expect(() => parseWebSearchHits({ errorCode: 20001, errorMsg: "quota" })).toThrow(
      "Search failed: code 20001, quota",
    );
  });

  it("treats the backend's empty-result code 200 as no hits", () => {
    expect(parseWebSearchHits({ errorCode: 200, requestId: "r2", pageItems: [] })).toEqual([]);
  });
});

describe("formatWebSearch", () => {
  it("lists links, per-result blocks and the citation reminder", () => {
    const text = formatWebSearch("pi", [
      { title: "Pi", link: "https://pi.test", snippet: "an agent", publishedTime: "" },
    ]);
    expect(text).toContain('Web search results for query: "pi"');
    expect(text).toContain('Links: [{"title":"Pi","url":"https://pi.test"}]');
    expect(text).toContain("Title: Pi\nLink: https://pi.test\nSnippet: an agent\nPublishedTime: \n");
    expect(text).toContain("MUST include the sources");
  });

  it("says so when nothing matched", () => {
    expect(formatWebSearch("nothing", [])).toContain("No results found.");
  });
});

describe("parseFetchedPage", () => {
  it("prefers markdown and keeps the page title", () => {
    const page = parseFetchedPage(
      { results: [{ statusCode: 200, markdown: "# Hi", text: "Hi", metadata: { title: "T" } }] },
      "https://x.test",
    );
    expect(page).toEqual({ content: "# Hi", title: "T" });
  });

  it("rejects an HTTP error status and an empty page", () => {
    expect(() => parseFetchedPage({ results: [{ statusCode: 404, markdown: "no" }] }, "https://x.test")).toThrow(
      "WebFetch HTTP 404",
    );
    expect(() => parseFetchedPage({ results: [] }, "https://x.test")).toThrow("no page");
    expect(() => parseFetchedPage({ results: [{ statusCode: 200 }] }, "https://x.test")).toThrow("no content");
  });

  it("truncates an over-long page", () => {
    const page = parseFetchedPage({ results: [{ markdown: "x".repeat(60_000) }] }, "https://x.test");
    expect(page.content).toContain("[truncated at 50000 characters]");
  });

  it("surfaces gateway errorCode and falls back to rawHtml", () => {
    expect(() => parseFetchedPage({ errorCode: 400, errorMsg: "bad url" }, "https://x.test")).toThrow(
      "WebFetch failed: code 400",
    );
    expect(parseFetchedPage({ results: [{ rawHtml: "<p>hi</p>" }] }, "https://x.test").content).toBe("<p>hi</p>");
  });
});

describe("filterWebSearchHits", () => {
  const hits = [
    { title: "A", link: "https://sub.example.com/a", snippet: "s".repeat(1500), publishedTime: "" },
    { title: "B", link: "https://other.com/b", snippet: "sb", publishedTime: "2026-01-01" },
    ...Array.from({ length: 12 }, (_, i) => ({
      title: `E${i}`,
      link: `https://example.com/${i}`,
      snippet: "s",
      publishedTime: "",
    })),
  ];

  it("enforces allowed_domains and snippet caps locally", () => {
    const out = filterWebSearchHits(hits, ["example.com"], undefined);
    expect(out.every((h) => h.link.includes("example.com"))).toBe(true);
    expect(out).toHaveLength(10);
    expect(out[0]?.snippet).toHaveLength(1000);
  });

  it("enforces blocked_domains locally", () => {
    const out = filterWebSearchHits(hits, undefined, ["other.com"]);
    expect(out.some((h) => h.link.includes("other.com"))).toBe(false);
  });
});

describe("web tool switch", () => {
  function register(): string[] {
    const names: string[] = [];
    const pi = { registerTool: (tool: { name: string }) => names.push(tool.name) } as never;
    expect(registerQoderWebTools(pi)).toEqual(names);
    return names;
  }

  afterEach(() => {
    clearQoderSettingsCache();
    writeQoderSettings({});
  });

  it("registers both tools by default", () => {
    expect(register()).toEqual([...QODER_WEB_TOOL_NAMES]);
  });

  it("registers nothing once the setting turns them off", () => {
    writeQoderSettings({ webTools: false });
    expect(register()).toEqual([]);
  });

  it("registers nothing for a host without the tool API", () => {
    const pi = {} as never;
    expect(registerQoderWebTools(pi)).toEqual([]);
  });
});

describe("web tool registration", () => {
  type RegisteredTool = { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> };
  const tools = new Map<string, RegisteredTool>();
  const pi = {
    registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
  } as unknown as Parameters<typeof registerQoderWebTools>[0];
  registerQoderWebTools(pi);
  const ctx = {
    model: { provider: "qoder" },
    modelRegistry: { getApiKeyForProvider: async () => "jt-test" },
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(body: unknown): { url: string; payload: Record<string, unknown> }[] {
    const calls: { url: string; payload: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), payload: decodeQoderBody(init) as Record<string, unknown> });
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    return calls;
  }

  it("posts a COSY-signed search to the center service", async () => {
    const calls = stubFetch({ pageItems: [{ title: "A", link: "https://a.test" }] });
    const result = await tools.get("web_search")?.execute("id", { query: "pi" }, undefined, undefined, ctx);
    expect(calls[0]?.url).toBe("https://center.qoder.sh/algo/api/v1/webSearch/oneSearch?Encode=1");
    const payload = JSON.parse(String(calls[0]?.payload.payload));
    expect(payload).toEqual({
      query: "pi",
      timeRange: "NoLimit",
      contents: { mainText: false, markdownText: false, summary: false },
    });
    expect(result?.content[0]?.text).toContain("https://a.test");
  });

  it("routes to the CN gateway when the active model is qoder-cn", async () => {
    const calls = stubFetch({ results: [{ markdown: "# Hi" }] });
    await tools
      .get("web_fetch")
      ?.execute("id", { url: "https://x.test" }, undefined, undefined, { ...ctx, model: { provider: "qoder-cn" } });
    expect(calls[0]?.url).toBe("https://gateway.qoder.com.cn/algo/api/v1/webFetch?Encode=1");
    expect(JSON.parse(String(calls[0]?.payload.payload))).toEqual({
      url: "https://x.test/",
      maxAge: 0,
      timeout: 14_000,
      formats: ["markdown"],
    });
  });

  it("rejects an empty query or malformed domains before calling the backend", async () => {
    const calls = stubFetch({});
    await expect(tools.get("web_search")?.execute("id", { query: "  " }, undefined, undefined, ctx)).rejects.toThrow(
      "cannot be empty",
    );
    await expect(
      tools
        .get("web_search")
        ?.execute("id", { query: "pi", allowed_domains: ["https://a.com/x"] }, undefined, undefined, ctx),
    ).rejects.toThrow("Invalid domain");
    expect(calls).toHaveLength(0);
  });

  it("filters search results locally and sends session headers", async () => {
    const calls: { payload: Record<string, unknown>; sessionHeader?: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      calls.push({
        payload: decodeQoderBody(init) as Record<string, unknown>,
        sessionHeader: (init.headers as Record<string, string>)["X-Session-ID"],
      });
      return new Response(
        JSON.stringify({
          pageItems: [
            { title: "A", link: "https://a.test/1", snippet: "s" },
            { title: "B", link: "https://evil.test/2", snippet: "s" },
          ],
        }),
        { status: 200 },
      );
    });
    const sessionCtx = { ...ctx, sessionManager: { getSessionId: () => "sess-123" } };
    const result = await tools
      .get("web_search")
      ?.execute("id", { query: "pi", allowed_domains: ["a.test"] }, undefined, undefined, sessionCtx);
    expect(JSON.parse(String(calls[0]?.payload.payload))).toMatchObject({
      allowed_domains: ["a.test"],
      request_set_id: "sess-123",
    });
    expect(calls[0]?.sessionHeader).toBe("sess-123");
    expect(result?.content[0]?.text).toContain("https://a.test/1");
    expect(result?.content[0]?.text).not.toContain("evil.test");
  });

  it("validates WebFetch URLs (HTTPS upgrade, no credentials, no non-http schemes) and caches pages", async () => {
    const calls = stubFetch({ results: [{ markdown: "# Cached", metadata: { title: "T" } }] });
    await expect(
      tools.get("web_fetch")?.execute("id", { url: "file:///etc/passwd" }, undefined, undefined, ctx),
    ).rejects.toThrow("Unsupported protocol");
    await expect(
      tools.get("web_fetch")?.execute("id", { url: "https://user:pw@x.test/" }, undefined, undefined, ctx),
    ).rejects.toThrow("Invalid URL");
    expect(calls).toHaveLength(0);

    const url = `https://cache-test.invalid/${Date.now()}`;
    await tools.get("web_fetch")?.execute("id", { url: url.replace("https:", "http:") }, undefined, undefined, ctx);
    const result = await tools.get("web_fetch")?.execute("id", { url }, undefined, undefined, ctx);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]?.payload.payload)).url).toBe(url);
    expect(result?.content[0]?.text).toContain("# Cached");
  });
});
