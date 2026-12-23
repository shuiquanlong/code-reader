import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, focusAt, type ReadingDocument, Walkthrough } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
let doc: ReadingDocument | undefined;
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
});
afterEach(() => doc?.dispose());

async function build(text: string) {
  doc = await createReadingDocument(engine, "large.cpp", text, "cpp");
  const key = doc.functions[0]!.key;
  const flow = doc.build(key);
  return { document: doc, flow, pages: flow.pages!, semantic: flow.semantic!, key };
}

const largeFunction = (calls: number) => [
  "void run() {",
  ...Array.from({ length: calls }, (_, i) => `  process(${i + 1});`),
  "}",
].join("\r\n");

describe("BIG01 · paged C/C++ flow", () => {
  it("locates node 250 in the full graph before any layout and reuses previously visited pages", async () => {
    const text = largeFunction(300);
    const { document, flow, semantic, pages, key } = await build(text);
    expect(document.layoutCount).toBe(0);
    expect(semantic.diagram.nodes).toHaveLength(302);
    expect(semantic.control).toHaveLength(301);
    expect(semantic.truncated).toBe(false);
    expect(flow.truncated).toBe(false);
    expect(pages.count).toBeGreaterThan(2);
    const target = semantic.diagram.nodes[249]!.id;
    const offset = text.indexOf("process(249)");
    expect(focusAt(flow.sources, offset)?.nodeId).toBe(target);
    const index = pages.pageFor(target)!;
    expect(index).toBeGreaterThan(0);
    const selected = pages.get(index);
    expect(selected.page).toMatchObject({ index, total: 302, truncated: false });
    expect(focusAt(selected.sources, offset)?.nodeId).toBe(target);
    const span = selected.sources.find(s => s.nodeId === target)!.spans[0]!;
    expect(text.slice(span.start, span.end)).toBe("process(249);");
    expect(document.layoutCount).toBe(1);
    const visited: string[] = [];
    for (let i = 0; i < pages.count; i++) {
      const projection = pages.get(i);
      expect(projection.diagram.nodes.length).toBeLessThanOrEqual(120);
      const visible = new Set(projection.diagram.nodes.map(n => n.id));
      for (const edge of projection.diagram.edges) {
        expect(visible.has(edge.fromNode) && visible.has(edge.toNode)).toBe(true);
      }
      for (const link of projection.page!.links) {
        expect(visible.has(link.nodeId)).toBe(true);
        expect(link.index).toBe(i + 1);
        expect(pages.pageFor(link.nodeId)).toBeUndefined();
      }
      visited.push(...projection.diagram.nodes.filter(n => semantic.steps[n.id]).map(n => n.id));
    }
    expect(visited).toEqual(semantic.diagram.nodes.map(n => n.id));
    expect(document.build(key)).toBe(flow);
    expect(pages.get(index)).toBe(selected);
    expect(flow.diagram).toBe(pages.get(0).diagram);
    expect(document.layoutCount).toBe(pages.count);
    expect(pages.pageFor("not-a-node")).toBeUndefined();
    expect(() => pages.get(pages.count)).toThrow(RangeError);
    expect(() => pages.get(-1)).toThrow(RangeError);
  });

  it("steps and backtracks over the actual continuation edge without entering a synthetic card", async () => {
    const { semantic, pages } = await build(largeFunction(300));
    const crossing = semantic.control.find(e => pages.pageFor(e.from) !== pages.pageFor(e.to))!;
    const walk = new Walkthrough(semantic, "zh-CN");
    const origin = walk.dispatch({ type: "start", nodeId: crossing.from });
    expect(pages.get(0).page!.links).toHaveLength(1);
    expect(walk.dispatch({ type: "next" })).toMatchObject({ nodeId: crossing.to, viaEdgeId: crossing.edgeId });
    expect(pages.pageFor(walk.state!.nodeId)).toBe(1);
    expect(walk.dispatch({ type: "back" })).toEqual(origin);
    expect(pages.pageFor(walk.state!.nodeId)).toBe(0);
  });

  it("links a backwards goto to an earlier section while keeping its actual label target", async () => {
    const { semantic, pages } = await build(`void scan() { again: ${"read();".repeat(150)} goto again; }`);
    const jump = semantic.control.find(e => e.kind === "goto")!;
    expect(pages.pageFor(jump.from)).toBe(1);
    expect(pages.pageFor(jump.to)).toBe(0);
    expect(pages.get(1).page?.links).toEqual([{ nodeId: expect.any(String), index: 0 }]);
    const walk = new Walkthrough(semantic, "zh-CN");
    walk.dispatch({ type: "start", nodeId: jump.from });
    expect(walk.dispatch({ type: "next" })).toMatchObject({ nodeId: jump.to, viaEdgeId: jump.edgeId });
    expect(semantic.steps[jump.to]?.kind).toBe("label");
    expect(walk.dispatch({ type: "back" })?.nodeId).toBe(jump.from);
  });

  it.each([118, 119])("keeps the exact 120-node boundary with %i calls plus entry and exit", async calls => {
    const { pages, semantic } = await build(largeFunction(calls));
    expect(semantic.truncated).toBe(false);
    expect(semantic.diagram.nodes).toHaveLength(calls + 2);
    expect(pages.count).toBe(calls === 118 ? 1 : 2);
    expect(pages.get(0).diagram.nodes.length).toBeLessThanOrEqual(120);
    expect(pages.get(0).page?.truncated).toBe(false);
  });

  it("preserves analysis warnings independently of display pagination on deeply nested input", async () => {
    const text = `void f(bool x) { ${"if (x) { ".repeat(270)} work(); ${"}".repeat(270)} }`;
    const { semantic, pages, flow } = await build(text);
    expect(semantic.truncated).toBe(true);
    expect(flow.warning).toContain("上限");
    expect(pages.get(0).page?.truncated).toBe(true);
    expect(pages.get(0).diagram.nodes.length).toBeLessThanOrEqual(120);
    expect(semantic.diagram.nodes.some(n => semantic.steps[n.id]?.stopReason === "limit")).toBe(true);
  });
});
