import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getQoderStatePath } from "./home.js";

/**
 * Size cap for the diagnostic log. Entries are appended to a file instead of
 * stderr so the TUI is never polluted; once the file exceeds this bound the
 * oldest half is dropped, keeping the newest diagnostics.
 */
export const DEBUG_LOG_MAX_BYTES = 128 * 1024;
/** Per-entry cap so a huge error payload cannot crowd out the whole log. */
const DEBUG_LOG_MAX_ENTRY_CHARS = 4000;

/** Absolute path of the bounded diagnostic log file. */
export function getQoderDebugLogPath(): string {
  return getQoderStatePath("qoder-debug.log");
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  if (typeof error === "string") return error;
  try {
    const json = JSON.stringify(error);
    if (json !== undefined) return json;
  } catch {
    // Fall through to String() for circular/unserializable values.
  }
  return String(error);
}

function formatEntry(message: string, error?: unknown): string {
  const header = `[${new Date().toISOString()}] [pi-provider-qoder] ${message}`;
  const body = error === undefined ? header : `${header}\n${formatError(error)}`;
  return body.length > DEBUG_LOG_MAX_ENTRY_CHARS
    ? `${body.slice(0, DEBUG_LOG_MAX_ENTRY_CHARS)}\n…(truncated)\n`
    : `${body}\n`;
}

/** Drop the oldest half of the log once it passes the cap, at a line boundary. */
function trimLog(path: string): void {
  if (statSync(path).size <= DEBUG_LOG_MAX_BYTES) return;
  const content = readFileSync(path);
  const keepBytes = Math.floor(DEBUG_LOG_MAX_BYTES / 2);
  let tail = content.subarray(Math.max(0, content.length - keepBytes));
  const newline = tail.indexOf(0x0a);
  tail = newline >= 0 ? tail.subarray(newline + 1) : Buffer.alloc(0);
  writeFileSync(path, tail);
}

/**
 * Diagnostic logging for best-effort paths.
 *
 * Several code paths intentionally swallow errors (catalog refresh, env PAT
 * exchange fallthrough, token refresh, userinfo lookup, run finishing). Logging
 * them to a bounded file keeps normal runs quiet and the TUI clean while making
 * failures diagnosable. Enabled by setting `QODER_DEBUG=1` in the environment.
 */
export function debugLog(message: string, error?: unknown): void {
  const flag = process.env.QODER_DEBUG?.trim().toLowerCase();
  if (!flag || flag === "0" || flag === "false" || flag === "off") return;
  try {
    const path = getQoderDebugLogPath();
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, formatEntry(message, error), "utf8");
    trimLog(path);
  } catch {
    // Diagnostics must never break a session or fall back to the TUI.
  }
}
