import {
  type Api,
  type Context,
  type Model,
  normalizeContext,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type QoderModelEntry, staticModels } from "../catalog.js";
import {
  buildQoderChatRequest,
  isResumeAttempt,
  QODER_RESUME_ATTEMPT,
  REQUEST_TIME_GAP_MS,
} from "../protocol/request-builder.js";
import { clearQoderRunRegistry, getQoderRunIdentity } from "../protocol/run-state.js";
import { clearQoderSettingsCache, writeQoderSettings } from "../qoder-settings.js";

const lite = staticModels.find((model) => model.id === "Lite") as Model<Api>;
const ultimate = staticModels.find((model) => model.id === "Ultimate") as Model<Api>;
const identity = { userID: "user-1", name: "Test", email: "t@example.com", machineID: "machine-1" };

function makeContext(systemPrompt = "", tools: Context["tools"] = [], userText = "hi"): TranscriptContext {
  return normalizeContext({
    systemPrompt,
    messages: [{ role: "user", content: userText }],
    tools,
  } as unknown as Context);
}

function build(
  options?: SimpleStreamOptions,
  model: Model<Api> = lite,
  entry: QoderModelEntry = { key: "lite" },
  context: TranscriptContext = makeContext(),
) {
  return buildQoderChatRequest({
    model,
    context,
    options,
    providerMode: "global",
    modelConfig: entry,
    identity,
  });
}

afterEach(() => {
  vi.useRealTimers();
  clearQoderRunRegistry();
  clearQoderSettingsCache();
  writeQoderSettings({});
});

describe("buildQoderChatRequest", () => {
  it("injects the system prompt as a leading system message", () => {
    const request = build(undefined, lite, { key: "lite" }, makeContext("you are helpful"));
    const messages = request.body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: "system", content: "you are helpful" });
  });

  it("disables thinking when the model has no reasoning support", () => {
    const request = build();
    const parameters = request.body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(false);
    // No catalog signal either way: qodercli also sends reasoning_effort
    // "none" to switch the gateway off the reasoning path.
    expect(parameters.reasoning_effort).toBe("none");
    expect(parameters.max_tokens).toBe(64_000);
  });

  it("raises the output cap through QODER_MAX_OUTPUT_TOKENS", () => {
    const model = { ...lite, maxTokens: 131072 } as Model<Api>;
    const request = build({ env: { QODER_MAX_OUTPUT_TOKENS: "65536" } }, model);
    expect((request.body.parameters as Record<string, unknown>).max_tokens).toBe(65536);
  });

  it("ignores an out-of-range QODER_MAX_OUTPUT_TOKENS", () => {
    for (const value of ["0", "-1", "200000", "nope"]) {
      const request = build({ env: { QODER_MAX_OUTPUT_TOKENS: value } });
      expect((request.body.parameters as Record<string, unknown>).max_tokens).toBe(64_000);
    }
  });

  it("does not replay prior reasoning by default", () => {
    const context = normalizeContext({
      systemPrompt: "",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private plan" },
            { type: "text", text: "done" },
          ],
        },
        { role: "user", content: "again" },
      ],
      tools: [],
    } as unknown as Context);
    const request = build(undefined, lite, { key: "lite" }, context);
    expect(JSON.stringify(request.body.messages)).not.toContain("private plan");
  });

  it("replays prior reasoning when QODER_REPLAY_REASONING=all", () => {
    const context = normalizeContext({
      systemPrompt: "",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private plan" },
            { type: "text", text: "done" },
          ],
        },
        { role: "user", content: "again" },
      ],
      tools: [],
    } as unknown as Context);
    const request = build({ env: { QODER_REPLAY_REASONING: "all" } }, lite, { key: "lite" }, context);
    expect(JSON.stringify(request.body.messages)).toContain("private plan");
  });

  it("maps an advertised effort level to reasoning_effort", () => {
    const model = {
      ...lite,
      reasoning: true,
      thinkingLevelMap: { off: null, low: "low", medium: "medium" },
    } as unknown as Model<Api>;
    const entry: QoderModelEntry = {
      key: "ultimate",
      thinking_config: { enabled: { efforts: { low: {}, medium: {} } } },
    };
    const request = build({ reasoning: "low" }, model, entry);
    const parameters = request.body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(true);
    expect(parameters.reasoning_effort).toBe("low");
  });

  it("clamps max_tokens to the caller's limit", () => {
    const request = build({ maxTokens: 16_000 });
    expect((request.body.parameters as Record<string, unknown>).max_tokens).toBe(16_000);
  });

  it("rejects a non-positive max_tokens", () => {
    expect(() => build({ maxTokens: 0 })).toThrow("positive integer");
  });

  it("uses the upstream key returned by the model config", () => {
    const request = build({}, lite, { key: "qmodel" });
    expect(request.upstreamModel).toBe("qmodel");
    expect((request.body.chat_context as { extra: { modelConfig: { key: string } } }).extra.modelConfig.key).toBe(
      "qmodel",
    );
  });

  it("preserves the session id and marks is_retry on a resume attempt", () => {
    const options = { sessionId: "session-abc", [QODER_RESUME_ATTEMPT]: 1 } as SimpleStreamOptions;
    expect(isResumeAttempt(options)).toBe(true);
    const request = build(options);
    expect(request.sessionID).toBe("session-abc");
    expect(request.body.is_retry).toBe(true);
  });

  it("uses the host session id as the prompt cache key when it fits", () => {
    const request = build({ sessionId: "s1" });
    expect(request.sessionID).toBe("qoder-session-user-1-lite-s1");
  });

  it("derives a stable fallback session id when the host provides none", () => {
    const first = build();
    const second = build();
    expect(first.sessionID).toBe(second.sessionID);
    expect(first.sessionID).toMatch(/^qoder-session-[0-9a-f]{16}$/);
  });

  it("derives a different fallback session id for a different opening turn", () => {
    const a = build(undefined, lite, { key: "lite" }, makeContext("", [], "first"));
    const b = build(undefined, lite, { key: "lite" }, makeContext("", [], "second"));
    expect(a.sessionID).not.toBe(b.sessionID);
  });
});

