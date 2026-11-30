import {
  type Api,
  type Context,
  type Model,
  normalizeContext,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { type QoderModelEntry, staticModels } from "../catalog.js";
import { buildQoderChatRequest, isResumeAttempt, QODER_RESUME_ATTEMPT } from "../protocol/request-builder.js";
import { clearQoderRunRegistry } from "../protocol/run-state.js";

const lite = staticModels.find((model) => model.id === "Lite") as Model<Api>;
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
  clearQoderRunRegistry();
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
    expect(parameters.max_tokens).toBe(32768);
  });

  it("raises the output cap through QODER_MAX_OUTPUT_TOKENS", () => {
    const model = { ...lite, maxTokens: 131072 } as Model<Api>;
    const request = build({ env: { QODER_MAX_OUTPUT_TOKENS: "65536" } }, model);
    expect((request.body.parameters as Record<string, unknown>).max_tokens).toBe(65536);
  });

  it("ignores an out-of-range QODER_MAX_OUTPUT_TOKENS", () => {
    for (const value of ["0", "-1", "200000", "nope"]) {
      const request = build({ env: { QODER_MAX_OUTPUT_TOKENS: value } });
      expect((request.body.parameters as Record<string, unknown>).max_tokens).toBe(32768);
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

  it("never sends preserve_thinking: the gateway rejects it for chat models", () => {
    // Live 400: {"code":"invalid_parameter_error","message":"preserve_thinking is not supported"}
    expect(build().body.parameters).not.toHaveProperty("preserve_thinking");
  });
});

describe("tool_choice parity", () => {
  it("forwards the host's tool choice only when it is set", () => {
    expect(build({ toolChoice: "none" }).body.parameters).toMatchObject({ tool_choice: "none" });
    expect(build().body.parameters).not.toHaveProperty("tool_choice");
  });
});
