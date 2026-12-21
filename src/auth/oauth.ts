import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { isCacheStale, updateQoderModelsCache } from "../catalog.js";
import { getMachineId, QODER_USER_AGENT } from "../cosy.js";
import { debugLog } from "../debug.js";
import { fetchQoderJson, type QoderRequestOptions } from "../http.js";
import { LruMap } from "../lru.js";
import { getQoderJobRefreshURL, getQoderRegionConfig, type QoderMode } from "../region.js";
import { DEFAULT_TOKEN_TTL_MS, resolveTokenExpiry, TOKEN_EXPIRY_SAFETY_MS } from "./expiry.js";
import { interactiveLogin } from "./login.js";
import { credentialsFromPat, fetchUserInfo } from "./pat.js";
import { decodeRefresh, encodeDeviceRefresh } from "./refresh.js";
import { readAuthFile, storeEnvironmentCredentials } from "./storage.js";

export interface QoderCredentials extends OAuthCredentials {
  userID: string;
  email: string;
  name: string;
  machineID: string;
}

export type QoderIdentity = Pick<QoderCredentials, "userID" | "email" | "name" | "machineID">;

/** Cap the identity memo so long sessions with many token refreshes stay bounded. */
const MAX_IDENTITY_CACHE = 32;

const identityCache = new LruMap<string, QoderIdentity>(MAX_IDENTITY_CACHE);

/**
 * Memoize an identity, refreshing recency so the oldest (stale) entries fall
 * off first as token refreshes mint new keys.
 */
function cacheIdentity(key: string, creds: QoderIdentity): void {
  const { userID, email, name, machineID } = creds;
  identityCache.set(key, { userID, email, name, machineID });
}

/** Insert an identity into the bounded memo. Exposed for tests only. */
export function cacheQoderIdentityForTest(key: string, creds: QoderCredentials): void {
  cacheIdentity(key, creds);
}

/** Current size of the identity memo. Exposed for tests only. */
export function getQoderIdentityCacheSizeForTest(): number {
  return identityCache.size;
}

/** Whether the identity memo contains `key`. Exposed for tests only. */
export function hasQoderIdentityForTest(key: string): boolean {
  return identityCache.has(key);
}

/** Maximum identities kept in the memo. Exposed for tests only. */
export const MAX_IDENTITY_CACHE_FOR_TEST = MAX_IDENTITY_CACHE;

/** Clear process-memory identities. Authentication storage is never memoized here. */
export function clearQoderAuthMemCache(): void {
  identityCache.clear();
}

/** Return the PAT exposed through the environment for a provider mode. */
export function getQoderPatForMode(mode: QoderMode): string {
  for (const envName of getQoderRegionConfig(mode).patEnvNames) {
    // Trim so a PAT pasted with surrounding whitespace/newlines (common in
    // shell exports and CI secrets) still exchanges, matching interactiveLogin.
    const value = process.env[envName]?.trim();
    if (value) return value;
  }
  return "";
}

/**
 * Exchange an environment PAT before pi resolves its initial model.
 *
 * `refreshModels: false` limits startup work to the credential exchange; the
 * caller refreshes the catalog after the UI is ready.
 */
export async function autoLoginQoderFromEnvironment(
  providerID: string,
  mode: QoderMode,
  options: { refreshModels?: boolean } = {},
): Promise<void> {
  const pat = getQoderPatForMode(mode);
  if (!pat) return;

  // An explicitly supplied PAT is authoritative. The auth file only stores
  // the exchanged job token, so it cannot tell us whether the environment
  // token changed. Re-exchange it on startup to avoid silently using an old
  // account's credentials.
  const credentials = await credentialsFromPat(pat, mode);

  await storeEnvironmentCredentials(providerID, credentials);
  const qCreds = credentials as QoderCredentials;
  if (qCreds.userID) cacheIdentity(`${providerID}:${qCreds.access}`, qCreds);

  // Refresh the model catalog before the provider is registered only when the
  // cached list is stale (>1h) or belongs to a different account, mirroring
  // refreshQoderModelsCache. The PAT exchange above is authoritative for
  // *identity* and always runs, but the model list changes rarely and a fresh,
  // same-account cache is reused instead of re-fetched on every boot.
  // Callers that need a fast startup pass refreshModels=false and refresh later.
  // When enabled, the stale fetch is awaited so `pi --list-models` can see the
  // result before the process exits.
  if (options.refreshModels !== false && isCacheStale(mode, qCreds.userID)) {
    await updateQoderModelsCache(qCreds.access, qCreds.userID, qCreds.name, qCreds.email, mode);
  }
}

