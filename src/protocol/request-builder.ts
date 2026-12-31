import crypto from "node:crypto";
import {
  type Api,
  clampThinkingLevel,
  getCurrentSystemMessage,
  getSystemMessageText,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type TranscriptContext,
  withoutInitialSystemMessage,
} from "@earendil-works/pi-ai";
import type { QoderIdentity } from "../auth/oauth.js";
import type { QoderModelEntry } from "../catalog.js";
import { resolveMaxOutputTokens, resolveReasoningReplay } from "../qoder-settings.js";
import { getQoderSessionType, type QoderMode } from "../region.js";
import { markPromptCacheTail } from "./cache-control.js";
import { getQoderRunIdentity } from "./run-state.js";
import { contentToText, transformMessagesForQoder, transformTools } from "./transform.js";

/** Private option used only between the initial stream and its one resume attempt. */
export const QODER_RESUME_ATTEMPT = "__qoderResumeAttempt";

/** Maximum length of Qoder's `session_id` (upstream `prompt_cache_key`). */
const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

type InternalStreamOptions = SimpleStreamOptions & Record<string, unknown>;

/** True while running the internal continuation of a timed-out stream. */
export function isResumeAttempt(options?: SimpleStreamOptions): boolean {
  return (options as InternalStreamOptions | undefined)?.[QODER_RESUME_ATTEMPT] === 1;
}

function stableHash(...inputs: string[]): string {
  return crypto.createHash("sha256").update(inputs.join("\0")).digest("hex").slice(0, 16);
}

/** Gap for injecting the clock during a tool round, in addition to user turns. */
export const REQUEST_TIME_GAP_MS = 10 * 60_000;

/** UTC timestamp with second precision for the per-request tail message. */
function requestTimeText(now: number): string {
  return `Current time (UTC): ${new Date(now).toISOString().slice(0, 19)}Z`;
}

/** Start time of the latest assistant request in the transcript, if any. */
function lastRequestAt(messages: TranscriptContext["messages"]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; timestamp?: number };
    if (message.role === "assistant" && typeof message.timestamp === "number" && message.timestamp > 0) {
      return message.timestamp;
    }
  }
  return undefined;
}

/**
 * Resolve the bounded prompt-cache key, preserving it across an internal resume.
 *
 * When the host supplies no `sessionId`, the fallback is derived from
 * `fallbackSeed` (the conversation's system prompt + first user turn) instead
 * of a fresh UUID: a per-request random id defeats both upstream prompt-cache
 * affinity and the run coalescing in run-state.ts.
 */
function resolveSessionID(
  userID: string,
  qoderModel: string,
  options?: SimpleStreamOptions,
  fallbackSeed = "",
): string {
  const supplied = options?.sessionId;
  if (isResumeAttempt(options) && supplied) return supplied;
  if (!supplied) {
    return `qoder-session-${stableHash("qoder-session", userID, qoderModel, fallbackSeed)}`;
  }

  const readable = `qoder-session-${userID}-${qoderModel}-${supplied}`;
  return readable.length <= MAX_PROMPT_CACHE_KEY_LENGTH
    ? readable
    : `qoder-session-${stableHash("qoder-session", userID, qoderModel, supplied)}`;
}

interface QoderChatRequestInput {
  model: Model<Api>;
  context: TranscriptContext;
  options?: SimpleStreamOptions;
  providerMode: QoderMode;
  /** Catalog/static config for `model.id`; `key` must be present. */
  modelConfig: QoderModelEntry;
  identity: QoderIdentity;
}

interface QoderChatRequest {
  /** Logical JSON payload seen by `onPayload` and COSY signing. */
  body: Record<string, unknown>;
  /** Upstream model key sent to the gateway (`model_config.key`). */
  upstreamModel: string;
  /** Session id forwarded as `prompt_cache_key`; stable across a resume. */
  sessionID: string;
}

/** Resolve the output cap from our default and any host/pi limits. */
function resolveMaxTokens(model: Model<Api>, options?: SimpleStreamOptions): number {
  // Default to qodercli 1.2.7's 64K (configurable via `/qoder-settings output`).
  // The model metadata and the caller can still lower it (e.g. compaction).
  let maxTokens = resolveMaxOutputTokens();
  for (const limit of [model.maxTokens, options?.maxTokens]) {
    if (limit === undefined) continue;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("Qoder maxTokens must be a positive integer");
    maxTokens = Math.min(maxTokens, limit);
  }
  return maxTokens;
}

