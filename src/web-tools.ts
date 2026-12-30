import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveQoderIdentity } from "./auth/oauth.js";
import { buildAuthHeaders } from "./cosy.js";
import { fetchQoderJson } from "./http.js";
import { LruMap } from "./lru.js";
import { qoderEncodeBody } from "./protocol/encoding.js";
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
 * The tools are registered on startup like any other pi extension tool; users
 * can toggle them with pi's own tool controls.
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
  prompt?: string;
}

/** qodercli's direct-mode caps: 50K returned, snippets 1000, top 10 hits. */
const MAX_FETCH_CHARS = 50_000;
const MAX_HITS = 10;
const MAX_SNIPPET_CHARS = 1_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 10;
const FETCH_CACHE_TTL_MS = 15 * 60_000;

const fetchCache = new LruMap<string, { page: { content: string; title?: string }; expiresAt: number }>(64);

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
    prompt: { type: "string", description: "Optional goal describing what information to extract from the page." },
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

/** Lowercase and strip a trailing dot like qodercli. */
function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, "");
}

/** A bare hostname (no scheme, path, port or wildcard), qodercli's rule. */
function isValidDomain(domain: string): boolean {
  const ascii = normalizeDomain(domain);
  return (
    ascii.length > 0 &&
    ascii.length <= 253 &&
    !/[\s/\\:@?#%*]/u.test(domain.trim()) &&
    ascii.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

function urlHostname(link: string): string {
  try {
    return new URL(link).hostname.replace(/\.$/, "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Re-apply domain filters locally (the backend's filtering is not strict)
 * and cap results/snippets so one search cannot flood the context.
 */
export function filterWebSearchHits(
  hits: QoderWebSearchHit[],
  allowed?: string[],
  blocked?: string[],
): QoderWebSearchHit[] {
  const allow = allowed?.map(normalizeDomain).filter(Boolean);
  const block = blocked?.map(normalizeDomain).filter(Boolean);
  return hits
    .filter((hit) => {
      const host = urlHostname(hit.link);
      if (!host) return false;
      const matches = (domain: string) => host === domain || host.endsWith(`.${domain}`);
      if (allow?.length) return allow.some(matches);
      if (block?.length) return !block.some(matches);
      return true;
    })
    .slice(0, MAX_HITS)
    .map((hit) => ({ ...hit, snippet: hit.snippet.slice(0, MAX_SNIPPET_CHARS) }));
}

/** qodercli's URL guard: length-capped, no embedded credentials, a real host. */
function validateFetchUrl(raw: string): string {
  if (raw.length > 2_000) throw new Error("URL is too long.");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol: "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password || parsed.hostname.split(".").length < 2) {
    throw new Error(`Invalid URL: ${raw}`);
  }
  // qodercli upgrades plain HTTP to HTTPS before fetching.
  if (parsed.protocol === "http:") parsed.protocol = "https:";
  return parsed.toString();
}

/** Cross-origin redirect is not followed silently; the model gets the new URL. */
class CrossOriginRedirectError extends Error {
  constructor(readonly target: string) {
    super(`Cross-origin redirect to ${target}. Call web_fetch again with that URL if you want to follow it.`);
  }
}

function sameOriginish(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const host = (u: URL) => u.hostname.replace(/^www\./, "").toLowerCase();
    return ua.protocol === ub.protocol && ua.port === ub.port && host(ua) === host(ub);
  } catch {
    return false;
  }
}

/** Decode the handful of HTML entities that matter in prose. */
function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
}

/** Lightweight, dependency-free HTML to Markdown for direct fetches. */
export function htmlToMarkdown(html: string): { content: string; title?: string } {
  const rawTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const title = rawTitle ? decodeEntities(rawTitle).trim() || undefined : undefined;
  let out = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head\b[\s\S]*?<\/head\s*>/gi, "")
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_, level: string, text: string) => {
      const clean = text.replace(/<[^>]+>/g, "").trim();
      return clean ? `\n\n${"#".repeat(Number(level))} ${clean}\n\n` : "\n\n";
    })
    .replace(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_, href: string, text: string) => {
      const label = text.replace(/<[^>]+>/g, "").trim();
      return href && !/^javascript:/i.test(href) && label ? `[${label}](${href})` : label;
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|section|article|ul|ol|pre|blockquote|tr|table)\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  out = decodeEntities(out)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { content: out, title };
}

/**
 * qodercli's default WebFetch path (`zAg`): fetch the URL directly from this
 * machine instead of through Qoder's gateway. Follows same-origin redirects
 * (up to 10); cross-origin redirects are returned to the model as URLs.
 */
