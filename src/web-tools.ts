import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveQoderIdentity } from "./auth/oauth.js";
import { buildAuthHeaders } from "./cosy.js";
import { debugLog } from "./debug.js";
import { fetchQoderJson } from "./http.js";
import { qoderEncodeBody } from "./protocol/encoding.js";
import { resolveWebToolsEnabled } from "./qoder-settings.js";
import {
  getQoderModeForProvider,
  getQoderRegionConfig,
  getQoderWebFetchURL,
  getQoderWebSearchURL,
  type QoderMode,
} from "./region.js";

/**
 * Qoder's built-in WebSearch / WebFetch backends, exposed as pi tools.
 *
 * qodercli gets these for free because its agent loop calls the same gateway
 * endpoints this plugin already authenticates against: `POST /algo/api/v1/
 * webSearch/oneSearch` and `/algo/api/v1/webFetch` on the `center` service,
 * COSY-signed with the account's token. Registering them as pi tools gives any
 * pi model (not just Qoder's) the same search/fetch capability.
 *
 * Both take `{ payload: JSON.stringify(...), encodeVersion: "1" }` — the same
 * envelope as `business.finish` — so the request path is shared with
 * `postCenter()` below.
 *
 * The tools are on by default and can be switched off in `/qoder-settings` (or
 * with `QODER_WEB_TOOLS=0`); see `resolveWebToolsEnabled`.
 */

/** One hit from the WebSearch backend (`pageItems`), as qodercli maps it. */
export interface QoderWebSearchHit {
  title: string;
  link: string;
  snippet: string;
  publishedTime: string;
}

export interface WebSearchArgs {
  query?: string;
  allowed_domains?: string[];
  blocked_domains?: string[];
}

export interface WebFetchArgs {
  url?: string;
}

/** Keep a fetched page from flooding the transcript; the tool states the cut. */
const MAX_FETCH_CHARS = 40_000;

const SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: {
      type: "string",
      maxLength: 100,
      description: "The search query to find information on the web (at most 100 characters).",
    },
    allowed_domains: {
      type: "array",
      items: { type: "string" },
      description:
        "Only include search results from these hostnames and their subdomains. Use hostnames only, without schemes, paths, ports or wildcards.",
    },
    blocked_domains: {
      type: "array",
      items: { type: "string" },
      description:
        "Never include search results from these hostnames or their subdomains. Use hostnames only, without schemes, paths, ports or wildcards.",
    },
  },
  required: ["query"],
} as const;

const FETCH_PARAMETERS = {
  type: "object",
  properties: {
    url: { type: "string", description: "The absolute http(s) URL to fetch." },
  },
  required: ["url"],
} as const;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The region whose credentials pay for the call: the active model's, else global. */
function regionMode(ctx: ExtensionContext): QoderMode {
  return ctx.model ? getQoderModeForProvider(ctx.model.provider) : "global";
}

/**
 * POST one `{payload, encodeVersion}` body to a `center` endpoint, COSY-signed
 * with the region's job token (the same credential the chat stream uses).
 */
async function postCenter<T>(
  ctx: ExtensionContext,
  mode: QoderMode,
  url: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const providerID = getQoderRegionConfig(mode).providerID;
  const authToken = await ctx.modelRegistry.getApiKeyForProvider(providerID);
  if (!authToken) throw new Error(`Qoder credentials not set. Run /login ${providerID}.`);
  const body = qoderEncodeBody(Buffer.from(JSON.stringify({ payload: JSON.stringify(payload), encodeVersion: "1" })));
  const identity = await resolveQoderIdentity(authToken, providerID, mode, { signal });
  return fetchQoderJson<T>(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(mode === "global" ? { "X-Qoder-Region": "2" } : {}),
        ...buildAuthHeaders(body, url, { ...identity, authToken }),
      },
      // Buffer is a valid Uint8Array at runtime but not in DOM's BodyInit union.
      body: body as unknown as BodyInit,
      signal,
    },
    { signal },
  );
}

/**
 * The search backend reports "the query matched nothing" as `errorCode: 200`
 * with an empty `pageItems` list (observed live for narrow quoted queries);
 * that is an HTTP-success empty result, not a failure. Real errors use codes
 * like 20001 (quota) and carry an `errorMsg`.
 */
const SEARCH_EMPTY_RESULT_CODE = 200;

export function parseWebSearchHits(value: unknown): QoderWebSearchHit[] {
  const response = asObject(value);
  if (!response) throw new Error("WebSearch returned an unusable response.");
  const errorCode = response.errorCode;
  if (typeof errorCode === "number" && errorCode !== 0 && errorCode !== SEARCH_EMPTY_RESULT_CODE) {
    throw new Error(`Search failed: code ${errorCode}, ${asString(response.errorMsg)}`);
  }
  const items = Array.isArray(response.pageItems) ? response.pageItems : [];
  return items.flatMap((item) => {
    const hit = asObject(item);
    const link = asString(hit?.link);
    // A hit without a link cannot be cited, so it is not usable.
    return link
      ? [
          {
            title: asString(hit?.title),
            link,
            snippet: asString(hit?.snippet),
            publishedTime: asString(hit?.publishedTime),
          },
        ]
      : [];
  });
}