/**
 * Map pi's thinking level (`options.reasoning`) to Qoder's request fields.
 *
 * Confirmed from @qoder-ai/qodercli: the chat body carries `reasoning_effort`
 * ("none"|"low"|"medium"|"high"|"xhigh"|"max") and `enable_thinking` (bool)
 * inside `parameters`, alongside `max_tokens`. This mirrors the pi-ai OpenAI
 * provider: clamp the requested level to what the model advertises via
 * `thinkingLevelMap`, then map to the upstream effort name.
 */
function buildParameters(
  model: Model<Api>,
  modelConfig: QoderModelEntry,
  options?: SimpleStreamOptions,
): { parameters: Record<string, unknown>; thinkingEnabled: boolean } {
  const parameters: Record<string, unknown> = {
    max_tokens: resolveMaxTokens(model, options),
    // qodercli's `context_length` reports the context window the model was
    // configured with (its `max_input_tokens`). Ours is the tier pi compacts at,
    // which is what this plugin already tells the gateway through model_config;
    // keep both consistent so a request never claims a tier it is not using.
    context_length: model.contextWindow,
  };
  if (options?.temperature !== undefined) parameters.temperature = options.temperature;
  // Only when the host asks for it: pi's `none` maps to qodercli's tool_choice.
  if (options?.toolChoice) parameters.tool_choice = options.toolChoice;

  const requestedLevel = options?.reasoning;

  // Normalize every host's "thinking off" signal into one flag. pi and OMP both
  // resolve level "off" to `reasoning: undefined`; OMP's fork also sets
  // `disableReasoning` / `forceReasoningOff`; `false` / `"off"` cover older
  // hosts. When off, skip clamping so the request never snaps back up to a
  // concrete level.
  const extOptions = options as
    | (SimpleStreamOptions & { disableReasoning?: boolean; forceReasoningOff?: boolean })
    | undefined;
  const explicitlyOff =
    extOptions?.disableReasoning === true ||
    extOptions?.forceReasoningOff === true ||
    (requestedLevel as unknown) === false ||
    (requestedLevel as unknown) === "off";
  const clamped = !explicitlyOff && requestedLevel ? clampThinkingLevel(model, requestedLevel) : undefined;
  const reasoningLevel = clamped === "off" ? undefined : clamped;

  if (!reasoningLevel) {
    // Explicitly disable thinking. `enable_thinking: false` alone is not enough:
    // qodercli also sends `reasoning_effort: "none"` (and flips
    // `model_config.is_reasoning`), otherwise the gateway still routes the
    // reasoning model as reasoning-enabled.
    //
    // Exception: when the catalog positively shows the model has no disabled
    // branch (effort-based thinking_config without `disabled`, or
    // thinkingLevelMap pinning `off` to null), some upstreams reject
    // `reasoning_effort: "none"` outright (Sonus: 400 "Unsupported value:
    // 'none'"). For those, omit the effort signal — the request stays valid and
    // `enable_thinking: false` is the strongest disable the upstream accepts.
    // With no catalog signal either way (static fallback / tests), keep sending
    // "none".
    parameters.enable_thinking = false;
    const tc = modelConfig.thinking_config;
    const lacksDisabledBranch = (tc?.enabled?.efforts && !tc.disabled) || model.thinkingLevelMap?.off === null;
    if (!lacksDisabledBranch) {
      parameters.reasoning_effort = "none";
    }
    return { parameters, thinkingEnabled: false };
  }

  parameters.enable_thinking = true;
  // Effort-based models advertise concrete effort names in the map
  // (low/medium/xhigh/max). Toggle-only models map every level to
  // "enabled"/"disabled" and accept no effort value — only the on/off switch
  // matters, so we send enable_thinking alone.
  const mapped = model.thinkingLevelMap?.[reasoningLevel];
  const effort = mapped && mapped !== "enabled" && mapped !== "disabled" ? mapped : reasoningLevel;
  // Only send reasoning_effort when the upstream model actually exposes effort
  // levels (thinking_config.enabled.efforts).
  if (modelConfig.thinking_config?.enabled?.efforts && typeof effort === "string") {
    parameters.reasoning_effort = effort;
  }
  return { parameters, thinkingEnabled: true };
}