export async function fetchPageDirect(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<{ content: string; title?: string }> {
  let url = validateFetchUrl(rawUrl);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  for (let hop = 0; ; hop++) {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "text/markdown, text/html, */*", "User-Agent": "pi-provider-qoder" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if ([301, 302, 307, 308].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) throw new Error(`WebFetch redirect (${response.status}) had no Location header.`);
      const next = new URL(location, url).toString();
      if (!sameOriginish(url, next)) throw new CrossOriginRedirectError(next);
      if (hop >= MAX_REDIRECTS) throw new Error(`WebFetch exceeded ${MAX_REDIRECTS} redirects for ${rawUrl}.`);
      url = validateFetchUrl(next);
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`WebFetch HTTP ${response.status} for ${url}.`);
    }
    const text = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    let page =
      contentType.includes("html") || /^\s*<(!doctype|html)\b/i.test(text)
        ? htmlToMarkdown(text)
        : { content: text.slice(0, MAX_FETCH_CHARS).trim() };
    if (!page.content.trim()) throw new Error(`WebFetch returned no content for ${url}.`);
    if (page.content.length > MAX_FETCH_CHARS) {
      page = {
        ...page,
        content: `${page.content.slice(0, MAX_FETCH_CHARS)}\n\n[truncated at ${MAX_FETCH_CHARS} characters]`,
      };
    }
    return page;
  }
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
  timeoutMs?: number,
): Promise<T> {
  const providerID = getQoderRegionConfig(mode).providerID;
  const authToken = await ctx.modelRegistry.getApiKeyForProvider(providerID);
  if (!authToken) throw new Error(`Qoder credentials not set. Run /login ${providerID}.`);
  const body = qoderEncodeBody(Buffer.from(JSON.stringify({ payload: JSON.stringify(payload), encodeVersion: "1" })));
  const identity = await resolveQoderIdentity(authToken, providerID, mode, { signal });
  const sessionId = ctx.sessionManager?.getSessionId();
  return fetchQoderJson<T>(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(mode === "global" ? { "X-Qoder-Region": "2" } : {}),
        ...(sessionId ? { "X-Session-ID": sessionId } : {}),
        ...buildAuthHeaders(body, url, { ...identity, authToken }),
      },
      // Buffer is a valid Uint8Array at runtime but not in DOM's BodyInit union.
      body: body as unknown as BodyInit,
      signal,
    },
    { signal, timeoutMs },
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
  const response = asObject(value);
  if (typeof response?.errorCode === "number" && response.errorCode !== 0) {
    throw new Error(`WebFetch failed: code ${response.errorCode}, ${asString(response.errorMsg)}`);
  }
  const results = response?.results;
  const page = asObject(Array.isArray(results) ? results[0] : undefined);
  if (!page) throw new Error(`WebFetch returned no page for ${url}.`);
  if (typeof page.errorCode === "number" && page.errorCode !== 0) {
    throw new Error(`WebFetch failed: code ${page.errorCode}, ${asString(page.errorMsg)}`);
  }
  const status = page.statusCode;
  if (typeof status === "number" && status >= 400) throw new Error(`WebFetch HTTP ${status} for ${url}.`);
  const content = [page.markdown, page.text, page.html, page.rawHtml]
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
 * Register both tools on the host. Returns the registered names (empty when
 * the host has no tool API).
 */
export function registerQoderWebTools(pi: ExtensionAPI): readonly string[] {
  // Alternate hosts (OMP-style fakes) can ship without the tool API.
  if (typeof pi.registerTool !== "function") return [];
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
      for (const domain of [...(input.allowed_domains ?? []), ...(input.blocked_domains ?? [])]) {
        if (!isValidDomain(domain)) throw new Error(`Invalid domain: "${domain}". Use hostnames only.`);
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
          request_set_id: ctx.sessionManager?.getSessionId(),
        },
        signal,
      );
      const hits = filterWebSearchHits(parseWebSearchHits(response), input.allowed_domains, input.blocked_domains);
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
    promptSnippet: "Fetch a web page's content when a search snippet is not enough",
    promptGuidelines: [
      "Use web_fetch when a search result is not enough and the full page is needed, and cite the URL as a markdown link.",
    ],
    parameters: FETCH_PARAMETERS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const rawUrl = (params as WebFetchArgs).url?.trim();
      if (!rawUrl) throw new Error("The 'url' parameter cannot be empty.");
      const url = validateFetchUrl(rawUrl);
      const cached = fetchCache.get(url);
      let page: { content: string; title?: string };
      let via: "direct" | "remote" = "direct";
      if (cached && cached.expiresAt > Date.now()) {
        page = cached.page;
      } else {
        try {
          page = await fetchPageDirect(url, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof CrossOriginRedirectError) throw error;
          // Fallback to Qoder's cloud fetcher for pages local direct fetch cannot read.
          via = "remote";
          const mode = regionMode(ctx);
          const response = await postCenter(
            ctx,
            mode,
            getQoderWebFetchURL(mode),
            { url, maxAge: 0, timeout: 14_000, formats: ["markdown"] },
            signal,
            FETCH_TIMEOUT_MS,
          );
          page = parseFetchedPage(response, url);
        }
        fetchCache.set(url, { page, expiresAt: Date.now() + FETCH_CACHE_TTL_MS });
      }
      const hint = (params as WebFetchArgs).prompt?.trim();
      const heading = `${page.title ? `# ${page.title}\n\n` : ""}Source: ${url}${hint ? `\nFocus: ${hint}` : ""}\n\n`;
      return {
        content: [{ type: "text" as const, text: `${heading}${page.content}` }],
        details: { url, title: page.title, length: page.content.length, via },
      };
    },
  });
  return [...QODER_WEB_TOOL_NAMES];
}
