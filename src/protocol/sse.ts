import { parseModelBusyRejection, QoderModelBusyError } from "./model-busy.js";
import type { ToolCallDelta } from "./tool-calls.js";

/** A reasoning summary item as qodercli forwards it back on replay. */
export interface QoderReasoningItem {
  id?: string;
  type?: string;
  summary?: Array<{ type: string; text: string }>;
  content?: Array<{ type?: string; text?: string }>;
  encrypted_content?: string;
  [key: string]: unknown;
}

/** OpenAI-shaped delta inside a Qoder chunk (reasoning + content + native tool calls). */
export interface QoderChatDelta {
  content?: string;
  reasoning_content?: string;
  /**
   * qodercli's structured reasoning channel. It survives when the plain
   * `reasoning_content` text is redacted, and it carries the encrypted blob that
   * the model needs back on the next tool round.
   */
  reasoning_item?: QoderReasoningItem;
  /** Opaque signature that must be echoed back with replayed reasoning. */
  signature?: string;
  /** Legacy single-call shape; qodercli folds it into `tool_calls`. */
  function_call?: { name?: string; arguments?: string };
  tool_calls?: ToolCallDelta[];
  role?: string;
}

export interface QoderChatChoice {
  finish_reason?: string;
  delta?: QoderChatDelta;
  /** Some gateway variants stream the assistant turn under `message` instead. */
  message?: QoderChatDelta;
}

/** OpenAI-shaped chat chunk that Qoder wraps in its SSE envelope. */
export interface QoderChatChunk {
  id?: string;
  model?: string;
  usage?: unknown;
  error?: unknown;
  code?: unknown;
  message?: unknown;
  choices?: QoderChatChoice[];
  /** Out-of-band stream notifications; qodercli consumes them and never yields. */
  notifications?: unknown;
  /** Timing frame qodercli skips (no chat content). */
  firstTokenDuration?: unknown;
}

/** qodercli's out-of-band frame prefix for stream notifications. */
const NOTIFICATION_PREFIX = "[NOTIFICATIONS]#";

export type QoderSsePayload = { type: "done" } | { type: "empty" } | { type: "payload"; value: QoderChatChunk };

/**
 * True for the two quota sentinels qodercli skips: `[NOT_EXCEED_QUOTA]` (still
 * allowed) and `[EXCEED_QUOTA]…` (over the limit). Neither is a chat chunk, so
 * treating them as data used to fail the whole stream with a parse error.
 */
function isQuotaSentinel(dataStr: string): boolean {
  return dataStr === "[NOT_EXCEED_QUOTA]" || dataStr.startsWith("[EXCEED_QUOTA]");
}

/** True for a frame qodercli consumes out of band: notifications and quota sentinels. */
function isOutOfBand(dataStr: string): boolean {
  return dataStr.startsWith(NOTIFICATION_PREFIX) || isQuotaSentinel(dataStr);
}

/**
 * A frame that is JSON but not a reply: a notification envelope or a timing
 * frame. qodercli returns early on both, before touching `choices`.
 */
function isNonChatChunk(value: QoderChatChunk): boolean {
  return value.notifications !== undefined || value.firstTokenDuration !== undefined;
}

/**
 * True when a parsed chunk is an upstream error rather than a reply.
 *
 * qodercli's rule: an `error` key, or any non-zero/non-200 `code` on a frame
 * that carries no `choices`. The second half matters because some upstreams
 * answer an error with `{code, message}` and no `error` key at all.
 */
function isErrorChunk(value: QoderChatChunk): boolean {
  if (value.error !== undefined) return true;
  if (value.code === undefined || value.choices !== undefined) return false;
  const code = String(value.code);
  return code !== "0" && code !== "200";
}

/**
 * Decode one `data:` line from Qoder's SSE gateway.
 *
 * The gateway wraps each OpenAI-shaped chunk in an outer envelope
 * (`{ statusCodeValue, body }`) where `body` is a JSON string. The `[DONE]`
 * sentinel arrives both bare and wrapped in an envelope, and both end the
 * reply. Throws on a non-200 envelope status or an error payload; a malformed
 * line surfaces as `SyntaxError` for the caller to translate.
 *
 * `event` is the SSE event name of this frame. qodercli does not treat a
 * non-200 envelope as an error when the frame is the stream's `finish` event —
 * the reply already completed — and it checks the `[DONE]` sentinel before any
 * status check, so a completed reply is not failed by a trailing error frame.
 */
export function decodeQoderSseData(dataStr: string, event?: string): QoderSsePayload {
  if (dataStr === "[DONE]") return { type: "done" };
  // Notifications carry no chat content; qodercli consumes them out of band and
  // keeps streaming, so they are not surfaced as model output.
  if (isOutOfBand(dataStr)) return { type: "empty" };

  const envelope = JSON.parse(dataStr) as { statusCodeValue?: number; body?: string };
  const innerStr = envelope.body;
  // A completed reply: the gateway still tags the frame with its own status.
  if (innerStr === "[DONE]") return { type: "done" };
  if (envelope.statusCodeValue && envelope.statusCodeValue !== 200 && event !== "finish") {
    // Qoder's scheduler rejects a busy model with a nested 10605 envelope; the
    // stream recovers from those by retrying after the advertised delay.
    const busy = parseModelBusyRejection(envelope.body);
    if (busy) {
      throw new QoderModelBusyError(`Upstream status ${envelope.statusCodeValue}: ${envelope.body}`, busy.retryAfterMs);
    }
    throw new Error(`Upstream status ${envelope.statusCodeValue}: ${envelope.body}`);
  }

  if (!innerStr) return { type: "empty" };
  if (isOutOfBand(innerStr)) return { type: "empty" };

  const value = JSON.parse(innerStr) as QoderChatChunk;
  if (isNonChatChunk(value)) return { type: "empty" };
  if (isErrorChunk(value)) {
    const error = value.error ?? value;
    const text = typeof error === "string" ? error : JSON.stringify(error);
    // The busy rejection can also arrive in-band rather than as a status, so the
    // same typed error is raised here for the stream to classify.
    const busy = parseModelBusyRejection(error);
    if (busy) {
      throw new QoderModelBusyError(`Qoder model is busy (10605 RESOURCE_LIMIT): ${text}`, busy.retryAfterMs);
    }
    throw new Error(`Qoder upstream error: ${text}`);
  }
  return { type: "payload", value };
}
