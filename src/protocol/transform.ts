import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { ReasoningReplay } from "../qoder-settings.js";
import { stripDsmlResidue } from "./thinking.js";
import { createQoderToolCallIdMapper } from "./tool-call-id.js";

/** OpenAI-style tool definition sent to the Qoder API. */
interface QoderTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
}

/** OpenAI-style tool call within an assistant message. */
interface QoderToolCall {
  id?: string;
  type: "function";
  function: { name?: string; arguments: string };
}

type QoderTextPart = { type: "text"; text: string };
type QoderImagePart = { type: "image_url"; image_url: { url: string } };
type QoderContent = string | Array<QoderTextPart | QoderImagePart>;

/** OpenAI-style message sent to the Qoder API. */
interface QoderMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: QoderContent | null;
  /**
   * qodercli repeats an image-bearing `content` array under `contents`; the
   * gateway accepts either shape, and sending both is what the official client
   * does for vision turns.
   */
  contents?: Array<QoderTextPart | QoderImagePart>;
  tool_calls?: QoderToolCall[];
  tool_call_id?: string;
  /** qodercli marks a failed tool result so the model can tell it from success. */
  is_error?: boolean;
  /**
   * Prior-turn reasoning, sent as a top-level field exactly like the official
   * qodercli does (`reasoning_content` on the assistant message). Never inline
   * thinking as `<thinking>…</thinking>` text inside `content` — upstream
   * reasoning models mis-parse that in multi-turn history and can degenerate
   * into empty "reasoning-only" turns (#8838-class failures).
   */
  reasoning_content?: string;
  /**
   * Opaque upstream signature that must be echoed back with replayed reasoning
   * (pi stores it as `thinkingSignature`); qodercli forwards it unchanged.
   */
  reasoning_content_signature?: string;
  /**
   * qodercli's structured reasoning channel, used for redacted reasoning whose
   * encrypted payload has to be replayed verbatim.
   */
  reasoning_item?: {
    type: string;
    /** Plain reasoning text qodercli repeats alongside `reasoning_content`. */
    summary?: Array<{ type: string; text: string }>;
    /** Opaque payload for redacted reasoning. */
    encrypted_content?: string;
  };
}

export function contentToText(content: unknown, separator = ""): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      if ("text" in part && typeof part.text === "string") return part.text;
      if ("thinking" in part && typeof part.thinking === "string") return part.thinking;
      return "";
    })
    .join(separator);
}

export function getContentText(msg: Message): string {
  return contentToText(msg.content);
}

/** The image blocks of a message, in order. Empty when there are none. */
function getContentImages(msg: Message): ImageContent[] {
  if (!Array.isArray(msg.content)) return [];
  return msg.content.filter((c): c is ImageContent => c.type === "image");
}

/** Inline an image block as an OpenAI-style `image_url` data URI part. */
function toImagePart(img: ImageContent): QoderImagePart {
  return { type: "image_url", image_url: { url: `data:${img.mimeType};base64,${img.data}` } };
}