/**
 * Read the Qoder identity (userID/email/name/machineID) from pi's own auth
 * store. pi persists the full OAuthCredentials there on login/refresh and keeps
 * it up to date, so there is no need to maintain a separate credentials cache.
 *
 * When `accessToken` is given and the stored entry carries a different access
 * token, null is returned: the stored identity belongs to another account, and
 * reusing its userID would sign requests as the wrong user. Pass an empty/
 * undefined token to read whatever entry is stored ("any account").
 *
 * Note: the auth.json path/shape is a pi internal convention, not a public API.
 * This is best-effort and falls back to null so callers can use placeholders.
 */
export function getCachedCredentials(accessToken?: string, providerID = "qoder"): QoderCredentials | null {
  let auth: Record<string, unknown>;
  try {
    auth = readAuthFile();
  } catch (error) {
    debugLog("failed to read auth storage", error);
    return null;
  }
  // providerID is the auth.json key, so a direct lookup already covers the
  // legacy `auth.qoder` fallback the default provider used.
  const creds = auth[providerID] as QoderCredentials | null | undefined;
  if (!(creds?.userID || creds?.access)) return null;
  // A caller asking for a specific token must not receive another account's
  // identity; an empty token means "any entry" (used to discover the token).
  if (accessToken && creds.access && creds.access !== accessToken) return null;
  if (creds.access && creds.userID) {
    cacheIdentity(`${providerID}:${creds.access}`, creds);
  }
  return creds;
}

/**
 * Resolve the Qoder identity (userID/email/name/machineID) for a chat request.
 * OMP (17.x) persists login credentials in its own agent.db, not in
 * ~/.pi/agent/auth.json, so the provider-side cache is frequently empty and the
 * COSY payload would fall back to uid "qoder-user" -> Qoder CN rejects it with
 * "Login expired" (105). Fetch the identity from the job token when the cache
 * misses. Memoize identity only; never write synthetic credentials to auth.json.
 */
export async function resolveQoderIdentity(
  accessToken: string,
  providerID: string,
  mode: QoderMode,
  options: QoderRequestOptions = {},
): Promise<QoderIdentity> {
  options.signal?.throwIfAborted();
  const region = getQoderRegionConfig(mode);
  const cacheKey = `${providerID}:${accessToken}`;
  const mem = identityCache.get(cacheKey);
  if (mem?.userID) {
    cacheIdentity(cacheKey, mem);
    return mem;
  }

  const cached = getCachedCredentials(accessToken, providerID);
  if (cached?.userID) {
    cacheIdentity(cacheKey, cached);
    return cached;
  }

  const info = await fetchUserInfo(accessToken, mode, options);
  const machineID = getMachineId();
  const creds: QoderIdentity = {
    userID: info.userID || "qoder-user",
    email: info.email || region.userEmailFallback,
    name: info.name || region.userNameFallback,
    machineID,
  };
  // Failed profile lookups must be retried, not permanently cached as a placeholder.
  if (info.userID) cacheIdentity(cacheKey, creds);
  return creds;
}

