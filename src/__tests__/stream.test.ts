import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent, Context, ToolCall } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearQoderModelsMemCache } from "../catalog.js";
import type { QoderUsage } from "../credits.js";
import { STREAM_DRAIN_TIMEOUT_MS, streamQoder } from "../protocol/stream.js";
import {
  chunk,
  consume,
  DONE_SSE,
  decodeQoderBody,
  FINISH_SSE,
  finishChunk,
  makeContext,
  makeModel,
  sseEnvelope,
} from "./helpers.js";
import { loadLiveFixture } from "./live-fixture.js";

// Pin the identity so the mocked fetch below only ever serves the chat request.
// Without a resolved identity, streamQoder fetches /userinfo first and consumes
// the mock response, leaving the chat read to fail on a locked stream.
vi.mock("../auth/oauth.js", () => ({
  resolveQoderIdentity: vi.fn().mockResolvedValue({
    access: "fake",
    userID: "test-user",
    email: "test@example.com",
    name: "Test User",
    machineID: "test-machine",
    refresh: "",
    expires: 0,
  }),
}));

const SUCCESS_SSE = loadLiveFixture("global").interactions.chat.response.body as string;

const BLOCKED_SSE = sseEnvelope(
  { code: "provider_error", message: "Session blocked", request_id: "r", type: "provider_error" },
  406,
  "Not Acceptable",
);

function mockFetch(body: string): typeof fetch {
  const response = new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  return vi.fn(async () => response) as unknown as typeof fetch;
}