/**
 * Project the catalog entry onto the model_config shape qodercli posts.
 *
 * The catalog entry is not the wire object: qodercli's `model_config` is
 * `{key, display_name, model, is_vl, is_reasoning, max_input_tokens, source,
 * format, api_key, url}`. Forwarding the raw entry instead (as this plugin used
 * to) ships fields the client never sends — `context_config`,
 * `thinking_config`, `enable`, `price_factor` — and omits ones it always sends
 * (`model: ""`, `format`, `source`, `api_key`, `url`).
 *
 * `is_reasoning` is decided by the caller, because the gateway routes a model as
 * reasoning-enabled from this flag and it must agree with `enable_thinking`.
 */

/**
 * qodercli's `Lm.isEnabled(model, config)`: reasoning capability is true when
 * either `is_reasoning` is set or `thinking_config` advertises non-`none`
 * efforts, and the wire `model_config.is_reasoning` is that capability ANDed
 * with the request's thinking switch. Some catalog entries (e.g. Kimi-Pro on
 * `kmodel_latest`) publish `is_reasoning: false` alongside effort levels; ANDing
 * with `modelConfig.is_reasoning` alone marked those requests non-reasoning
 * while still sending `enable_thinking: true`.
 */
function isReasoningSupported(modelConfig: QoderModelEntry): boolean {
  if (modelConfig.is_reasoning) return true;
  const efforts = modelConfig.thinking_config?.enabled?.efforts;
  return !!efforts && Object.keys(efforts).some((effort) => effort !== "none");
}
function projectQoderModelConfig(
  modelConfig: QoderModelEntry,
  options: { isReasoning: boolean },
): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    key: modelConfig.key,
    // qodercli falls back to its local-machine marker for a custom model and
    // an empty string for a catalog one; there is no custom-model path here.
    model: "",
    is_vl: modelConfig.is_vl === true,
    is_reasoning: options.isReasoning,
  };
  if (typeof modelConfig.display_name === "string") projected.display_name = modelConfig.display_name;
  if (typeof modelConfig.max_input_tokens === "number") projected.max_input_tokens = modelConfig.max_input_tokens;
  projected.source = typeof modelConfig.source === "string" ? modelConfig.source : "system";
  projected.format = "openai";
  projected.api_key = "";
  projected.url = "";
  return projected;
}

/**
 * Build the logical Qoder chat payload for one model round.
 *
 * Pure with respect to I/O: identity and model config are resolved by the
 * caller, so the resulting body can be asserted directly in tests instead of
 * being decoded out of the wire-encoded request.
 */
