import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getQoderStatePath } from "./home.js";

/**
 * Persistent, user-facing plugin options (`/qoder-settings`).
 *
 * Only the three knobs that directly shape prompt size and output budget live
 * here; other behavior follows qodercli's fixed defaults. The file lives at
 * `~/.pi/agent/qoder/qoder-settings.json` (or under `$PI_CODING_AGENT_DIR/qoder/`).
 */

/** Prior assistant reasoning replay policy. */
export type ReasoningReplay = "none" | "last" | "all";

export interface QoderSettings {
  /**
   * Context window in tokens reported to pi. `null`/absent means "use the
   * catalog's own default tier" (usually 200K), which is what decides when pi
   * auto-compacts.
   */
  contextWindow?: number | null;
  /** Per-request `max_tokens`. */
  maxOutputTokens?: number;
  /** How much prior thinking is sent back with each request. */
  replayReasoning?: ReasoningReplay;
}

/** First-payload deadline (qodercli's `firstPayloadTimeoutMs`). */
export const DEFAULT_FIRST_PAYLOAD_TIMEOUT_MS = 120_000;

/**
 * Stream idle deadline (qodercli's `bodyIdleTimeout`): a reasoning model can
 * think for minutes mid-reply while still being alive.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** Upper bound for user-supplied output caps (Aliyun Model Studio ceiling). */
export const MAX_OUTPUT_TOKENS_LIMIT = 131_072;

/** qodercli 1.2.7's `LeA()` default per-request output cap. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;

const SETTINGS_FILE = "qoder-settings.json";
const REASONING_REPLAY_VALUES: readonly ReasoningReplay[] = ["none", "last", "all"];

function positiveInteger(value: unknown, max?: number): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return undefined;
  return max === undefined || value <= max ? value : undefined;
}

/** Normalize a raw settings object, dropping invalid and unknown keys. */
export function normalizeQoderSettings(raw: unknown): QoderSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const settings: QoderSettings = {};

  if (value.contextWindow === null) settings.contextWindow = null;
  else {
    const window = positiveInteger(value.contextWindow);
    if (window !== undefined) settings.contextWindow = window;
  }
  const maxOutputTokens = positiveInteger(value.maxOutputTokens, MAX_OUTPUT_TOKENS_LIMIT);
  if (maxOutputTokens !== undefined) settings.maxOutputTokens = maxOutputTokens;
  if (typeof value.replayReasoning === "string") {
    const replay = value.replayReasoning.trim().toLowerCase() as ReasoningReplay;
    if (REASONING_REPLAY_VALUES.includes(replay)) settings.replayReasoning = replay;
  }
  return settings;
}

let cachedFile: { key: string; settings: QoderSettings } | undefined;

/** Absolute path of the persisted settings file. */
export function getQoderSettingsPath(): string {
  return getQoderStatePath(SETTINGS_FILE);
}

/**
 * Read the persisted settings.
 *
 * `/qoder-settings` writes from this process and request building reads on a
 * hot path, so the parse is cached and invalidated by mtime/size. A missing or
 * corrupt file is treated as "no overrides" rather than an error.
 */
export function readQoderSettings(): QoderSettings {
  const path = getQoderSettingsPath();
  let key: string;
  try {
    const stat = statSync(path);
    key = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return {};
  }
  if (cachedFile?.key === key) return cachedFile.settings;

  let settings: QoderSettings = {};
  try {
    settings = normalizeQoderSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    settings = {};
  }
  cachedFile = { key, settings };
  return settings;
}

/** Persist the settings, dropping unknown legacy keys, and invalidate cache. */
export function writeQoderSettings(settings: QoderSettings): QoderSettings {
  const normalized = normalizeQoderSettings(settings);
  const path = getQoderSettingsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(normalized, null, 2)}\n`, "utf-8");
  cachedFile = undefined;
  return normalized;
}

/** Drop the memoized copy (tests, and after an external edit). */
export function clearQoderSettingsCache(): void {
  cachedFile = undefined;
}

/** Configured context window override; undefined means catalog default. */
export function resolveContextWindowOverride(): number | undefined {
  return readQoderSettings().contextWindow ?? undefined;
}

/** Per-request output cap from settings, else qodercli's 64K default. */
export function resolveMaxOutputTokens(): number {
  return readQoderSettings().maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
}

/** Reasoning replay policy from settings, else `none` (cost-saving default). */
export function resolveReasoningReplay(): ReasoningReplay {
  return readQoderSettings().replayReasoning ?? "none";
}