export function transformTools(tools: Tool[]): QoderTool[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

/**
 * Map pi conversation history onto Qoder's OpenAI-shaped messages.
 *
 * `replayReasoning` decides how much prior assistant thinking is sent back:
 * - `none` (default): drop it. Each replayed thinking token is billed again on
 *   every following round; session reviews showed 45-65% of the prompt tokens
 *   in reasoning-heavy sessions were old thinking.
 * - `last`: keep only the most recent assistant turn's reasoning, which is the
 *   one belonging to the still-open tool round.
 * - `all`: qodercli-compatible behavior, replay everything.
 */
export function transformMessagesForQoder(
  messages: Message[],
  replayReasoning: ReasoningReplay = "none",
): QoderMessage[] {
  const normalizedMessages: QoderMessage[] = [];

  // Qoder rejects tool call IDs outside `^[a-zA-Z0-9_-]{1,64}$`; pi's OpenAI
  // Responses adapter produces internal IDs containing `|`. Rewrite them for
  // the wire only. The drop/validation sets below intentionally keep comparing
  // raw internal IDs: filtering runs before mapping on both sides.
  const mapToolCallId = createQoderToolCallIdMapper();

  // Every tool result must refer to exactly one tool call declared by an
  // earlier assistant message. Agent history can contain orphaned results
  // after compaction, recovery, or an interrupted tool round; forwarding one
  // makes Qoder reject the entire next request with "tool must follow a
  // message with tool_calls". Track declarations while preserving order so
  // malformed history is repaired at the protocol boundary.
  const declaredToolCallIds = new Set<string>();
  // Dropping an assistant turn (below) also invalidates its tool calls: the
  // result that follows would refer to a tool_calls entry that is no longer in
  // the request, and upstreams reject that with "tool must follow a message
  // with tool_calls".
  const droppedToolCallIds = new Set<string>();
  const emittedToolResultIds = new Set<string>();

  // Pre-scan declarations so an orphan result that appears before a valid
  // assistant tool-call is still rejected. If a caller supplies only a
  // standalone toolResult (a useful unit-level/legacy input), leave it
  // compatible with the previous transformer behavior.
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray((msg as AssistantMessage).content)) continue;

    const assistant = msg as AssistantMessage;
    const destination =
      assistant.stopReason === "error" || assistant.stopReason === "aborted" ? droppedToolCallIds : declaredToolCallIds;
    for (const block of assistant.content) {
      if (block.type === "toolCall" && (block as ToolCall).id) {
        destination.add((block as ToolCall).id);
      }
    }
  }

  // Index of the final assistant turn, for `replayReasoning: "last"`.
  let lastAssistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistantIndex = i;
      break;
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    // Error/aborted assistant turns are omitted entirely. Their tool calls are
    // therefore not added to declaredToolCallIds, so any following results are
    // filtered by the validation below.
    if (
      msg.role === "assistant" &&
      ((msg as AssistantMessage).stopReason === "error" || (msg as AssistantMessage).stopReason === "aborted")
    ) {
      continue;
    }

    if (msg.role === "user") {
      let content: QoderContent = "";
      let parts: Array<QoderTextPart | QoderImagePart> | undefined;
      if (typeof msg.content === "string") {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        // qodercli always sends a parts array for array-shaped content (its
        // `_5s()` maps over the parts and never collapses them to a string), and
        // only a parts array can carry the prompt-cache marker on its last
        // text/image part. Collapsing to a string would diverge from the client
        // and cost the prompt cache on every plain text turn.
        parts = msg.content
          .map((c): QoderTextPart | QoderImagePart | null => {
            if (c.type === "text") {
              return { type: "text", text: (c as TextContent).text };
            }
            if (c.type === "image") {
              return toImagePart(c as ImageContent);
            }
            return null;
          })
          .filter((p): p is QoderTextPart | QoderImagePart => p !== null);
        content = parts;
      }
      // qodercli repeats an image-bearing parts array under `contents` as well as
      // `content` (see its `_5s()`); the gateway accepts either shape, and a
      // vision turn is sent in both by the official client. Plain text messages
      // stay a bare string so the body is unchanged for the common case.
      normalizedMessages.push(parts ? { role: "user", content: parts, contents: parts } : { role: "user", content });
    } else if (msg.role === "assistant") {
      const am = msg as AssistantMessage;
      let content = "";
      let reasoningContent = "";
      let reasoningSignature = "";
      // Redacted thinking keeps its opaque payload in the signature with no text.
      let redactedReasoning = "";
      const toolCalls: QoderToolCall[] = [];

      if (Array.isArray(am.content)) {
        for (const block of am.content) {
          if (block.type === "text") {
            content += (block as TextContent).text;
          } else if (block.type === "thinking") {
            // The official qodercli sends prior reasoning as a top-level
            // `reasoning_content` field and keeps the text content free of
            // inline `<thinking>` wrappers. Mirror that: inlining the tags can
            // make upstream reasoning models degenerate into empty
            // "reasoning-only" turns on later calls. Stored text may also
            // contain leaked DSML markup, which must not be replayed.
            const thinking = block as ThinkingContent;
            if (thinking.redacted) {
              // pi's contract for redacted reasoning: no text, opaque payload in
              // the signature. Replay it as qodercli's reasoning_item instead of
              // pretending it was visible thinking.
              redactedReasoning ||= thinking.thinkingSignature ?? "";
            } else {
              reasoningContent += stripDsmlResidue(thinking.thinking);
              reasoningSignature ||= thinking.thinkingSignature ?? "";
            }
          } else if (block.type === "toolCall") {
            const tc = block as ToolCall;
            toolCalls.push({
              id: mapToolCallId(tc.id),
              type: "function",
              function: {
                name: tc.name,
                arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments),
              },
            });
          }
        }
      } else {
        content = am.content || "";
      }

      // Qoder's gateway drops assistant messages whose content is null, which
      // orphans the following tool_result and makes dmodel/ultimate upstreams
      // reject the request ("tool must follow a message with tool_calls").
      // When an assistant turn has tool calls or reasoning but no visible
      // text, inject a placeholder so the gateway keeps the message and its
      // reasoning history.
      const mapped: QoderMessage = {
        role: "assistant",
        content:
          content || (toolCalls.length > 0 || reasoningContent || redactedReasoning || reasoningSignature ? " " : null),
      };
      // Reasoning is replayed only when the policy allows it. `reasoningContent`
      // is still computed above so the placeholder decision does not change
      // when replay is off.
      const keepReasoning = replayReasoning === "all" || (replayReasoning === "last" && i === lastAssistantIndex);
      if (reasoningContent && keepReasoning) {
        mapped.reasoning_content = reasoningContent;
        // qodercli sends the same text twice: flat `reasoning_content` plus the
        // structured `reasoning_item.summary` (a captured 1.1.106 tool round has
        // both). Upstreams that read only the structured channel therefore still
        // see the reasoning they are continuing.
        mapped.reasoning_item = {
          type: "reasoning",
          summary: [{ type: "summary_text", text: reasoningContent }],
        };
        // The signature only means something together with its reasoning.
        if (reasoningSignature) mapped.reasoning_content_signature = reasoningSignature;
      }
      // Redacted reasoning has no readable text but still must be replayed: the
      // opaque payload is all the upstream has to recognise the turn, so it goes
      // back as qodercli's `reasoning_item.encrypted_content` independent of the
      // text-replay policy (there is no readable text to save credits on).
      if (redactedReasoning && keepReasoning) {
        mapped.reasoning_item = { type: "reasoning", encrypted_content: redactedReasoning };
      }
      if (toolCalls.length > 0) {
        mapped.tool_calls = toolCalls;
      }
      normalizedMessages.push(mapped);
    } else if (msg.role === "toolResult") {
      // Consume the whole run of consecutive tool results before emitting the
      // images they returned. A `tool` message can only carry text, so tool
      // images have to ride on a following `user` message; emitting one per
      // result would interrupt the tool replies, and upstreams reject an
      // assistant `tool_calls` turn whose replies are split ("insufficient tool
      // messages following tool_calls message"). Instead emit every `tool`
      // reply first, collect the images, and append a single `user` message
      // after the run — the shape pi-ai's OpenAI provider uses.
      //
      // pi's `read` tool returns a text note plus an `image` block for
      // png/jpg/gif/webp/bmp, and screenshot tools do the same. getContentText()
      // maps every non-text block to "", so before this the images were dropped
      // silently: the TUI rendered the picture while the model received only
      // "Read image file [image/png]" and reported that it could not see
      // images. The leading label keeps the model from reading a bare image as
      // something the human just sent.
      const imageBlocks: QoderImagePart[] = [];
      let j = i;
      for (; j < messages.length; j++) {
        const trMsg = messages[j];
        if (trMsg.role !== "toolResult") break;
        const tr = trMsg as ToolResultMessage;

        // Qoder requires every tool result to follow a matching assistant
        // tool_calls entry. Repair malformed or partially recovered agent
        // history before it reaches the upstream API.
        const toolCallId = tr.toolCallId;
        if (droppedToolCallIds.has(toolCallId)) continue;
        if (
          declaredToolCallIds.size > 0 &&
          (!declaredToolCallIds.has(toolCallId) || emittedToolResultIds.has(toolCallId))
        ) {
          continue;
        }
        if (declaredToolCallIds.has(toolCallId)) emittedToolResultIds.add(toolCallId);

        normalizedMessages.push({
          role: "tool",
          tool_call_id: mapToolCallId(toolCallId),
          content: getContentText(tr),
          ...(tr.isError ? { is_error: true } : {}),
        });
        for (const img of getContentImages(tr)) {
          imageBlocks.push(toImagePart(img));
        }
      }
      i = j - 1;

      if (imageBlocks.length > 0) {
        const parts: Array<QoderTextPart | QoderImagePart> = [
          {
            type: "text",
            text: `[${imageBlocks.length} image${imageBlocks.length === 1 ? "" : "s"} returned by the previous tool call]`,
          },
          ...imageBlocks,
        ];
        // qodercli sends image-bearing parts under both `content` and `contents`.
        normalizedMessages.push({ role: "user", content: parts, contents: parts });
      }
    }
  }

  return normalizedMessages;
}
