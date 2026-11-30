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

/** Map a pi provider id back to its region mode (inverse of `providerID`). */
export function getQoderModeForProvider(providerID: string): QoderMode {
  return providerID === QODER_REGIONS.cn.providerID ? "cn" : "global";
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
