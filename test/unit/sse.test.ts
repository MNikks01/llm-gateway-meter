import { describe, expect, it } from "vitest";
import { inspectEvent, SseSplitter } from "../../src/modules/gateway/sse.js";

describe("SseSplitter", () => {
  it("emits only complete events, across arbitrary chunk boundaries and CRLF", () => {
    const s = new SseSplitter();
    expect(s.push('data: {"a"')).toEqual([]);
    expect(s.push(":1}\r\n\r\ndata: [DO")).toEqual(['data: {"a":1}\n\n']);
    expect(s.push("NE]\n\n")).toEqual(["data: [DONE]\n\n"]);
    expect(s.push("data: tail")).toEqual([]);
    expect(s.rest()).toBe("data: tail");
  });
});

describe("inspectEvent", () => {
  it("finds usage on the final usage-only chunk", () => {
    const e = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } })}\n\n`;
    expect(inspectEvent(e)).toEqual({ usage: { prompt_tokens: 12, completion_tokens: 3 }, usageOnly: true });
  });

  it("keeps a content chunk that also carries usage", () => {
    const e = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`;
    expect(inspectEvent(e).usageOnly).toBe(false);
  });

  it("ignores [DONE], comments, null usage and malformed JSON", () => {
    expect(inspectEvent("data: [DONE]\n\n")).toEqual({ usageOnly: false });
    expect(inspectEvent(": keep-alive\n\n")).toEqual({ usageOnly: false });
    expect(inspectEvent(`data: ${JSON.stringify({ choices: [{}], usage: null })}\n\n`)).toEqual({ usageOnly: false });
    expect(inspectEvent("data: {not json\n\n")).toEqual({ usageOnly: false });
    expect(inspectEvent(`data: ${JSON.stringify({ usage: { prompt_tokens: -1, completion_tokens: 2 } })}\n\n`)).toEqual({
      usageOnly: false,
    });
  });
});
