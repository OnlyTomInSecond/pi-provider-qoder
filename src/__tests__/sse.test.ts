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
