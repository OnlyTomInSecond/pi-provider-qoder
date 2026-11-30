import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

/**
 * Qoder's scheduler reports a busy model as error code 10605. The official
 * client treats `isQueued:false` + `serviceAvailable:true` as "ready" and
 * re-sends the request after `retryAfterSeconds`; without that recovery one
 * transient rejection kills the whole turn. We mirror the bounded part of it.
 */
const MODEL_BUSY_CODE = "10605";
export const DEFAULT_MODEL_BUSY_RETRIES = 2;
export const MAX_MODEL_BUSY_RETRIES = 10;
export const MODEL_BUSY_MAX_WAIT_MS = 5_000;

/** A recovery-eligible "model busy" rejection from Qoder's queue scheduler. */
export class QoderModelBusyError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | undefined,
    readonly sawModelOutput = false,
  ) {
    super(message);
    this.name = "QoderModelBusyError";
  }
}

export interface ModelBusyQueueSnapshot {
  retryAfterMs?: number;
}

/**
 * One answer from qodercli's queue probe
 * (`GET /algo/api/v2/service/ask/queue/status`). The upstream nests the payload
 * under `data`/`result`/`body`; the caller flattens it, so only the fields
 * qodercli reads are modeled here.
 */
export interface QoderQueueStatus {
  isQueued?: boolean;
  serviceAvailable?: boolean;
  retryAfterSeconds?: number;
}

/** Shorter pole; also the fallback when the server sends no hint. */
const QUEUE_POLL_MS = 5_000;
/** qodercli's own cap for a single wait before re-polling. */
const QUEUE_POLL_MAX_MS = 30_000;
/** qodercli never retries sooner than this when the server asks for a delay. */
const QUEUE_POLL_MIN_MS = 500;

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

/** Keep only the queue flags qodercli's `Xnd` reads, tolerating a missing payload. */
export function parseQueueStatus(value: unknown): QoderQueueStatus {
  const queue = asObject(value);
  if (!queue) return {};
  const { isQueued, serviceAvailable, retryAfterSeconds } = queue;
  return {
    ...(typeof isQueued === "boolean" ? { isQueued } : {}),
    ...(typeof serviceAvailable === "boolean" ? { serviceAvailable } : {}),
    ...(typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) ? { retryAfterSeconds } : {}),
  };
}

/**
 * True when the probe says the model can take the request now, i.e. NOT queued
 * and not reported unavailable (qodercli's `wait()` exit condition).
 */
export function isQueueReady(status: QoderQueueStatus): boolean {
  return status.isQueued === false && status.serviceAvailable !== false;
}

/**
 * Delay before the next probe: the server's hint prefers a long wait, the short
 * pole caps it, and qodercli's 30s bound keeps a single sleep sane.
 */
export function queuePollDelayMs(status: QoderQueueStatus): number {
  const hint = status.retryAfterSeconds;
  return hint !== undefined && hint > 0 ? Math.min(hint * 1000, QUEUE_POLL_MAX_MS) : QUEUE_POLL_MS;
}

/** Parse `unknown | JSON string` layers until an object is found (bounded). */
function parseJsonObject(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4) return undefined;
  if (typeof value === "string") {
    try {
      return parseJsonObject(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Recognize Qoder's model-busy envelope and extract the retry hint.
 *
 * Envelope body shape (three nested JSON layers):
 *   {code:"403",message:"{\"code\":\"10605\",\"message\":\"{\\\"isQueued\\\":false,...}\",\"subCode\":\"RESOURCE_LIMIT\"}"}
 *
 * Only the documented 10605 code and the observed ready combination
 * (`isQueued:false` + `serviceAvailable:true`) are eligible. A real queue
 * (`isQueued:true`), missing flags, or any other code keep the previous
 * failure behavior. `subCode` is diagnostic only — it is not a retry signal.
 */
export function parseModelBusyRejection(body: unknown): ModelBusyQueueSnapshot | undefined {
  const outer = parseJsonObject(body);
  const busy = parseJsonObject(outer?.message);
  if (busy?.code !== MODEL_BUSY_CODE) return undefined;
  const queue = parseJsonObject(busy.message);
  if (!queue) return undefined;
  if (queue.isQueued !== false || queue.serviceAvailable !== true) return undefined;
  const seconds = queue.retryAfterSeconds;
  const retryAfterMs =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
  return { retryAfterMs };
}

/** Sleep that rejects as soon as the caller aborts. */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Resolve the model-busy retry budget from the host options.
 *
 * A caller-provided retry budget (including an explicit 0) wins; otherwise
 * retry twice, capped at qodercli's own recovery limit. Non-finite values fall
 * back to the default so the caps stay finite. `maxRetryDelayMs: 0` disables the
 * caller cap (pi's contract); the provider's own 5s cap still applies so a
 * positive retryAfterSeconds is never truncated to zero.
 */
export function resolveModelBusyLimits(options?: SimpleStreamOptions): {
  retries: number;
  maxWaitMs: number;
} {
  const requestedRetries = options?.maxRetries;
  const retries = Math.min(
    Math.max(
      0,
      typeof requestedRetries === "number" && Number.isFinite(requestedRetries)
        ? Math.floor(requestedRetries)
        : DEFAULT_MODEL_BUSY_RETRIES,
    ),
    MAX_MODEL_BUSY_RETRIES,
  );
  const requestedMaxWaitMs = options?.maxRetryDelayMs;
  const maxWaitMs =
    typeof requestedMaxWaitMs === "number" && Number.isFinite(requestedMaxWaitMs) && requestedMaxWaitMs > 0
      ? Math.min(MODEL_BUSY_MAX_WAIT_MS, requestedMaxWaitMs)
      : MODEL_BUSY_MAX_WAIT_MS;
  return { retries, maxWaitMs };
}

/**
 * Wait for a busy model exactly like qodercli's `wait()`: probe the queue
 * endpoint, and while it is not ready, sleep for the server's hint (bounded)
 * and probe again.
 *
 * A ready probe still honours the rejection's own hint (qodercli's `EKs` clamp),
 * so the retry keeps the server's pacing instead of hammering the model.
 *
 * The probe is an optimization, not a requirement: a probe that throws is never
 * re-probed (the endpoint is optional), so the wait degrades to the rejection's
 * own hint. The caller's abort signal still ends the wait.
 */
export async function awaitQoderQueue(
  status: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
  retryAfterMs = 0,
): Promise<void> {
  signal.throwIfAborted();
  // A hint longer than the poll cap means "come back later", not "spin now".
  if (retryAfterMs > QUEUE_POLL_MAX_MS) {
    await sleepWithAbort(retryAfterMs, signal);
    return;
  }
  let current: QoderQueueStatus | undefined;
  try {
    current = parseQueueStatus(await status(signal));
  } catch {
    // No usable probe: keep the old behaviour, one hint-based sleep.
    await sleepWithAbort(retryAfterMs, signal);
    return;
  }
  if (current && isQueueReady(current)) {
    if (retryAfterMs > 0) await sleepWithAbort(Math.max(QUEUE_POLL_MIN_MS, retryAfterMs), signal);
    return;
  }
  while (!isQueueReady(current)) {
    await sleepWithAbort(queuePollDelayMs(current), signal);
    try {
      current = parseQueueStatus(await status(signal));
    } catch {
      return;
    }
  }
}
