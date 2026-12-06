import { describe, expect, it } from "vitest";
import { markPromptCacheTail } from "../protocol/cache-control.js";

/**
 * qodercli's `gzA()`: the conversation tail gets a prompt-cache marker so the
 * server can reuse everything before the newest turn. A captured 1.1.106 tool
 * round carries `{"cache_control":{"type":"ephemeral"}}` on the last `tool`
 * message; a parts-bearing tail is marked on its last text/image part.
 */
describe("markPromptCacheTail", () => {
  it("marks the trailing tool reply", () => {
    const messages = [
      { role: "user", content: "go" },
      { role: "tool", content: "data", tool_call_id: "c1" },
    ];
    expect(markPromptCacheTail(messages).at(-1)).toMatchObject({ role: "tool", cache_control: { type: "ephemeral" } });
  });

  it("marks the last text part of a parts-bearing tail", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ],
      },
    ];
    expect(markPromptCacheTail(messages)[0].content).toEqual([
      { type: "text", text: "one" },
      { type: "text", text: "two", cache_control: { type: "ephemeral" } },
    ]);
  });

  it("marks an image part when the tail ends with one", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
        ],
      },
    ];
    expect(markPromptCacheTail(messages)[0].content?.at(-1)).toMatchObject({ cache_control: { type: "ephemeral" } });
  });

  it("leaves a string-content tail unmarked", () => {
    const messages = [{ role: "user", content: "hello" }];
    expect(markPromptCacheTail(messages)[0]).not.toHaveProperty("cache_control");
  });

  it("honours skipTail like qodercli's skipCacheWrite", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
    ];
    const marked = markPromptCacheTail(messages, true);
    expect(marked[0].content?.[0]).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(marked[1].content?.[0]).not.toHaveProperty("cache_control");
  });

  it("does not mutate the input messages", () => {
    const tail = { role: "user", content: [{ type: "text", text: "hi" }] };
    const messages = [tail];
    markPromptCacheTail(messages);
    expect(tail.content[0]).not.toHaveProperty("cache_control");
  });

  it("marks the repeated contents array too", () => {
    // qodercli builds content and contents from one array, so a marker on the
    // parts must appear under both keys or the two shapes disagree.
    const parts = [{ type: "text", text: "look" }];
    const messages = [{ role: "user", content: parts, contents: parts }];
    const marked = markPromptCacheTail(messages)[0];
    expect(marked.content).toEqual(marked.contents);
    expect(marked.contents?.[0]).toMatchObject({ cache_control: { type: "ephemeral" } });
  });

  it("returns an empty array for an empty conversation", () => {
    expect(markPromptCacheTail([])).toEqual([]);
  });
});
