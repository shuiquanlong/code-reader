import { describe, expect, it } from "vitest";
import { checkedBriefing, contextBriefing, type ContextBundle } from "../src/reading/briefings";
import { prompt, SummaryError } from "../src/reading/summary";

const plan = { complete: false, signature: "int main()", targets: [] };
const bundle: ContextBundle = {
  valid: async () => true,
  files: ["internal/type.hpp", "internal/fn.cpp"],
  excerpts: [
    { kind: "type", name: "Pipe", signature: "class Pipe", evidence: ["void flush();"] },
    { kind: "function", name: "use", signature: "void use(Pipe& p)", evidence: ["p.flush();"] },
  ],
};
describe("fixed AI analysis targets", () => {
  const request = contextBriefing(plan, bundle);
  it("describes guarded writes and missing evidence without adding hidden source to the request", () => {
    const message = prompt(request.batch, false);
    expect(message).toContain("output parameters");
    expect(message).toContain("guard omitted");
    expect(message).toContain("#N:false");
    expect(message.endsWith("\n" + request.batch.input)).toBe(true);
    expect(message).not.toContain("internal/");
    expect(prompt({ ...request.batch, analysis: "outline" }, true)).not.toContain("guard omitted");
  });
  const a = { target: "t0", brief: "管道" }, b = { target: "t1", brief: "发送缓冲内容" };
  it("binds origins locally and never includes project paths", () => {
    expect(request.batch.input).not.toContain("internal/");
    const result = checkedBriefing(JSON.stringify({ items: [a, b] }), request, false, "Mock");
    expect(result.map(r => r.origin)).toEqual(["类型 · Pipe · Mock", "函数 · use · Mock"]);
    expect(result.map(r => r.nodeId)).toEqual(["context-0", "context-1"]);
  });
  it.each([
    { items: [b, a] }, { items: [a, a] }, { items: [a] }, { items: [a, b], edges: [] },
    { items: [a, { ...b, target: "t23" }] }, { items: [a, { ...b, link: "secret" }] },
    { items: [a, b], function: { brief: "unexpected" } },
    { items: [a, { ...b, brief: "<a>example</a>" }] },
  ])("rejects altered analysis envelopes and never accepts a partial mapping %#", value => {
    expect(() => checkedBriefing(JSON.stringify(value), request, false, "Mock")).toThrow(SummaryError);
  });
  it("screens symbol names independently from statements", () => {
    expect(() => contextBriefing(plan, { ...bundle, excerpts: [
      { kind: "function", name: "https://example.invalid", signature: "fn()", evidence: [] },
    ] })).toThrow("unsafe");
  });
});