function seedModelCache(configs: Record<string, unknown>): string {
  const path = join(process.env.HOME as string, ".pi", "agent", "qoder", "qoder-models-cache.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ models: [], configs, updatedAt: Date.now() }));
  clearQoderModelsMemCache();
  return path;
}

function unseedModelCache(path: string): void {
  rmSync(path, { force: true });
  clearQoderModelsMemCache();
}

describe("streamQoder", () => {
  const originalFetch = globalThis.fetch;
  const originalCnPat = process.env.QODERCN_PERSONAL_ACCESS_TOKEN;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalCnPat === undefined) delete process.env.QODERCN_PERSONAL_ACCESS_TOKEN;
    else process.env.QODERCN_PERSONAL_ACCESS_TOKEN = originalCnPat;
    vi.restoreAllMocks();
  });

  it("replays a recorded-format SSE fixture into text + stop", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("stop");
    const text = msg.content.find((c) => c.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("OK");
  });

  it("closes the streamed text block with a text_end event", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const types = events.map((event) => event.type);
    expect(types).toContain("text_start");
    expect(types).toContain("text_end");
    expect(types.indexOf("text_end")).toBeLessThan(types.indexOf("done"));
  });

  it("forwards tools and system prompt folded into the normalized transcript", async () => {
    // Regression for the 0.86.0 TranscriptContext migration: the system prompt
    // and tool declarations no longer arrive as top-level Context fields but as
    // a leading system message. The provider must read them back with
    // getCurrentSystemPrompt/getCurrentTools, or the model gets no tools and
    // cannot read files or run commands.
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const context = normalizeContext({
      systemPrompt: "you are helpful",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    } as unknown as Context);

    await consume(streamQoder(makeModel("qoder", "Lite"), context, { apiKey: "fake" }));

    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    const body = decodeQoderBody(init) as {
      messages: Array<{ role: string; content: string }>;
      tools: Array<{ type: string; function: { name: string } }>;
    };

    expect(body.messages[0]).toEqual({ role: "system", content: "you are helpful" });
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].function.name).toBe("read");
  });

  it("sends the internal upstream key for a friendly model id", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const model = { ...makeModel("qoder", "Lite"), name: "Lite" } as ReturnType<typeof makeModel>;
    await consume(streamQoder(model, makeContext(), { apiKey: "fake" }));

    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    // qodercli tags the call with the resolved display name and run identity.
    expect(init?.headers).toEqual(expect.objectContaining({ "X-Qoder-Model": "Lite" }));

    const body = decodeQoderBody(init) as {
      chat_context: { extra: { modelConfig: { key: string } } };
      model_config: { key: string };
    };
    expect(body.chat_context.extra.modelConfig.key).toBe("lite");
    expect(body.model_config.key).toBe("lite");
  });

  it("bounds long session ids to the upstream prompt cache key limit", async () => {
    const sessionId = `session-${"x".repeat(80)}`;
    const options = { apiKey: "fake", sessionId };

    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder", "Lite"), makeContext(), options));
    const firstInit = vi.mocked(globalThis.fetch).mock.calls[0][1];

    const firstBody = decodeQoderBody(firstInit) as { session_id: string };

    expect(firstBody.session_id.length).toBeLessThanOrEqual(64);
    expect(firstBody.session_id).toMatch(/^qoder-session-[0-9a-f]{16}$/);

    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder", "Lite"), makeContext(), options));
    const secondInit = vi.mocked(globalThis.fetch).mock.calls[0][1];
    expect((decodeQoderBody(secondInit) as { session_id: string }).session_id).toBe(firstBody.session_id);
  });

  it("binds chat hosts to provider ids even when only a CN PAT is set", async () => {
    process.env.QODERCN_PERSONAL_ACCESS_TOKEN = "pt-cn-only";

    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder"), makeContext(), { apiKey: "fake" }));
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/api3\.qoder\.sh\//),
      expect.any(Object),
    );

    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder-cn", "Qwen3.7-Plus"), makeContext(), { apiKey: "fake" }));
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/gateway\.qoder\.com\.cn\//),
      expect.any(Object),
    );
  });

  it("surfaces an upstream 406 'Session blocked' as an error event, not a silent stop", async () => {
    globalThis.fetch = mockFetch(BLOCKED_SSE);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.stopReason).toBe("error");
    expect(msg.errorMessage).toMatch(/Session blocked/);
    expect(msg.errorMessage).toMatch(/406/);
    // Must NOT emit a silent done/stop.
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it.each(["", sseEnvelope(chunk({ content: "partial" }))])("rejects premature EOF (%s)", async (sse) => {
    globalThis.fetch = mockFetch(sse);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { stopReason: "error", errorMessage: expect.stringContaining("unexpected EOF") },
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  it.each(["stop", "length"])("accepts a terminal %s chunk without a trailing newline or sentinel", async (reason) => {
    globalThis.fetch = mockFetch(sseEnvelope(finishChunk(reason)).trimEnd());
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({ type: "done", reason, message: { rawStopReason: reason } });
  });

  it.each(["content_filter", "unexpected_reason"])(
    "normalizes %s to an error, preserving the raw reason",
    async (reason) => {
      globalThis.fetch = mockFetch(sseEnvelope(finishChunk(reason)) + DONE_SSE);
      const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "error", error: { rawStopReason: reason } });
    },
  );

  it("rejects malformed data even when followed by DONE", async () => {
    globalThis.fetch = mockFetch(`data: {broken\n\n${DONE_SSE}`);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { errorMessage: "Malformed Qoder SSE data" } });
  });

  it("surfaces errors carried inside a successful envelope", async () => {
    globalThis.fetch = mockFetch(sseEnvelope({ error: { message: "context_length_exceeded" } }) + DONE_SSE);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { errorMessage: expect.stringContaining("context_length_exceeded") },
    });
  });

  it("never executes a length-truncated tool call", async () => {
    globalThis.fetch = mockFetch(
      sseEnvelope(
        chunk({ tool_calls: [{ index: 0, id: "call", function: { name: "bash", arguments: '{"command":' } }] }),
      ) +
        sseEnvelope(finishChunk("length")) +
        DONE_SSE,
    );
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { errorMessage: "Qoder tool call was truncated by the output token limit" },
    });
    expect(events.some((event) => event.type === "toolcall_end")).toBe(false);
  });

  it("reports unparseable tool arguments back to the model instead of executing them", async () => {
    globalThis.fetch = mockFetch(
      sseEnvelope(
        chunk({ tool_calls: [{ index: 0, id: "call", function: { name: "bash", arguments: '{"command":' } }] }),
      ) +
        sseEnvelope(finishChunk("tool_calls")) +
        DONE_SSE,
    );
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "toolUse" });

    const message = (events.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>).message;
    // pi's validateToolArguments reports `argumentsError` to the model, so the
    // call stays unexecuted rather than running with a partial argument object.
    expect(message.content[0]).toMatchObject({ type: "toolCall", arguments: {}, argumentsError: expect.any(String) });
    expect(message.content[0]).not.toHaveProperty("arguments.command");
  });

  it("rejects a tool finish without tool calls", async () => {
    globalThis.fetch = mockFetch(sseEnvelope(finishChunk("tool_calls")) + DONE_SSE);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)?.type).toBe("error");
  });

  it("preserves finish_reason=length instead of overwriting to stop", async () => {
    const sse =
      sseEnvelope(chunk({ content: "partial", role: "assistant" })) + sseEnvelope(finishChunk("length")) + DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("length");
  });

  it("degrades an unknown finish_reason to an error instead of throwing mid-stream", async () => {
    const sse =
      sseEnvelope(chunk({ content: "partial", role: "assistant" })) +
      sseEnvelope(finishChunk("content_filter")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));

    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error.error.stopReason).toBe("error");
    expect(error.error.errorMessage).toContain("content_filter");
    // The text streamed before the terminal reason is preserved.
    expect(error.error.content).toEqual([{ type: "text", text: "partial" }]);
  });

  it("captures usage, responseId and responseModel from the finish chunk", async () => {
    const sse =
      sseEnvelope(chunk({ content: "OK", role: "assistant" })) +
      sseEnvelope(
        finishChunk("stop", {
          id: "chatcmpl-abc123",
          model: "qmodel_latest",
          usage: {
            prompt_tokens: 42,
            completion_tokens: 7,
            total_tokens: 49,
            completion_tokens_details: { reasoning_tokens: 3 },
            credits: 2.75,
            original_credits: 3.5,
            billable: true,
            // prompt_tokens (42) INCLUDES cached_tokens (5) per OpenAI
            // semantics; pi-core expects `input` to exclude them
            // (promptTokens = input + cacheRead + cacheWrite), so input =
            // 42 - 5 - 10 = 27. cacheable_tokens is a capacity metric, not a
            // write count, and must not be mapped to cacheWrite.
            prompt_tokens_details: { cacheable_tokens: 99, cache_write_tokens: 10, cached_tokens: 5 },
          },
        }),
      ) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.responseId).toBe("chatcmpl-abc123");
    expect(msg.responseModel).toBe("qmodel_latest");
    expect(msg.usage.input).toBe(27);
    expect(msg.usage.output).toBe(7);
    expect(msg.usage.totalTokens).toBe(49);
    expect(msg.usage.cacheRead).toBe(5);
    expect(msg.usage.cacheWrite).toBe(10);
    expect(msg.usage.reasoning).toBe(3);
    const qoderUsage = msg.usage as QoderUsage;
    expect(qoderUsage.credits).toBe(2.75);
    expect(qoderUsage.original_credits).toBe(3.5);
    expect(qoderUsage.billable).toBe(true);
    // Billable requests are charged their nominal Credits; the provider is
    // recorded so the session footer can split Global/CN totals.
    expect(qoderUsage.charged_credits).toBe(2.75);
    expect(qoderUsage.qoder_provider).toBe("qoder");
    expect(qoderUsage.usd_equivalent).toBeCloseTo((2.75 * 20) / 1500, 12);
    expect(msg.usage.cost.total).toBe(0);
  });

  it("does not invent zero Credits when usage omits Qoder billing fields", async () => {
    const sse = sseEnvelope(finishChunk("stop")) + DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect("credits" in msg.usage).toBe(false);
    expect("original_credits" in msg.usage).toBe(false);
    expect("billable" in msg.usage).toBe(false);
  });

  it("coalesces consecutive text deltas without changing the final content", async () => {
    const sse =
      sseEnvelope(chunk({ content: "a", role: "assistant" })) +
      sseEnvelope(chunk({ content: "b" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const textDeltas = events.filter((event) => event.type === "text_delta");
    expect(textDeltas).toHaveLength(1);
    expect(textDeltas[0] && "delta" in textDeltas[0] ? textDeltas[0].delta : "").toBe("ab");
  });

  it.each(["content", "reasoning_content"])(
    "flushes a lone %s delta on time while the body remains open",
    async (channel) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      globalThis.fetch = vi.fn(async () => new Response(body)) as typeof fetch;
      const events: AssistantMessageEvent[] = [];
      const task = (async () => {
        for await (const event of streamQoder(makeModel(), makeContext(), { apiKey: "fake" })) events.push(event);
      })();
      try {
        controller.enqueue(new TextEncoder().encode(sseEnvelope(chunk({ [channel]: "first" }))));
        // Drain real setImmediate yields used during request encoding.
        for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
        expect(events.some((event) => event.type.endsWith("_delta"))).toBe(false);
        await vi.advanceTimersByTimeAsync(50);
        expect(events.filter((event) => event.type.endsWith("_delta"))).toHaveLength(1);
        expect(events.some((event) => event.type === "done")).toBe(false);
        controller.enqueue(new TextEncoder().encode(DONE_SSE + FINISH_SSE));
        await task;
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["done", "error"])("clears a pending delta timer on %s without emitting late events", async (ending) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      globalThis.fetch = mockFetch(
        sseEnvelope(chunk({ content: "tail" })) + (ending === "done" ? DONE_SSE + FINISH_SSE : "data: {broken\n\n"),
      );
      const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
      expect(events.at(-1)?.type).toBe(ending);
      expect(events.filter((event) => event.type === "text_delta")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves all text content when deltas are coalesced", async () => {
    globalThis.fetch = mockFetch(
      sseEnvelope(chunk({ content: "a" })) + sseEnvelope(chunk({ content: "b" })) + DONE_SSE,
    );
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done.message.content).toEqual([{ type: "text", text: "ab" }]);
  });

  it("keeps many ordinary reasoning chunks intact without DSML markup", async () => {
    const reasoning = Array.from({ length: 200 }, (_, index) => `thought-${index} `).join("");
    const sse =
      Array.from({ length: 200 }, (_, index) => sseEnvelope(chunk({ reasoning_content: `thought-${index} ` }))).join(
        "",
      ) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([{ type: "thinking", thinking: reasoning }]);
  });

  it("coalesces a fast burst of reasoning deltas", async () => {
    const reasoning = Array.from({ length: 200 }, (_, index) => `thought-${index} `).join("");
    const sse =
      Array.from({ length: 200 }, (_, index) => sseEnvelope(chunk({ reasoning_content: `thought-${index} ` }))).join(
        "",
      ) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const deltas = events.filter((event) => event.type === "thinking_delta");
    const streamed = deltas.reduce((acc, event) => acc + ("delta" in event ? event.delta.length : 0), 0);

    expect(deltas.length).toBeLessThanOrEqual(2);
    expect(streamed).toBe(reasoning.length);
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done.message.content).toEqual([{ type: "thinking", thinking: reasoning }]);
  });

  it("finishes a large buffered SSE response without a parser loop", async () => {
    const sse =
      Array.from({ length: 100 }, () => sseEnvelope(chunk({ content: "x", role: "assistant" }))).join("") + DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const text = msg.content.find((content) => content.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("x".repeat(100));
  });

  it("emits a done event with reason=length when finish_reason is length", async () => {
    const sse =
      sseEnvelope(chunk({ content: "partial", role: "assistant" })) + sseEnvelope(finishChunk("length")) + DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event").toBeDefined();
    expect((done as { reason: string }).reason).toBe("length");
  });

  it("reports a tool_use stop reason when the stream emits tool calls", async () => {
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              function: { name: "bash", arguments: '{"command":"ls"}' },
            },
          ],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("toolUse");
    const toolCall = msg.content.find((c) => c.type === "toolCall");
    expect(toolCall).toBeDefined();
  });

  it("assembles reasoning chunks before the final answer", async () => {
    const sse =
      sseEnvelope(chunk({ reasoning_content: "check " })) +
      sseEnvelope(chunk({ reasoning_content: "twice" })) +
      sseEnvelope(chunk({ content: "done" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: "check twice" },
      { type: "text", text: "done" },
    ]);
    expect(events.map((event) => event.type)).toContain("thinking_delta");
  });

  it("keeps the reasoning signature on the thinking block", async () => {
    // qodercli streams the opaque signature separately from the reasoning text
    // and replays it verbatim (reasoning_content_signature); pi carries it on
    // the thinking block, so losing it here breaks multi-round reasoning.
    const sse =
      sseEnvelope(chunk({ reasoning_content: "plan" })) +
      sseEnvelope(chunk({ signature: "sig-abc" })) +
      sseEnvelope(chunk({ content: "done" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: "plan", thinkingSignature: "sig-abc" },
      { type: "text", text: "done" },
    ]);
  });

  it("marks reasoning_item.encrypted_content as redacted thinking", async () => {
    const sse =
      sseEnvelope(chunk({ reasoning_item: { type: "reasoning", encrypted_content: "enc-blob" } })) +
      sseEnvelope(chunk({ content: "done" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: "", thinkingSignature: "enc-blob", redacted: true },
      { type: "text", text: "done" },
    ]);
  });

  it("falls back to reasoning_item.summary text when reasoning_content is empty", async () => {
    const sse =
      sseEnvelope(
        chunk({ reasoning_item: { type: "reasoning", summary: [{ type: "summary_text", text: "short thought" }] } }),
      ) +
      sseEnvelope(chunk({ content: "done" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: "short thought" },
      { type: "text", text: "done" },
    ]);
  });

  it("accepts a legacy function_call delta as a tool call", async () => {
    // qodercli normalizes the pre-tool_calls shape into {index:0, function} and
    // keeps streaming; dropping it would lose the call entirely.
    const sse =
      sseEnvelope(chunk({ function_call: { name: "bash", arguments: '{"command":"ls"}' } })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.stopReason).toBe("toolUse");
    expect(done.message.content.find((c) => c.type === "toolCall")).toMatchObject({
      type: "toolCall",
      name: "bash",
      arguments: { command: "ls" },
    });
  });

  it("keys a tool call announced by call_id only", async () => {
    // qodercli's wire allows either id or call_id to identify a call.
    const sse =
      sseEnvelope(
        chunk({ tool_calls: [{ index: 0, call_id: "cc_1", function: { name: "bash", arguments: '{"command":' } }] }),
      ) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    const call = done.message.content.find((c) => c.type === "toolCall");
    expect(call).toMatchObject({ id: "cc_1", name: "bash", arguments: { command: "ls" } });
  });

  it("skips a firstTokenDuration frame before the reply", async () => {
    const sse =
      sseEnvelope({ firstTokenDuration: 42 }) +
      sseEnvelope(chunk({ content: "OK" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([{ type: "text", text: "OK" }]);
  });

  it("keeps summary reasoning and leaked DSML calls out of visible text", async () => {
    const thought = "And checkSignalValByByte in the new code... let me look at what it actually is.";
    const answer = "好，这是 CS 路由，涉及信号值的验证，流程更复杂。";
    const token = "｜DSML｜";
    const dsml =
      `<${token}tool_calls>\n<${token}invoke name="read">\n` +
      `<${token}parameter name="limit" string="false">20</${token}parameter>\n` +
      `<${token}parameter name="offset" string="false">238</${token}parameter>\n` +
      `<${token}parameter name="path"\n string="true">/home/whh/src/capl_platform/capl/test/test_canroute/canroute_fun.cin</${token}parameter>\n` +
      `</${token}invoke>\n</${token}tool_calls>`;
    const split = Math.floor(dsml.length / 2);
    const sse =
      sseEnvelope(chunk({ reasoning_content: `<summary>${thought}` })) +
      sseEnvelope(chunk({ content: `</summary>\n\n${answer}\n\n${dsml.slice(0, split)}` })) +
      sseEnvelope(chunk({ content: dsml.slice(split) })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: thought },
      { type: "text", text: `${answer}\n\n` },
      {
        type: "toolCall",
        id: "dsml_call_0",
        name: "read",
        arguments: {
          limit: 20,
          offset: 238,
          path: "/home/whh/src/capl_platform/capl/test/test_canroute/canroute_fun.cin",
        },
      },
    ]);
    const visibleText = done.message.content
      .filter(
        (content): content is Extract<AssistantMessage["content"][number], { type: "text" }> => content.type === "text",
      )
      .map((content) => content.text)
      .join("");
    expect(visibleText).not.toContain("</summary>");
    expect(visibleText).not.toContain("DSML");
    expect(done.message.stopReason).toBe("toolUse");
  });

  it("assembles parallel tool calls by their stream indexes", async () => {
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [
            { index: 0, id: "call_a", function: { name: "read", arguments: '{"path":' } },
            { index: 1, id: "call_b", function: { name: "search", arguments: '{"query":' } },
          ],
        }),
      ) +
      sseEnvelope(
        chunk({
          tool_calls: [
            { index: 0, function: { arguments: '"/a"}' } },
            { index: 1, function: { arguments: '"needle"}' } },
          ],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    const calls = done.message.content.filter((block): block is ToolCall => block.type === "toolCall");

    expect(calls).toEqual([
      { type: "toolCall", id: "call_a", name: "read", arguments: { path: "/a" } },
      { type: "toolCall", id: "call_b", name: "search", arguments: { query: "needle" } },
    ]);
  });

  it("keeps tagged thinking event indexes stable after streamed text", async () => {
    const sse =
      sseEnvelope(chunk({ content: "prefix <thinking>reason</thinking> answer" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    const textDelta = events.find(
      (event): event is Extract<AssistantMessageEvent, { type: "text_delta" }> =>
        event.type === "text_delta" && event.delta.includes("prefix"),
    );
    const thinkingDelta = events.find(
      (event): event is Extract<AssistantMessageEvent, { type: "thinking_delta" }> =>
        event.type === "thinking_delta" && event.delta === "reason",
    );

    expect(done.message.content).toEqual([
      { type: "text", text: "prefix " },
      { type: "thinking", thinking: "reason" },
      { type: "text", text: " answer" },
    ]);
    expect(textDelta?.contentIndex).toBe(0);
    expect(thinkingDelta?.contentIndex).toBe(1);
    expect(done.message.content[textDelta?.contentIndex ?? -1]?.type).toBe("text");
    expect(done.message.content[thinkingDelta?.contentIndex ?? -1]?.type).toBe("thinking");
  });

  it("does not swallow the answer when the thinking opener and closer variants differ", async () => {
    // Upstream sometimes sends e.g. a <think> opener with a </thinking> closer.
    // The trailing answer must stay visible instead of becoming thinking text.
    for (const tagged of ["prefix <think>reason</thinking> answer", "prefix <thinking>reason</think> answer"]) {
      globalThis.fetch = mockFetch(
        sseEnvelope(chunk({ content: tagged })) + sseEnvelope(finishChunk("stop")) + DONE_SSE,
      );
      const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
      const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

      expect(done.message.content, tagged).toEqual([
        { type: "text", text: "prefix " },
        { type: "thinking", thinking: "reason" },
        { type: "text", text: " answer" },
      ]);
    }
  });

  it("recovers thinking after content when the upstream switches channels", async () => {
    const sse =
      sseEnvelope(chunk({ reasoning_content: "first thought" })) +
      sseEnvelope(chunk({ content: "answer" })) +
      sseEnvelope(chunk({ reasoning_content: "second thought" })) +
      sseEnvelope(chunk({ content: " more" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: "first thought" },
      { type: "text", text: "answer" },
      { type: "thinking", thinking: "second thought" },
      { type: "text", text: " more" },
    ]);
  });

  it("preserves text emitted before and after a tool call", async () => {
    const sse =
      sseEnvelope(chunk({ content: "before" })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: "{}" } }] })) +
      sseEnvelope(chunk({ content: " after" })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "text", text: "before after" },
      { type: "toolCall", id: "call_1", name: "lookup", arguments: {} },
    ]);
  });

  it("emits a tool call that arrives with no arguments", async () => {
    // A no-argument tool, or a model that sends id+name and stops. The block
    // used to be created only inside `if (tc.function?.arguments)`, so this
    // produced a toolCallsState entry and NO content block — and the finalizer
    // then set stopReason "toolUse" on a message with no tool call in it. pi's
    // agent loop had nothing to execute and the turn ended silently, mid-task.
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "advisor", arguments: "" } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((c) => c.type === "toolCall") as ToolCall | undefined;
    expect(toolCall, "a named tool call must reach the message even with no arguments").toBeDefined();
    expect(toolCall?.name).toBe("advisor");
    expect(toolCall?.id).toBe("call_1");
    expect(toolCall?.arguments).toEqual({});
    expect(msg.stopReason).toBe("toolUse");
  });

  it("picks up an id and name that arrive after the block is open", async () => {
    // Streamed the other way round: arguments first, identity later.
    const sse =
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: { name: "bash", arguments: '{"comm' } }] })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_9", function: { arguments: 'and":"ls"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((c) => c.type === "toolCall") as ToolCall | undefined;
    expect(toolCall?.id).toBe("call_9");
    expect(toolCall?.name).toBe("bash");
    expect(toolCall?.arguments).toEqual({ command: "ls" });
  });

  it("does not claim toolUse when no tool call reached the message", async () => {
    // A malformed stream: a tool_calls delta with neither id nor name. Better a
    // clean "stop" than a message that says toolUse and carries nothing, which
    // the agent loop cannot act on and cannot report.
    const sse =
      sseEnvelope(chunk({ content: "thinking about it", role: "assistant" })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: {} }] })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(msg.stopReason).toBe("stop");
  });
  it("finishes when the gateway sends [DONE] but keeps the body open", async () => {
    // Qoder's gateway does not always close the HTTP body after the sentinel.
    // The read loop used to keep awaiting reader.read() until the socket went
    // away, so a fully streamed reply never produced a done event and the
    // agent appeared to hang with no error.
    const sse =
      sseEnvelope(chunk({ content: "OK", role: "assistant" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE +
      FINISH_SSE;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        // Deliberately never call controller.close().
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(
      async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    ) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event even though the body stayed open").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("stop");
    const text = msg.content.find((c) => c.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("OK");
    // The reader is released rather than left holding the connection.
    expect(cancelled).toBe(true);
  });

  it("cancels the body when the closing finish frame never arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseEnvelope(chunk({ content: "OK" })) + DONE_SSE));
        },
      });
      globalThis.fetch = vi.fn(
        async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      ) as unknown as typeof fetch;

      const task = consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
      for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(STREAM_DRAIN_TIMEOUT_MS);
      const events = await task;

      expect(events.at(-1)?.type).toBe("done");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes on a bare 'data: [DONE]' line with the body left open", async () => {
    // Same sentinel, unwrapped.
    const sse = `${sseEnvelope(chunk({ content: "hi", role: "assistant" }))}data: [DONE]\n\n${FINISH_SSE}`;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
      },
    });
    globalThis.fetch = vi.fn(
      async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    ) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event for the bare sentinel").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    const text = msg.content.find((c) => c.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("hi");
  });

  it("rejects an unbounded SSE line and cancels its reader", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${"x".repeat(8 * 1024 * 1024)}`));
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(
      async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    ) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error.error.errorMessage).toMatch(/SSE buffer exceeded/);
    expect(cancelled).toBe(true);
  });

  it("does not start request construction after a pre-abort", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled before request"));
    globalThis.fetch = vi.fn() as unknown as typeof fetch;

    const events = await consume(
      streamQoder(makeModel(), makeContext(), { apiKey: "fake", signal: controller.signal }),
    );
    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };

    expect(error.error.stopReason).toBe("aborted");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("reports aborted when the request is cancelled before streaming starts", async () => {
    const controller = new AbortController();
    globalThis.fetch = vi.fn(
      (_url: URL | RequestInfo, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        }),
    ) as unknown as typeof fetch;

    const eventsPromise = consume(
      streamQoder(makeModel(), makeContext(), { apiKey: "fake", signal: controller.signal }),
    );
    controller.abort();
    const events = await eventsPromise;

    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error.error.stopReason).toBe("aborted");
    expect(events.find((event) => event.type === "done")).toBeUndefined();
  });

  it("aborts a timed-out SSE response and releases its reader", async () => {
    let cancelled = false;
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(async (_input, init) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          cancelled = true;
          bodyController?.error(init.signal?.reason);
        },
        { once: true },
      );
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", timeoutMs: 20 }));
    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error.error.errorMessage).toMatch(/timeout/);
    expect(cancelled).toBe(true);
  });

  it("converts leaked DSML content into a tool call", async () => {
    const dsml =
      `<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n` +
      `<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>\n` +
      `</｜DSML｜invoke>\n</｜DSML｜tool_calls>`;
    const sse =
      sseEnvelope(chunk({ content: dsml.slice(0, 19) })) +
      sseEnvelope(chunk({ content: dsml.slice(19) })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    const toolCall = done.message.content.find((content): content is ToolCall => content.type === "toolCall");

    expect(toolCall).toEqual({
      type: "toolCall",
      id: "dsml_call_0",
      name: "bash",
      arguments: { command: "ls" },
    });
    expect(done.message.content.find((content) => content.type === "text")).toBeUndefined();
    expect(done.message.stopReason).toBe("toolUse");
  });

  it("parses DSML tool markup leaked through reasoning_content", async () => {
    // Some Qoder models dump the whole tool call into the reasoning_content
    // channel. It must become a real tool call, not literal tags inside the
    // thinking block (and any real reasoning ahead of it still shows up).
    const thought = "I should list the files.";
    const dsml =
      `<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n` +
      `<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>\n` +
      `</｜DSML｜invoke>\n</｜DSML｜tool_calls>`;
    const split = Math.floor(dsml.length / 2);
    const sse =
      sseEnvelope(chunk({ reasoning_content: `${thought}\n\n${dsml.slice(0, split)}` })) +
      sseEnvelope(chunk({ reasoning_content: dsml.slice(split) })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: `${thought}\n\n` },
      { type: "toolCall", id: "dsml_call_0", name: "bash", arguments: { command: "ls" } },
    ]);
    expect(done.message.stopReason).toBe("toolUse");
  });

  it("keeps unclosed content markup as text before a DSML tool call", async () => {
    // An opener without a closer is ambiguous, so it stays visible text rather
    // than hiding the segment as reasoning.
    const dsml =
      `<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n` +
      `<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>\n` +
      `</｜DSML｜invoke>\n</｜DSML｜tool_calls>`;
    const sse =
      sseEnvelope(chunk({ content: "<thinking>reason<" })) +
      sseEnvelope(chunk({ content: dsml })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "text", text: "<thinking>reason<" },
      { type: "toolCall", id: "dsml_call_0", name: "bash", arguments: { command: "ls" } },
    ]);
  });

  it("keeps DSML and native tool-call state isolated", async () => {
    const dsml =
      `<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n` +
      `<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>\n` +
      `</｜DSML｜invoke>\n</｜DSML｜tool_calls>`;
    const sse =
      sseEnvelope(chunk({ content: dsml })) +
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "native_1", function: { name: "search", arguments: '{"q":"x"}' } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    const toolCalls = done.message.content.filter((content): content is ToolCall => content.type === "toolCall");

    expect(toolCalls).toEqual([
      { type: "toolCall", id: "dsml_call_0", name: "bash", arguments: { command: "ls" } },
      { type: "toolCall", id: "native_1", name: "search", arguments: { q: "x" } },
    ]);
    expect(done.message.stopReason).toBe("toolUse");
  });

  it("sends full disable signals when thinking is off", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const offOptions = { apiKey: "fake", reasoning: "off" } as unknown as Parameters<typeof streamQoder>[2];
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), offOptions));

    const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
    const parameters = body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(false);
    expect(parameters.reasoning_effort).toBe("none");
    expect(body.model_config).toMatchObject({ is_reasoning: false });
    expect(body.chat_context).toMatchObject({ extra: { modelConfig: { is_reasoning: false } } });
  });

  it("honors the host's disableReasoning flag as off", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const offOptions = { apiKey: "fake", disableReasoning: true } as unknown as Parameters<typeof streamQoder>[2];
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), offOptions));

    const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
    const parameters = body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(false);
    expect(parameters.reasoning_effort).toBe("none");
    expect(body.model_config).toMatchObject({ is_reasoning: false });
  });

  it("disables thinking when reasoning is omitted (pi's off signal)", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), { apiKey: "fake" }));

    const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
    const parameters = body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(false);
    expect(parameters.reasoning_effort).toBe("none");
    expect(body.model_config).toMatchObject({ is_reasoning: false });
  });

  it("sends reasoning_effort none when the catalog advertises a disabled branch", async () => {
    const path = seedModelCache({
      Ultimate: {
        key: "ultimate",
        display_name: "Ultimate",
        is_reasoning: true,
        thinking_config: { disabled: { description: "Disable thinking" }, enabled: { efforts: { high: {} } } },
      },
    });
    try {
      globalThis.fetch = mockFetch(SUCCESS_SSE);
      const offOptions = { apiKey: "fake", reasoning: "off" } as unknown as Parameters<typeof streamQoder>[2];
      await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), offOptions));

      const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
      const parameters = body.parameters as Record<string, unknown>;
      expect(parameters.enable_thinking).toBe(false);
      expect(parameters.reasoning_effort).toBe("none");
      expect(body.model_config).toMatchObject({ is_reasoning: false });
    } finally {
      unseedModelCache(path);
    }
  });

  it("omits reasoning_effort none when the catalog shows no disabled branch", async () => {
    const path = seedModelCache({
      Sonus: {
        key: "smodel",
        display_name: "Sonus",
        is_reasoning: true,
        thinking_config: { enabled: { efforts: { high: {} } } },
      },
    });
    try {
      globalThis.fetch = mockFetch(SUCCESS_SSE);
      const offOptions = { apiKey: "fake", reasoning: "off" } as unknown as Parameters<typeof streamQoder>[2];
      await consume(streamQoder(makeModel("qoder", "Sonus"), makeContext(), offOptions));

      const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
      const parameters = body.parameters as Record<string, unknown>;
      // Upstreams without a disabled branch (e.g. Sonus) reject
      // reasoning_effort "none" with a 400; the effort signal must be omitted
      // while the other disable signals still go out.
      expect(parameters.enable_thinking).toBe(false);
      expect(parameters.reasoning_effort).toBeUndefined();
      expect(body.model_config).toMatchObject({ is_reasoning: false });
      expect(body.chat_context).toMatchObject({ extra: { modelConfig: { is_reasoning: false } } });
    } finally {
      unseedModelCache(path);
    }
  });

  it("reports a degenerate turn instead of a silent stop", async () => {
    // The gateway failed to parse the model's tool call and leaked its DSML
    // markup into reasoning_content: the turn carries no text and no tool call,
    // and finish_reason is still "stop". Reading that as a finished task ended
    // the agent turn with nothing to show and nothing to retry.
    const sse =
      sseEnvelope(chunk({ reasoning_content: "Let me look.</invoke>\n</invoke>\n</invoke>" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error, "expected an error event").toBeDefined();
    expect(error.error.errorMessage).toMatch(/degenerate model output/);
    expect(events.find((event) => event.type === "done")).toBeUndefined();
  });

  it("keeps a normal turn and strips the residue from its thinking", async () => {
    const sse =
      sseEnvelope(chunk({ reasoning_content: "thinking</invoke>\n</invoke>" })) +
      sseEnvelope(chunk({ content: "the answer" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done, "expected a done event").toBeDefined();
    const thinking = done.message.content.find((block) => block.type === "thinking") as { thinking: string };
    expect(thinking.thinking).toBe("thinking\n");
    expect(done.message.content.find((block) => block.type === "text")).toMatchObject({ text: "the answer" });
  });
});
