/**
 * Small shared helpers used across the protocol and auth layers.
 */

/** Escape a string for literal use inside a RegExp. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Per-stream buffer ceiling. Shared by the SSE line reader and the DSML parser
 * so both bounded-buffer guards use the same limit.
 */
export const MAX_STREAM_BUFFER_LENGTH = 8 * 1024 * 1024;

/**
 * Yield to the event loop so a long synchronous pass (SSE line parsing, body
 * encoding) does not monopolize Node's single thread.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
