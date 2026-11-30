import { parseModelBusyRejection, QoderModelBusyError } from "./model-busy.js";
import type { ToolCallDelta } from "./tool-calls.js";

/** OpenAI-shaped delta inside a Qoder chunk (reasoning + content + native tool calls). */
export interface QoderChatDelta {
  content?: string;
  reasoning_content?: string;
  tool_calls?: ToolCallDelta[];
}

export interface QoderChatChoice {
  finish_reason?: string;
  delta?: QoderChatDelta;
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
 * non-200 envelope as an error when the frame is the stream's `finish` event or
 * when its body is the `[DONE]` sentinel — the reply already completed.
 */
export function decodeQoderSseData(dataStr: string, event?: string): QoderSsePayload {
  if (dataStr === "[DONE]") return { type: "done" };
  // Notifications carry no chat content; qodercli consumes them out of band and
  // keeps streaming, so they are not surfaced as model output.
  if (dataStr.startsWith(NOTIFICATION_PREFIX) || isQuotaSentinel(dataStr)) return { type: "empty" };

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
  if (innerStr.startsWith(NOTIFICATION_PREFIX) || isQuotaSentinel(innerStr)) return { type: "empty" };

  const value = JSON.parse(innerStr) as QoderChatChunk;
  if (value.error || (value.code && value.message && !value.choices)) {
    const error = value.error ?? value;
    throw new Error(`Qoder upstream error: ${typeof error === "string" ? error : JSON.stringify(error)}`);
  }
  return { type: "payload", value };
}