describe("flat Context fallback", () => {
  // Some hosts export the >=0.86 transcript toolkit yet still pass a flat
  // Context (omp 18.12.x). There is no folded system message then, so the
  // resolver must keep the top-level prompt and tools instead of shipping an
  // empty prompt and `tools: []` (the model then invents DSML markup).
  const flatContext = {
    systemPrompt: "legacy prompt",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "bash", description: "run a command", parameters: { type: "object", properties: {} } }],
  } as unknown as TranscriptContext;

  it("keeps the flat prompt and tools when the transcript has no system message", () => {
    const request = build(undefined, lite, { key: "lite" }, flatContext);
    const messages = request.body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: "system", content: "legacy prompt" });
    const tools = request.body.tools as Array<{ type: string; function: { name: string } }>;
    expect(tools.map((tool) => tool.function.name)).toEqual(["bash"]);
  });

  it("keeps the flat prompt when the flat Context carries no tools", () => {
    const request = build(undefined, lite, { key: "lite" }, {
      ...flatContext,
      tools: [],
    } as unknown as TranscriptContext);
    expect(request.body.tools).toEqual([]);
    const messages = request.body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: "system", content: "legacy prompt" });
  });
});

describe("qodercli parameter parity", () => {
  it("reports the prompt tier like qodercli", () => {
    const { body } = build();
    expect(body.parameters).toMatchObject({ context_length: lite.contextWindow });
  });

  it("sends preserve_thinking matching the reasoning replay policy (qodercli 1.2.7)", () => {
    // Live-verified on the current gateway (200 OK); qodercli 1.2.7 defaults preserve to true.
    const params = (r: ReturnType<typeof build>) => r.body.parameters as Record<string, unknown>;
    expect(params(build()).preserve_thinking).toBe(false);
    expect(params(build({ env: { QODER_REPLAY_REASONING: "all" } })).preserve_thinking).toBe(true);
    expect(params(build({ env: { QODER_REPLAY_REASONING: "last" } })).preserve_thinking).toBe(true);
  });
});

