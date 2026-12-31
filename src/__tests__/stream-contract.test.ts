import crypto from "node:crypto";
import { type Api, type Model, normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheQoderIdentityForTest, clearQoderAuthMemCache } from "../auth/oauth.js";
import { staticModels } from "../catalog.js";
import { streamQoder } from "../protocol/stream.js";
import { decodeQoderBody, isBusinessFinishCall, sseEnvelope } from "./helpers.js";

const model = staticModels.find((model) => model.id === "Lite") as Model<Api>;
const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });
const envelope = (inner: unknown): string => sseEnvelope(inner);
const text = (content: string) => envelope({ choices: [{ delta: { content } }] });
const success = `${text("OK")}data: [DONE]\n\n`;

const decodeBody = (body: BodyInit | null | undefined) => decodeQoderBody({ body } as RequestInit);

beforeEach(() => {
  cacheQoderIdentityForTest("qoder:fake", {
    access: "fake",
    refresh: "",
    expires: 0,
    userID: "user",
    name: "Test",
    email: "test@example.com",
    machineID: "machine",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("unexpected global fetch");
    }),
  );
});
afterEach(() => {
  clearQoderAuthMemCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function run(options: SimpleStreamOptions, selected = model) {
  return streamQoder(selected, context, { apiKey: "fake", ...options }).result();
}

describe("pi request contract", () => {
  it.each(["replace", "mutate"])("runs onPayload before signing (%s)", async (kind) => {
    let init: RequestInit | undefined;
    const fetch = vi.fn(async (url, request) => {
      // The run's closing event is a second POST; only the chat call is asserted.
      if (!isBusinessFinishCall(url)) init = request;
      return new Response(success);
    }) as typeof globalThis.fetch;
    const onPayload = vi.fn(async (value: unknown) => {
      const payload = value as Record<string, unknown>;
      if (kind === "replace") return { ...payload, custom: "replacement" };
      payload.custom = "mutation";
      return undefined;
    });
    const result = await run({ fetch, onPayload });
    expect(result.stopReason).toBe("stop");
    expect(onPayload).toHaveBeenCalledWith(expect.any(Object), model);
    expect(decodeBody(init?.body).custom).toBe(kind === "replace" ? "replacement" : "mutation");
    const bytes = Buffer.from(init?.body as Uint8Array);
    const headers = new Headers(init?.headers);
    expect(headers.get("Cosy-Bodylength")).toBe(String(bytes.length));
    expect(headers.get("Cosy-Bodyhash")).toBe(crypto.createHash("md5").update(bytes).digest("hex"));
    const [, payload, signature] = (headers.get("Authorization") ?? "").split(".");
    const expected = crypto
      .createHash("md5")
      .update(`${payload}\n${headers.get("Cosy-Key")}\n${headers.get("Cosy-Date")}\n`)
      .update(bytes)
      .update(`\n${headers.get("Cosy-Sigpath")}`)
      .digest("hex");
    expect(signature).toBe(expected);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([200, 429])("invokes onResponse before consuming HTTP %s", async (status) => {
    const response = new Response(status === 200 ? success : "rate limited", {
      status,
      headers: { "X-Trace": "trace" },
    });
    let called = false;
    const result = await run({
      fetch: vi.fn(async () => response),
      onResponse: async (info, selected) => {
        expect(info).toMatchObject({ status, headers: { "x-trace": "trace" } });
        expect(selected).toBe(model);
        expect(response.bodyUsed).toBe(false);
        expect(response.body?.locked).toBe(false);
        called = true;
      },
    });
    expect(called).toBe(true);
    expect(result.stopReason).toBe(status === 200 ? "stop" : "error");
  });

  it("awaits onProviderStreamEvent before normalizing each provider event", async () => {
    const events: unknown[] = [];
    const result = await run({
      fetch: vi.fn(async () => new Response(success)),
      onProviderStreamEvent: async (event, selected) => {
        events.push(event);
        expect(selected).toBe(model);
        await Promise.resolve();
      },
    });
    expect(result.stopReason).toBe("stop");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ choices: [{ delta: { content: "OK" } }] });
  });

  it("sends the attribution headers a live qodercli request carries", async () => {
    // Captured 1.1.106 chat request: cosy-business-product/type/scene, the
    // model key + catalog source of the infer signer, and the global region pin.
    let headers: Headers | undefined;
    await run({
      fetch: vi.fn(async (url: unknown, init?: RequestInit) => {
        // The run's closing event is a second POST; only the chat call is asserted.
        if (!isBusinessFinishCall(url)) headers = new Headers(init?.headers);
        return new Response(success);
      }),
    });
    expect(headers?.get("cosy-business-product")).toBe("cli");
    expect(headers?.get("cosy-business-type")).toBe("agent");
    expect(headers?.get("cosy-scene")).toBe("assistant");
    expect(headers?.get("x-model-source")).toBe("system");
    expect(headers?.get("x-model-key")).toBeTruthy();
    expect(headers?.get("x-qoder-region")).toBe("2");
    expect(headers?.get("x-requestset-id")).toBeTruthy();
    expect(headers?.get("x-session-id")).toBeTruthy();
  });

  it("keeps Qoder's request identity independent of pi 1.4 client identity", async () => {
    let headers: Headers | undefined;
    const result = await run({
      fetch: vi.fn(async (_input, init) => {
        headers = new Headers(init?.headers);
        return new Response(success);
      }),
      // pi 1.4 passes this separately from `headers`. Qoder signs requests with
      // COSY, so the host's User-Agent and attribution must not leak in.
      identity: { userAgent: { custom: "pi-test/1.4.0" }, attribution: { name: "pi", url: "https://pi.dev" } },
    });
    expect(result.stopReason).toBe("stop");
    expect(headers?.get("user-agent")).toBeNull();
    expect(headers?.get("Authorization")).toMatch(/^Bearer COSY\./);
  });

  it("merges caller headers case-insensitively, supports deletion, and honors baseUrl", async () => {
    let url: unknown;
    let headers: Headers | undefined;
    const result = await run(
      {
        fetch: vi.fn(async (input, init) => {
          if (!isBusinessFinishCall(input)) {
            url = input;
            headers = new Headers(init?.headers);
          }
          return new Response(success);
        }),
        headers: { "x-test": "caller", "cache-control": null, ACCEPT: "text/event-stream" },
      },
      { ...model, baseUrl: "https://proxy.example.test/qoder", headers: { "X-Test": "model" } },
    );
    expect(result.stopReason).toBe("stop");
    expect(String(url)).toMatch(/^https:\/\/proxy.example.test\/qoder\/algo\//);
    expect(headers?.get("x-test")).toBe("caller");
    expect(headers?.has("cache-control")).toBe(false);
    expect(headers?.get("accept")).toBe("text/event-stream");
    expect(headers?.get("Cosy-Sigpath")).toContain("/qoder/algo/");
  });

  it("uses injected fetch for identity as well as chat", async () => {
    clearQoderAuthMemCache();
    const fetch = vi.fn(async (input) =>
      String(input).includes("userinfo") ? new Response(JSON.stringify({ id: "user" })) : new Response(success),
    );
    expect((await run({ fetch })).stopReason).toBe("stop");
    // userinfo + chat + the run's closing event, all on the injected transport.
    expect(fetch.mock.calls.filter(([input]) => !isBusinessFinishCall(input))).toHaveLength(2);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("respects model maxTokens and zero temperature", async () => {
    let payload: Record<string, unknown> | undefined;
    await run(
      {
        fetch: vi.fn(async () => new Response(success)),
        maxTokens: 8000,
        temperature: 0,
        onPayload(value) {
          payload = value as Record<string, unknown>;
        },
      },
      { ...model, maxTokens: 4096 },
    );
    expect(payload?.parameters).toMatchObject({ max_tokens: 4096, temperature: 0 });
  });

  it("coalesces deltas without losing text", async () => {
    const stream = streamQoder(model, context, {
      apiKey: "fake",
      fetch: vi.fn(async () => new Response(`${text("a")}${text("b")}data: [DONE]\n\n`)),
    });
    const events = [];
    for await (const event of stream) events.push(event);
    const joined = events
      .filter((event) => event.type === "text_delta")
      .map((e) => (e as { delta: string }).delta)
      .join("");
    expect(joined).toBe("ab");
  });

  it("cleans up the response when onResponse throws", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const result = await run({
      fetch: vi.fn(async () => response),
      onResponse() {
        throw new Error("hook failure");
      },
    });
    expect(result.errorMessage).toBe("hook failure");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(["onPayload", "onResponse"])("cancels a stalled %s hook", async (hook) => {
    const controller = new AbortController();
    const result = await run({
      signal: controller.signal,
      fetch: vi.fn(async () => new Response(success)),
      [hook]: () => {
        controller.abort(new Error("cancelled hook"));
        return new Promise(() => {});
      },
    });
    expect(result.stopReason).toBe("aborted");
  });

  it("does not send chat when onPayload rejects or returns an invalid payload", async () => {
    const fetch = vi.fn(async () => new Response(success));
    expect(
      (
        await run({
          fetch,
          onPayload() {
            throw new Error("payload hook failed");
          },
        })
      ).errorMessage,
    ).toBe("payload hook failed");
    expect((await run({ fetch, onPayload: () => null })).errorMessage).toContain("JSON object");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts when the provider stream stalls past timeoutMs", async () => {
    const cancel = vi.fn();
    const result = await run({
      timeoutMs: 20,
      fetch: vi.fn(async () => new Response(new ReadableStream({ cancel }))),
    });
    expect(result.errorMessage).toContain("timeout");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("releases a stalled HTTP error body on timeout", async () => {
    const cancel = vi.fn();
    const result = await run({
      timeoutMs: 20,
      fetch: vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 500 })),
    });
    expect(result.errorMessage).toContain("timeout");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("resumes a partial generation once after a provider timeout", async () => {
    const requests: Array<Record<string, unknown>> = [];
    let chatCalls = 0;
    const partial = envelope({ choices: [{ delta: { reasoning_content: "already thought" } }] });
    const continued = `${text("continued")}data: [DONE]\n\n`;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // The run's closing event also POSTs; count only the model requests.
      if (isBusinessFinishCall(input)) return new Response("{}", { status: 200 });
      chatCalls++;
      const payload = decodeBody(init?.body);
      requests.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);
      if (chatCalls === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(partial));
            },
          }),
        );
      }
      return new Response(continued);
    }) as typeof globalThis.fetch;

    const result = await run({ fetch, timeoutMs: 20, reasoning: "high" });

    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([
      { type: "thinking", thinking: "already thought" },
      { type: "text", text: "continued" },
    ]);
    expect(chatCalls).toBe(2);
    expect(requests[1]?.is_retry).toBe(true);
    expect(requests[1]?.session_id).toBe(requests[0]?.session_id);
    expect(requests[1]?.request_set_id).toBe(requests[0]?.request_set_id);
    const messages = requests[1]?.messages as Array<Record<string, unknown>>;
    expect(messages.at(-3)).toMatchObject({
      role: "assistant",
      reasoning_content: "already thought",
    });
    expect(messages.at(-2)).toMatchObject({
      role: "user",
      content: expect.stringContaining("Continue the original task"),
    });
    expect(messages.at(-1)).toMatchObject({ role: "user" });
  });

  it("resumes into a tool call without failing the turn", async () => {
    const partial = envelope({ choices: [{ delta: { reasoning_content: "thinking about bash" } }] });
    const toolCallSse = `${envelope({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command":"ls"}' } }],
          },
        },
      ],
    })}${envelope({ choices: [{ finish_reason: "tool_calls" }] })}data: [DONE]\n\n`;
    let chatCalls = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (isBusinessFinishCall(input)) return new Response("{}", { status: 200 });
      chatCalls++;
      if (chatCalls === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(partial));
            },
          }),
        );
      }
      return new Response(toolCallSse);
    }) as typeof globalThis.fetch;

    const result = await run({ fetch, timeoutMs: 20, reasoning: "high" });

    expect(result.stopReason).toBe("toolUse");
    expect(chatCalls).toBe(2);
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toMatchObject({ type: "thinking", thinking: "thinking about bash" });
    expect(result.content[1]).toMatchObject({
      type: "toolCall",
      id: "call_1",
      name: "bash",
      arguments: { command: "ls" },
    });
  });

  it("does not retry billable chat POSTs", async () => {
    const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
    expect((await run({ fetch, maxRetries: 3 })).stopReason).toBe("error");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("bounds an injected fetch that ignores the abort signal", async () => {
    const result = await run({ timeoutMs: 10, fetch: vi.fn(() => new Promise<Response>(() => {})) });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("timeout");
  });

  it("cancels an open body and its pending delta timer", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const stream = streamQoder(model, context, {
      apiKey: "fake",
      signal: controller.signal,
      fetch: vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode(text("partial")));
              },
              cancel,
            }),
          ),
      ),
    });
    const events = [];
    for await (const event of stream) {
      events.push(event);
      if (event.type === "text_start") controller.abort(new Error("cancelled"));
    }
    expect(events.at(-1)?.type).toBe("error");
    expect((await stream.result()).stopReason).toBe("aborted");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("derives totalTokens when upstream omits it", async () => {
    const result = await run({
      fetch: vi.fn(
        async () =>
          new Response(
            envelope({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }) +
              "data: [DONE]\n\n",
          ),
      ),
    });
    expect(result.usage.totalTokens).toBe(12);
  });
});
