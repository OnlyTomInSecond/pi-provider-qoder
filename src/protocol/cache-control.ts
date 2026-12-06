/**
 * Prompt-cache marker placement, mirroring qodercli's `gzA()`.
 *
 * qodercli always tags the tail of the prompt with `cache_control: {type:
 * "ephemeral"}` so the server can cache everything up to the newest turn. A
 * captured 1.1.106 tool round carries the marker on the last `tool` message:
 *
 *   {"role":"tool","content":"…","tool_call_id":"…","cache_control":{"type":"ephemeral"}}
 *
 * The rule qodercli applies:
 *  - the last message is a `tool` reply  -> mark that message;
 *  - otherwise its last `text`/`image` part is marked (system/user/assistant);
 *  - a message whose content is a plain string carries no part to mark, so it
 *    is left as is.
 *
 * `skipTail` mirrors qodercli's `skipCacheWrite`: some auxiliary calls opt out.
 */

/** Part types qodercli is allowed to attach a cache marker to. */
const MARKABLE_PART_TYPES = new Set(["text", "image_url"]);

/** The subset of a wire message this module needs. */
export interface CacheMarkerMessage {
  role: string;
  content?: unknown;
  /** qodercli repeats an image-bearing parts array under both keys. */
  contents?: unknown;
  cache_control?: { type: string };
}

/**
 * Return a copy of `messages` with qodercli's prompt-cache marker placed on the
 * conversation tail. The input array and its objects are never mutated.
 */
export function markPromptCacheTail<T extends CacheMarkerMessage>(messages: readonly T[], skipTail = false): T[] {
  if (messages.length === 0) return [];
  const index = skipTail ? messages.length - 2 : messages.length - 1;
  if (index < 0) return [...messages];

  const tail = messages[index];

  if (tail.role === "tool") {
    const next: T[] = [...messages];
    next[index] = { ...tail, cache_control: { type: "ephemeral" } };
    return next;
  }

  if (typeof tail.content === "string" || !Array.isArray(tail.content)) return [...messages];

  let partIndex = -1;
  for (let i = tail.content.length - 1; i >= 0; i--) {
    const part = tail.content[i] as { type?: string } | null;
    if (part?.type && MARKABLE_PART_TYPES.has(part.type)) {
      partIndex = i;
      break;
    }
  }
  if (partIndex === -1) return [...messages];

  const markedContent = (tail.content as Array<Record<string, unknown>>).map((part, i) =>
    i === partIndex ? { ...part, cache_control: { type: "ephemeral" } } : part,
  );
  const next: T[] = [...messages];
  next[index] = {
    ...tail,
    content: markedContent,
    // qodercli builds `content` and `contents` from the same parts array
    // (`_5s()` returns `{content: t, contents: t}`), so the marker shows up on
    // both copies; leaving one unmarked here would silently split the shape.
    ...(Array.isArray(tail.contents) ? { contents: markedContent } : {}),
  } as T;
  return next;
}
