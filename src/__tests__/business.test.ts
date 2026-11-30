import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBusinessFinishEvent, type QoderBusinessFinishInput } from "../protocol/business.js";
import type { QoderRunBusiness } from "../protocol/run-state.js";
import { streamQoder } from "../protocol/stream.js";
import {
  chunk,
  consume,
  DONE_SSE,
  decodeQoderBody,
  sseEnvelope as envelope,
  finishChunk,
  isBusinessFinishCall,
  makeContext,
  makeModel,
  settle,
} from "./helpers.js";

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

const business: QoderRunBusiness = {
  product: "cli",
  version: "1.1.72",
  type: "agent",
  id: "run-1",
  name: "hi",
  begin_at: 1_700_000_000_000,
  stage: "processing",
  model_key: "lite",
};

const finishInput: QoderBusinessFinishInput = { sessionID: "sess-1", business, stage: "complete" };

describe("buildBusinessFinishEvent", () => {
  it("matches qodercli's BUSINESS_FINISH envelope", () => {
    const event = buildBusinessFinishEvent(finishInput, { now: 1_700_000_009_000, eventID: "event-1" });
    expect(event).toEqual({
      event_time: 1_700_000_009_000,
      event_type: "BUSINESS_FINISH",
      aid: "",
      rid: "event-1",
      oid: "",
      yid: "",
      uid: "",
      event_data: {
        session_id: "sess-1",
        // Terminal stage + end_at, with the run's stable identity and model key.
        business: { ...business, stage: "complete", end_at: 1_700_000_009_000 },
      },
    });
  });

  it("refuses to close a run without a business id", () => {
    expect(() => buildBusinessFinishEvent({ ...finishInput, business: { ...business, id: "" } }, { now: 1 })).toThrow(
      /business id/,
    );
  });
});

describe("run finishing", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  /** Byte-for-byte decode of the closing event's payload, as the gateway sees it. */
  function finishPayload(init: RequestInit | undefined): Record<string, unknown> {
    const body = decodeQoderBody(init) as unknown as { payload: string };
    return JSON.parse(body.payload) as Record<string, unknown>;
  }

  async function runToCompletion(sse: string) {
    const calls: Array<[unknown, RequestInit | undefined]> = [];
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    await settle();
    return { events, calls, finishing: calls.filter(([url]) => isBusinessFinishCall(url)) };
  }

  it("closes the run once a turn finishes without tool calls", async () => {
    const { events, calls, finishing } = await runToCompletion(
      `${envelope(chunk({ content: "OK" }))}${envelope(finishChunk("stop"))}${DONE_SSE}`,
    );

    expect(events.at(-1)?.type).toBe("done");
    expect(calls).toHaveLength(2);
    expect(finishing).toHaveLength(1);
    const payload = finishPayload(finishing[0][1]) as {
      event_type: string;
      event_data: { session_id: string; business: QoderRunBusiness };
    };
    expect(payload.event_data.session_id).toMatch(/^qoder-session-/);
    expect(payload.event_type).toBe("BUSINESS_FINISH");
    expect(payload.event_data.business).toMatchObject({ stage: "complete", model_key: "lite" });
  });

  it("leaves the run open when the turn continues through tool calls", async () => {
    const toolCall = chunk({
      tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
    });
    const { events, calls, finishing } = await runToCompletion(
      `${envelope(toolCall)}${envelope(finishChunk("tool_calls"))}${DONE_SSE}`,
    );

    expect(events.at(-1)?.type).toBe("done");
    // One model request, no closing event: the next round continues this run.
    expect(calls).toHaveLength(1);
    expect(finishing).toHaveLength(0);
  });
});
