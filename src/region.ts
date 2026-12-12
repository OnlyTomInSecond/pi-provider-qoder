export type QoderMode = "global" | "cn";

export interface QoderRegionConfig {
  providerID: "qoder" | "qoder-cn";
  baseUrl: string;
  openApiUrl: string;
  centerUrl: string;
  manageUrl: string;
  patManageUrl: string;
  deviceLoginUrl?: string;
  modelCacheFile: string;
  patEnvNames: readonly string[];
  loginName: string;
  userNameFallback: string;
  userEmailFallback: string;
  usageTitle: string;
  supportsBrowserLogin: boolean;
}

const QODER_REGIONS: Record<QoderMode, QoderRegionConfig> = {
  global: {
    providerID: "qoder",
    baseUrl: "https://api3.qoder.sh/",
    openApiUrl: "https://openapi.qoder.sh",
    centerUrl: "https://center.qoder.sh",
    manageUrl: "https://qoder.com",
    patManageUrl: "https://qoder.com/account/integrations",
    deviceLoginUrl: "https://qoder.com/device/selectAccounts",
    modelCacheFile: "qoder-models-cache.json",
    patEnvNames: ["QODER_API_KEY", "QODER_PERSONAL_ACCESS_TOKEN", "QODER_PAT"],
    loginName: "Qoder (Browser OAuth / PAT)",
    userNameFallback: "Qoder User",
    userEmailFallback: "user@qoder.com",
    usageTitle: "Qoder AI Plan",
    supportsBrowserLogin: true,
  },
  cn: {
    providerID: "qoder-cn",
    baseUrl: "https://gateway.qoder.com.cn/",
    openApiUrl: "https://openapi.qoder.com.cn",
    centerUrl: "https://gateway.qoder.com.cn",
    manageUrl: "https://qoder.com.cn",
    patManageUrl: "https://qoder.com.cn/account/integrations",
    modelCacheFile: "qoder-cn-models-cache.json",
    patEnvNames: ["QODERCN_API_KEY", "QODERCN_PERSONAL_ACCESS_TOKEN", "QODERCN_PAT"],
    loginName: "Qoder CN (PAT)",
    userNameFallback: "Qoder CN User",
    userEmailFallback: "user@qoder.com.cn",
    usageTitle: "Qoder CN Plan",
    supportsBrowserLogin: false,
  },
};

export const QODER_MODES: readonly QoderMode[] = ["global", "cn"];

export function getQoderRegionConfig(mode: QoderMode): QoderRegionConfig {
  return QODER_REGIONS[mode];
}

export function getQoderBaseUrl(mode: QoderMode): string {
  return getQoderRegionConfig(mode).baseUrl;
}

/**
 * Map a pi provider id back to its region mode (inverse of `providerID`).
 *
 * Both official builds register their two regions under the same names, and the
 * CN build keeps `qoder` for its global region — so a provider id only names the
 * `"cn"` region when it is exactly `qoder-cn`. A model whose `baseUrl` points at
 * the CN gateway is still routed to the CN endpoints by the caller
 * (`getQoderChatURL` takes it as an override); identity, catalog and quota keep
 * following the provider id.
 */
export function getQoderModeForProvider(providerID: string): QoderMode {
  return providerID === QODER_REGIONS.cn.providerID ? "cn" : "global";
}

/**
 * qodercli's `session_type` default: the CN build reports `qoderclicn`, the
 * global one `qodercli` (both overridable there through `QODER_SESSION_TYPE`,
 * which this plugin exposes as `QODER_SESSION_TYPE`/`QODERCN_SESSION_TYPE`).
 *
 * The CN literal comes from the CN bundle's own `To`/`Air` constants
 * (`To=kS=!0; Air=To?"qoderclicn":"qodercli"`); `business.product` stays `cli`
 * in both builds — the CN build's `qoder_cli_cn` is its telemetry namespace.
 */
export function getQoderSessionType(mode: QoderMode, env: NodeJS.ProcessEnv = process.env): string {
  const override = (mode === "cn" ? env.QODERCN_SESSION_TYPE : env.QODER_SESSION_TYPE)?.trim();
  if (override) return override;
  return mode === "cn" ? "qoderclicn" : "qodercli";
}

export function getQoderModelListURL(mode: QoderMode): string {
  return `${getQoderBaseUrl(mode)}algo/api/v2/model/list?Encode=1`;
}

export function getQoderChatURL(mode: QoderMode, baseUrl = getQoderBaseUrl(mode)): string {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(
    "algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1",
    base,
  ).toString();
}

export function getQoderExchangeURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/jobToken/exchange`;
}

export function getQoderUserInfoURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/userinfo`;
}

export function getQoderUsageURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v2/quota/usage`;
}

/** qodercli's queue probe, polled while a busy model waits for capacity. */
export function getQoderQueueStatusURL(mode: QoderMode): string {
  return `${getQoderBaseUrl(mode)}algo/api/v2/service/ask/queue/status`;
}

/**
 * qodercli's built-in WebSearch / WebFetch endpoints (service type `center`).
 *
 * Both take `{ payload: JSON.stringify(...), encodeVersion: "1" }`, COSY-signed:
 * WebSearch `{query, allowed_domains?, blocked_domains?, timeRange, contents,
 * request_set_id?}` -> `{pageItems, requestId}`; WebFetch `{url, maxAge,
 * timeout, formats:["markdown"]}` -> `{results:[{markdown|text, metadata}]}`.
 */
export function getQoderWebSearchURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).centerUrl}/algo/api/v1/webSearch/oneSearch?Encode=1`;
}

export function getQoderWebFetchURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).centerUrl}/algo/api/v1/webFetch?Encode=1`;
}

/** qodercli's job-token refresh/exchange pair (no COSY signature, body-carried secrets). */
export function getQoderJobRefreshURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/jobToken/refresh`;
}

export function getQoderDeviceLoginURL(codeChallenge: string, machineID: string, nonce: string): string {
  const baseUrl = getQoderRegionConfig("global").deviceLoginUrl;
  if (!baseUrl) throw new Error("Qoder browser login URL is not configured");
  return `${baseUrl}?challenge=${codeChallenge}&challenge_method=S256&machine_id=${machineID}&nonce=${nonce}`;
}

export function getQoderDevicePollURL(nonce: string, codeVerifier: string): string {
  const baseUrl = getQoderRegionConfig("global").openApiUrl;
  return `${baseUrl}/api/v1/deviceToken/poll?nonce=${encodeURIComponent(nonce)}&verifier=${encodeURIComponent(codeVerifier)}&challenge_method=S256`;
}