/** qodercli's answer shape: header, a Links list, one block per result, a citation reminder. */
export function formatWebSearch(query: string, hits: QoderWebSearchHit[]): string {
  const header = `Web search results for query: "${query}"`;
  if (hits.length === 0) return `${header}\n\nNo results found.`;
  const links = JSON.stringify(hits.map((hit) => ({ title: hit.title, url: hit.link })));
  const blocks = hits.map(
    (hit) =>
      `Title: ${hit.title}\nLink: ${hit.link}\n${hit.snippet ? `Snippet: ${hit.snippet}\n` : ""}PublishedTime: ${hit.publishedTime}\n`,
  );
  return `${header}\n\nLinks: ${links}\n\n${blocks.join("\n")}\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.`;
}

/** Pick the first renderable representation WebFetch returned, oldest format last. */
export function parseFetchedPage(value: unknown, url: string): { content: string; title?: string } {
  const results = asObject(value)?.results;
  const page = asObject(Array.isArray(results) ? results[0] : undefined);
  if (!page) throw new Error(`WebFetch returned no page for ${url}.`);
  const status = page.statusCode;
  if (typeof status === "number" && status >= 400) throw new Error(`WebFetch HTTP ${status} for ${url}.`);
  const content = [page.markdown, page.text, page.html]
    .map(asString)
    .find((text) => text.trim())
    ?.trim();
  if (!content) throw new Error(`WebFetch returned no content for ${url}.`);
  const title = asString(asObject(page.metadata)?.title) || undefined;
  if (content.length <= MAX_FETCH_CHARS) return { content, title };
  return { content: `${content.slice(0, MAX_FETCH_CHARS)}\n\n[truncated at ${MAX_FETCH_CHARS} characters]`, title };
}

/** The two tool names, for callers that enable or disable them as a set. */
export const QODER_WEB_TOOL_NAMES = ["web_search", "web_fetch"] as const;

/**
 * Register the tools unless the settings file or `QODER_WEB_TOOLS` disables
 * them. Returns the registered names (empty when disabled or unsupported).
 */
export function registerQoderWebTools(pi: ExtensionAPI): readonly string[] {
  // Alternate hosts (OMP-style fakes) can ship without the tool API.
  if (typeof pi.registerTool !== "function") return [];
  if (!resolveWebToolsEnabled()) {
    debugLog("Qoder web tools disabled; set webTools=true in /qoder-settings to enable them");
    return [];
  }
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web with Qoder's search backend; returns titles, URLs and snippets.",
    promptSnippet: "Search the web for information beyond the knowledge cutoff (Qoder WebSearch)",
    promptGuidelines: [
      "Use web_search for current events and recent documentation, and cite every source it returns as a markdown link.",
    ],
    parameters: SEARCH_PARAMETERS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const input = params as WebSearchArgs;
      const query = input.query?.trim();
      if (!query) throw new Error("The 'query' parameter cannot be empty.");
      if (input.allowed_domains?.length && input.blocked_domains?.length) {
        throw new Error("Cannot specify both allowed_domains and blocked_domains in the same request.");
      }
      const mode = regionMode(ctx);
      const response = await postCenter(
        ctx,
        mode,
        getQoderWebSearchURL(mode),
        {
          query,
          ...(input.allowed_domains?.length ? { allowed_domains: input.allowed_domains } : {}),
          ...(input.blocked_domains?.length ? { blocked_domains: input.blocked_domains } : {}),
          timeRange: "NoLimit",
          contents: { mainText: false, markdownText: false, summary: false },
        },
        signal,
      );
      const hits = parseWebSearchHits(response);
      return {
        content: [{ type: "text" as const, text: formatWebSearch(query, hits) }],
        details: { query, results: hits },
      };
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch one URL and return its page content as markdown.",
    promptSnippet: "Fetch a web page's content (Qoder WebFetch) when a search snippet is not enough",
    promptGuidelines: [
      "Use web_fetch when a search result is not enough and the full page is needed, and cite the URL as a markdown link.",
    ],
    parameters: FETCH_PARAMETERS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const url = (params as WebFetchArgs).url?.trim();
      if (!url) throw new Error("The 'url' parameter cannot be empty.");
      const mode = regionMode(ctx);
      const response = await postCenter(
        ctx,
        mode,
        getQoderWebFetchURL(mode),
        // qodercli's own WebFetch arguments: markdown only, 14s server-side budget.
        { url, maxAge: 0, timeout: 14_000, formats: ["markdown"] },
        signal,
      );
      const page = parseFetchedPage(response, url);
      const heading = page.title ? `# ${page.title}\n\nSource: ${url}\n\n` : `Source: ${url}\n\n`;
      return {
        content: [{ type: "text" as const, text: `${heading}${page.content}` }],
        details: { url, title: page.title, length: page.content.length },
      };
    },
  });
  return [...QODER_WEB_TOOL_NAMES];
}