export function buildQoderChatRequest(input: QoderChatRequestInput): QoderChatRequest {
  const { model, context, options, providerMode, modelConfig, identity } = input;
  const qoderModel = modelConfig.key;
  if (!qoderModel) throw new Error(`Unknown Qoder model id: ${model.id}`);

  // 0.99.x passes a normalized TranscriptContext: the system prompt and tool
  // declarations are folded into the transcript's leading system message
  // instead of being top-level fields. Read them back with the transcript
  // helpers, and strip that system message from the list before mapping history
  // to Qoder's OpenAI-shaped messages. The resolved prompt is then sent as one
  // leading system message.
  const transcriptMessages = withoutInitialSystemMessage(context.messages);
  // A timeout continuation must see the partial reasoning it is continuing;
  // replaying it costs one request and only happens after a failed stream.
  const replayReasoning = isResumeAttempt(options) ? "all" : resolveReasoningReplay();
  const normalizedMessages = transformMessagesForQoder(transcriptMessages, replayReasoning);
  // Resolve the current prompt and tool set in a single transcript pass:
  // getCurrentSystemPrompt() would re-walk the messages (and re-resolve the
  // tools internally) on top of the getCurrentTools() call below.
  //
  // The leading system message is the only proof that the host folded
  // `systemPrompt` and `tools` into the transcript. Some hosts that export the
  // >=0.86 transcript toolkit still pass a flat Context (omp 18.12.x does), so
  // when no folded system message exists fall back to the flat fields instead
  // of silently sending an empty prompt and `tools: []`.
  const currentSystem = getCurrentSystemMessage(context.messages);
  const flatContext = context as TranscriptContext & { systemPrompt?: unknown; tools?: Tool[] };
  const systemText = currentSystem
    ? getSystemMessageText(currentSystem)
    : contentToText(flatContext.systemPrompt ?? "");

  // qodercli's `bld()`: the LAST user message, its text parts joined with no
  // separator (images excluded). Feeds chat_context.text /
  // extra.originalContent and the run name.
  let lastUserText = "";
  for (let i = normalizedMessages.length - 1; i >= 0; i--) {
    if (normalizedMessages[i].role === "user") {
      lastUserText = contentToText(normalizedMessages[i].content);
      break;
    }
  }

  // Use a stable session id when pi provides one (per agent session) so the
  // Qoder server can maintain prompt cache affinity across consecutive
  // requests. Qoder forwards session_id as prompt_cache_key upstream. Without a
  // host session id, derive one from the conversation's opening turns so
  // consecutive tool rounds keep the same affinity and run identity.
  const fallbackSeed = `${systemText}\0${contentToText(normalizedMessages[0]?.content ?? "")}`;
  const sessionID = resolveSessionID(identity.userID, qoderModel, options, fallbackSeed);

  const currentTools = currentSystem?.toolsAdded ?? flatContext.tools ?? [];
  const toolsRaw = currentTools.length > 0 ? transformTools(currentTools) : undefined;
  const { parameters, thinkingEnabled } = buildParameters(model, modelConfig, options);
  const reasoningActive = thinkingEnabled && isReasoningSupported(modelConfig);
  // qodercli 1.2.7 sends preserve_thinking alongside reasoning_content; tell
  // the gateway explicitly whether prior thinking is part of this prompt.
  parameters.preserve_thinking = replayReasoning !== "none";

  // Qoder groups billing/records per agentic "run". qodercli keeps one
  // request_set_id + business.id per run (created at run start, threaded through
  // every tool round/retry/subagent); infer the run boundary from the message
  // tail and reuse the run identity.
  const { requestSetId, business } = getQoderRunIdentity({
    mode: providerMode,
    model: qoderModel,
    sessionId: sessionID,
    messages: normalizedMessages,
    lastUserText,
    resume: isResumeAttempt(options),
    product: "cli",
  });
  const requestID = crypto.randomUUID();
  const now = Date.now();
  const previousRequestAt = lastRequestAt(context.messages);
  const lastTranscriptRole = context.messages.at(-1)?.role;
  // Keep the clock at the very tail (and out of the persisted history) so
  // long-running tasks know the current time without invalidating the prefix.
  // User turns always get it; during tool rounds it is refreshed only after a
  // long gap so concurrent tool batches do not add a tiny message every call.
  const injectTime =
    lastTranscriptRole === "user" || previousRequestAt === undefined || now - previousRequestAt >= REQUEST_TIME_GAP_MS;
  const wireMessages = [
    ...(systemText ? [{ role: "system", content: systemText }] : []),
    ...normalizedMessages,
    ...(injectTime ? [{ role: "user", content: [{ type: "text", text: requestTimeText(now) }] }] : []),
  ];

  const body: Record<string, unknown> = {
    // request_id / chat_record_id are per-request (qodercli sets
    // chat_record_id = request_id); request_set_id is the run-scoped id.
    request_id: requestID,
    request_set_id: requestSetId,
    chat_record_id: requestID,
    session_id: sessionID,
    stream: true,
    chat_task: "FREE_INPUT",
    is_reply: true,
    is_retry: isResumeAttempt(options),
    source: 1,
    version: "3",
    // qodercli's own default per build: `qoderclicn` for the CN client,
    // `qodercli` for the global one.
    session_type: getQoderSessionType(providerMode),
    agent_id: "agent_common",
    task_id: "common",
    aliyun_user_type: "",
    // qodercli's `resolveSystem()`: the transcript's leading system messages,
    // folded into one string. The gateway additionally honors the leading
    // role:system message below, which is what the model actually reads.
    system: systemText,
    // qodercli's `lAt()` marks the prompt tail with a prompt-cache marker
    // (`{cache_control:{type:"ephemeral"}}`) right before sending, so the server
    // can reuse everything up to the newest turn. A captured 1.1.106 tool round
    // carries it on the last `tool` message.
    messages: markPromptCacheTail(wireMessages),
    tools: toolsRaw || [],
    parameters,
    chat_context: {
      chatPrompt: "",
      imageUrls: null,
      extra: {
        context: [],
        modelConfig: {
          key: qoderModel,
          is_reasoning: reasoningActive,
        },
        originalContent: lastUserText,
      },
      features: [],
      text: lastUserText,
    },
    // qodercli's model_config, not the raw catalog entry: the extra catalog keys
    // (context_config, thinking_config, enable, price_factor) are not part of the
    // client's wire shape, and is_reasoning must agree with enable_thinking.
    model_config: projectQoderModelConfig(modelConfig, {
      isReasoning: reasoningActive,
    }),
    // Stable per run: same id/name/begin_at across the run's requests; stage
    // advances init -> start -> processing like qodercli's lifecycle.
    business,
  };

  return { body, upstreamModel: qoderModel, sessionID };
}
