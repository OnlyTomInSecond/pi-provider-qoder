import { describe, expect, it } from "vitest";
import { decodeQoderSseData } from "../protocol/sse.js";
import { DONE_SSE, sseEnvelope } from "./helpers.js";

describe("decodeQoderSseData", () => {
  it("ends the reply on both [DONE] spellings", () => {
    expect(decodeQoderSseData("[DONE]")).toEqual({ type: "done" });
    expect(decodeQoderSseData(DONE_SSE.slice(5).trim())).toEqual({ type: "done" });
  });

  it("skips the frames qodercli consumes out of band", () => {
    // Notifications and quota sentinels are not chat chunks; parsing them used
    // to fail the whole stream.
    expect(decodeQoderSseData('[NOTIFICATIONS]#{"notifications":[]}')).toEqual({ type: "empty" });
    expect(decodeQoderSseData("[NOT_EXCEED_QUOTA]")).toEqual({ type: "empty" });
    expect(decodeQoderSseData("[EXCEED_QUOTA] daily limit")).toEqual({ type: "empty" });
    expect(decodeQoderSseData(sseEnvelope("[NOT_EXCEED_QUOTA]").slice(5).trim())).toEqual({ type: "empty" });
  });

  it("returns the inner chat chunk of a normal envelope", () => {
    const payload = decodeQoderSseData(
      sseEnvelope({ choices: [{ delta: { content: "OK" } }] })
        .slice(5)
        .trim(),
    );
    expect(payload.type).toBe("payload");
    if (payload.type !== "payload") return;
    expect(payload.value.choices?.[0]?.delta?.content).toBe("OK");
  });
});

describe("non-200 envelopes", () => {
  const envelope = (status: number, body: string) =>
    JSON.stringify({ body, statusCode: "ERR", statusCodeValue: status });

  it("still fails a mid-stream error envelope", () => {
    expect(() => decodeQoderSseData(envelope(500, "boom"))).toThrow(/Upstream status 500/);
  });

  it("does not fail the closing 'finish' frame", () => {
    expect(decodeQoderSseData(envelope(500, "{}"), "finish")).toEqual({
      type: "payload",
      value: {},
    });
  });

  it("treats a [DONE] body as completion before checking the status", () => {
    // qodercli checks the sentinel first; the gateway tags it with its own status.
    expect(decodeQoderSseData(envelope(500, "[DONE]"))).toEqual({ type: "done" });
  });
});

describe("out-of-band chat chunks", () => {
  it("skips a notification chunk that parses as JSON", () => {
    // qodercli returns early on frames carrying `notifications` (or
    // `firstTokenDuration`); they are JSON, so a prefix check alone misses them.
    const data = sseEnvelope({ notifications: [{ id: "n1" }] })
      .slice(5)
      .trim();
    expect(decodeQoderSseData(data)).toEqual({ type: "empty" });
  });

  it("skips a firstTokenDuration frame", () => {
    const data = sseEnvelope({ firstTokenDuration: 120 }).slice(5).trim();
    expect(decodeQoderSseData(data)).toEqual({ type: "empty" });
  });
});

describe("upstream error chunks", () => {
  const data = (value: object) => sseEnvelope(value).slice(5).trim();

  it("fails a frame carrying an error key", () => {
    expect(() => decodeQoderSseData(data({ error: { message: "boom" } }))).toThrow(/Qoder upstream error/);
  });

  it("fails a code+message frame without choices", () => {
    expect(() => decodeQoderSseData(data({ code: "500", message: "boom" }))).toThrow(/Qoder upstream error/);
  });

  it("accepts a zero code when the frame carries choices", () => {
    // qodercli only treats a non-200 code as an error on a frame without
    // `choices`; a reply tagged code:"0" must still stream.
    const payload = decodeQoderSseData(data({ code: "0", choices: [{ delta: { content: "OK" } }] }));
    expect(payload.type).toBe("payload");
  });

  it("does not treat numeric 200 as an error", () => {
    expect(() => decodeQoderSseData(data({ code: "200", message: "ok" }))).not.toThrow();
  });
});