export async function loginQoderForMode(callbacks: OAuthLoginCallbacks, mode: QoderMode): Promise<OAuthCredentials> {
  const providerID = getQoderRegionConfig(mode).providerID;
  // 1. Try environment variables first (PAT). A PAT (pt-...) must be exchanged
  //    for a short-lived job token before it can be used — credentialsFromPat
  //    handles the exchange + identity resolution.
  let creds: OAuthCredentials | undefined;
  const pat = getQoderPatForMode(mode);
  if (pat) {
    try {
      creds = await credentialsFromPat(pat, mode, { signal: callbacks.signal });
      // Cache models in background without outliving a cancelled login.
      updateQoderModelsCache(
        creds.access,
        (creds as QoderCredentials).userID,
        (creds as QoderCredentials).name,
        (creds as QoderCredentials).email,
        mode,
        callbacks.signal,
      ).catch((error) => debugLog("model catalog refresh after PAT exchange failed", error));
    } catch (error) {
      callbacks.signal?.throwIfAborted();
      debugLog("environment PAT exchange failed; falling back to interactive login", error);
    }
  }

  // 2. Interactive login (CN only supports PAT prompt here; global supports device flow fallback)
  creds ??= await interactiveLogin(callbacks, mode);
  const qCreds = creds as QoderCredentials;
  // Cache models in background (no-op when the PAT branch already did it).
  if (!pat) {
    updateQoderModelsCache(qCreds.access, qCreds.userID, qCreds.name, qCreds.email, mode, callbacks.signal).catch(
      (error) => debugLog("model catalog refresh after login failed", error),
    );
  }
  // The host persists credentials (auth.json in pi, agent.db in OMP).
  if (qCreds.userID) cacheIdentity(`${providerID}:${qCreds.access}`, qCreds);
  return creds;
}

export async function refreshQoderTokenForMode(
  credentials: OAuthCredentials,
  mode: QoderMode,
  signal?: AbortSignal,
): Promise<OAuthCredentials> {
  signal?.throwIfAborted();
  let refreshed: QoderCredentials;
  // Refresh failures must propagate. Extending local expiry cannot make an
  // expired/revoked upstream token valid and prevents the host from recovering.
  const stored = decodeRefresh(credentials.refresh);
  if (stored.kind === "pat") {
    if (!stored.pat) throw new Error(`Missing Qoder PAT; run /login ${getQoderRegionConfig(mode).providerID}`);
    refreshed = (await credentialsFromPat(stored.pat, mode, { signal })) as QoderCredentials;
  } else {
    const previous = credentials as Partial<QoderCredentials>;
    const userID = stored.userID || previous.userID || "";
    const machineID = stored.machineID || previous.machineID || getMachineId();
    if (!stored.refreshToken)
      throw new Error(`Missing Qoder refresh token; run /login ${getQoderRegionConfig(mode).providerID}`);
    // qodercli refreshes a job token at its own OpenAPI endpoint, carrying the
    // secrets in the body (no bearer) plus the machine binding it exchanged with.
    const data = await fetchQoderJson<{
      token?: string;
      refresh_token?: string;
      expires_at?: string;
      expires_in?: number;
    }>(
      getQoderJobRefreshURL(mode),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": QODER_USER_AGENT,
        },
        body: JSON.stringify({ refresh_token: stored.refreshToken, machine_id: machineID }),
      },
      { signal },
    );
    if (!data.token) throw new Error("Qoder refresh returned no access token");
    refreshed = {
      ...credentials,
      refresh: encodeDeviceRefresh(data.refresh_token || stored.refreshToken, userID, machineID),
      access: data.token,
      expires: resolveTokenExpiry(data, DEFAULT_TOKEN_TTL_MS) - TOKEN_EXPIRY_SAFETY_MS,
      userID,
      email: previous.email || "",
      name: previous.name || "",
      machineID,
    };
  }
  signal?.throwIfAborted();
  if (refreshed.userID) cacheIdentity(`${getQoderRegionConfig(mode).providerID}:${refreshed.access}`, refreshed);
  // Host owns persistence. Catalog refresh is best-effort but cancellation-aware.
  updateQoderModelsCache(refreshed.access, refreshed.userID, refreshed.name, refreshed.email, mode, signal).catch(
    (error) => debugLog("model catalog refresh after token refresh failed", error),
  );
  return refreshed;
}
