import { describe, expect, it } from "vitest";
import { escapeRegExp } from "../util.js";

describe("escapeRegExp", () => {
  it("escapes regex metacharacters", () => {
    expect(escapeRegExp("a.b*c")).toBe("a\\.b\\*c");
    expect(new RegExp(escapeRegExp("<x>")).test("<x>")).toBe(true);
  });
});