describe("tool_choice parity", () => {
  it("forwards the host's tool choice only when it is set", () => {
    expect(build({ toolChoice: "none" }).body.parameters).toMatchObject({ tool_choice: "none" });
    expect(build().body.parameters).not.toHaveProperty("tool_choice");
  });
});

describe("model_config parity", () => {
  // qodercli's model_config is a projection, not the catalog entry:
  // {key, display_name, model, is_vl, is_reasoning, max_input_tokens, source,
  // format, api_key, url}. The raw entry carries extra keys the client never
  // posts and omits ones it always does.
  it("posts qodercli's model_config shape, not the raw catalog entry", () => {
    const { body } = build({ reasoning: "high" }, ultimate, {
      key: "ultimate",
      display_name: "Ultimate",
      is_vl: true,
      is_reasoning: true,
      max_input_tokens: 200000,
      source: "system",
      context_config: { small: { token_count: 200000, is_default: true } },
      thinking_config: { enabled: { efforts: {} } },
      price_factor: 0.5,
      enable: true,
    });
    const config = body.model_config as Record<string, unknown>;
    expect(config).toEqual({
      key: "ultimate",
      display_name: "Ultimate",
      model: "",
      is_vl: true,
      is_reasoning: true,
      max_input_tokens: 200000,
      source: "system",
      format: "openai",
      api_key: "",
      url: "",
    });
    // Keys the official client never sends must not leak through.
    for (const extra of ["context_config", "thinking_config", "price_factor", "enable"]) {
      expect(config).not.toHaveProperty(extra);
    }
  });

  it("defaults the missing catalog fields the way the client does", () => {
    const { body } = build(undefined, lite, { key: "lite" });
    expect(body.model_config).toEqual({
      key: "lite",
      model: "",
      is_vl: false,
      is_reasoning: false,
      source: "system",
      format: "openai",
      api_key: "",
      url: "",
    });
  });

  it("drops is_reasoning when thinking is disabled for the request", () => {
    // The gateway routes a model as reasoning-enabled from this flag, so it has
    // to agree with enable_thinking rather than the catalog's capability.
    const { body } = build(undefined, ultimate, { key: "ultimate", is_reasoning: true });
    expect(body.parameters).toMatchObject({ enable_thinking: false });
    expect(body.model_config).toMatchObject({ is_reasoning: false });
  });
});
describe("region-specific session identity", () => {
  // The two official bundles post the same body except for `session_type`: the
  // CN build's own constant reads `To ? "qoderclicn" : "qodercli"`. The business
  // product stays `cli` in both (the CN build's `qoder_cli_cn` is telemetry).
  it("sends qodercli's session_type for the global build", () => {
    expect(build().body.session_type).toBe("qodercli");
  });

  it("sends qoderclicn for the CN build", () => {
    const request = buildQoderChatRequest({
      model: lite,
      context: makeContext(),
      options: {},
      providerMode: "cn",
      modelConfig: { key: "lite" },
      identity,
    });
    expect(request.body.session_type).toBe("qoderclicn");
    expect((request.body.business as { product: string }).product).toBe("cli");
  });

  it("honours qodercli's QODER_SESSION_TYPE override", () => {
    const request = buildQoderChatRequest({
      model: lite,
      context: makeContext(),
      options: { env: { QODER_SESSION_TYPE: "my-host" } as never },
      providerMode: "global",
      modelConfig: { key: "lite" },
      identity,
    });
    expect(request.body.session_type).toBe("my-host");
  });
});
describe("run identity", () => {
  it("uses the request_set_id as the run's business id", () => {
    // Live 1.1.106 capture: request_set_id === business.id === the same uuid,
    // repeated by the closing event. A second uuid would detach the ledger row.
    const { body } = build();
    expect(body.business).toMatchObject({ id: body.request_set_id });
  });

  it("reuses the same id across the run's tool rounds", () => {
    // A tool round continues the run: the id must stay put so the ledger keeps
    // one row per agentic execution instead of one per HTTP request.
    const first = getQoderRunIdentity({
      mode: "global",
      model: "lite",
      sessionId: "session-a",
      messages: [{ role: "user", content: "go" }],
      lastUserText: "go",
      product: "cli",
    });
    const second = getQoderRunIdentity({
      mode: "global",
      model: "lite",
      sessionId: "session-a",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: " ", tool_calls: [{ id: "c1" }] },
        { role: "tool", tool_call_id: "c1", content: "done" },
      ],
      lastUserText: "go",
      product: "cli",
    });
    expect(second.requestSetId).toBe(first.requestSetId);
    expect(second.business.id).toBe(first.requestSetId);
    expect(second.business.stage).toBe("processing");
  });
});
describe("request timestamp", () => {
  function toolRoundContext(lastToolTimestamp: number, assistantTimestamp: number): TranscriptContext {
    return normalizeContext({
      systemPrompt: "",
      messages: [
        { role: "user", content: "go", timestamp: assistantTimestamp - 1000 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: {} }],
          timestamp: assistantTimestamp,
          stopReason: "toolUse",
        },
        { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [], timestamp: lastToolTimestamp },
      ],
      tools: [],
    } as unknown as Context);
  }

  it("appends the current UTC time at second precision after a user message", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T22:50:01.987Z"));
    const request = build();
    const messages = request.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Current time (UTC): 2026-12-26T22:50:01Z" }],
    });
    // The timestamp is wire-only: chat_context still describes the actual user turn.
    expect(request.body.chat_context).toMatchObject({ text: "hi" });
  });

  it("skips the timestamp during a tool round within the refresh interval", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T22:50:01.000Z"));
    const requestTime = Date.now();
    const context = toolRoundContext(requestTime - 1000, requestTime - 30_000);
    const request = build(undefined, lite, { key: "lite" }, context);
    const messages = request.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.at(-1)).toMatchObject({ role: "tool" });
    expect(JSON.stringify(request.body.messages)).not.toContain("Current time (UTC)");
  });

  it("refreshes the timestamp during a tool round after the refresh interval", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T22:50:01.000Z"));
    const requestTime = Date.now();
    const context = toolRoundContext(
      requestTime - REQUEST_TIME_GAP_MS + 1000,
      requestTime - REQUEST_TIME_GAP_MS - 1000,
    );
    const request = build(undefined, lite, { key: "lite" }, context);
    const messages = request.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Current time (UTC): 2026-12-26T22:50:01Z" }],
    });
  });

  it("skips the timestamp when disabled by settings or env", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T22:50:01.000Z"));
    const disabled = build({ env: { QODER_REQUEST_TIMESTAMP: "off" } });
    expect(JSON.stringify(disabled.body.messages)).not.toContain("Current time (UTC)");

    writeQoderSettings({ requestTimestamp: false });
    const stored = build();
    expect(JSON.stringify(stored.body.messages)).not.toContain("Current time (UTC)");
    writeQoderSettings({});
  });

  it("uses the configured tool-round gap", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T22:50:01.000Z"));
    const requestTime = Date.now();
    const context = toolRoundContext(requestTime - 60_000, requestTime - 3 * 60_000);
    // Default gap: 3 minutes is not enough, so no timestamp.
    const def = build(undefined, lite, { key: "lite" }, context);
    expect(JSON.stringify(def.body.messages)).not.toContain("Current time (UTC)");
    // A 2-minute gap refreshes it.
    const custom = build({ env: { QODER_REQUEST_TIME_GAP_MINUTES: "2" } }, lite, { key: "lite" }, context);
    const messages = custom.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.at(-1)).toMatchObject({ role: "user" });
  });
});

describe("prompt-cache marker", () => {
  it("marks the prompt tail of the outgoing messages", () => {
    // qodercli's lAt() applies the marker right before sending; it never
    // appears in the transformed history, only in the wire messages array.
    const context = normalizeContext({
      systemPrompt: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [],
    } as unknown as Context);
    const { body } = build(undefined, lite, { key: "lite" }, context);
    const messages = body.messages as Array<{ role: string; content: Array<{ cache_control?: unknown }> }>;
    const tail = messages.at(-1)?.content ?? [];
    expect(tail.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
  });
});
