import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AiOutline, ReadingAi, ReadingSnapshot } from "@tracer/core";
import type { VSCodeHost } from "../src/host/VSCodeHost";
import { BusinessCanvas, FunctionModes, outlineDiagram, visibleOutline } from "../src/reading/BusinessView";
import { ReadingCanvas } from "../src/reading/ReadingCanvas";
import { ViewHistory } from "../src/reading/state";

vi.mock("../src/reading/ReadingCanvas", () => ({ ReadingCanvas: vi.fn(() => null) }));

const graph: AiOutline = {
  key: "example", partial: false, origin: "test",
  nodes: [
    { id: "a", kind: "decision", title: "校验消息", detail: "确认是否允许发送", nodeId: "n1", line: 12, members: ["n1", "n2"] },
    { id: "b", kind: "outcome", title: "返回失败", nodeId: "n3", line: 15, members: ["n3"] },
    { id: "c", kind: "step", title: "写入队列", nodeId: "n4", line: 16, spanIndex: 1, members: ["n4"] },
  ],
  edges: [{ from: "a", to: "c", label: "通过" }, { from: "a", to: "b", label: "无效" }],
};
const snapshot: ReadingSnapshot = {
  kind: "event", type: "readingSnapshot", sessionId: "s", revision: 3, documentVersion: 8,
  diagram: { version: 1, title: "原图", nodes: [], edges: [] }, title: "send", viewKey: "send/p0",
  language: "zh-CN", fileName: "worker.cpp", line: 11, measure: true, pinned: false, symbols: [], focus: null,
  page: { index: 0, count: 2, total: 124, start: 1, end: 100, truncated: false, links: [{ nodeId: "page-1", index: 1 }] },
  sources: [{ nodeId: "n1", calls: [], spans: [{ spanIndex: 0, line: 12, start: 9, end: 15, text: "call();" }] }],
};

describe("AI-owned overview", () => {
  it("shows no overview for local data, ordinary summaries, hidden results or disabled AI", () => {
    const ai: ReadingAi = { mode: "manual", phase: "done", items: [{ nodeId: "n1", brief: "调用" }],
      total: 1, pending: 0, failed: 0, batch: 1, batches: 1, visible: true, authorized: true };
    expect(visibleOutline()).toBeUndefined();
    expect(visibleOutline(ai)).toBeUndefined();
    expect(visibleOutline({ ...ai, outline: graph, visible: false })).toBeUndefined();
    expect(visibleOutline({ ...ai, outline: graph, mode: "off" })).toBeUndefined();
    expect(visibleOutline({ ...ai, outline: graph })).toBe(graph);
  });

  it("keeps the overview action available after a partial summary and prevents duplicate requests", () => {
    const ai: ReadingAi = { mode: "manual", phase: "error", message: "L57 · 跳过受限内容", items: [],
      total: 9, pending: 0, failed: 1, batch: 1, batches: 1, visible: true, authorized: true };
    const render = (state: ReadingAi) => renderToStaticMarkup(<FunctionModes ai={state} enabled en={false}
      paged={false} overview={!!state.outline} request={vi.fn()} setDetailKey={vi.fn()} />);
    const html = render(ai);
    expect(html).toMatch(/详细.*点击「概要」单独生成.*概要/);
    expect(html).toContain("重试 1 项");
    expect(html).toContain("L57");
    expect(html).not.toMatch(/<button[^>]+disabled[^>]*>概要/);
    expect(render({ ...ai, phase: "running" })).toMatch(/<button[^>]+disabled[^>]*>概要/);
    expect(render({ ...ai, outline: graph })).toContain("点击步骤查看源码");
  });

  it("preserves the AI branches and text with no local start, end, page link or fallback edge", () => {
    const d = outlineDiagram(graph);
    expect(d.nodes.map(n => n.title)).toEqual(graph.nodes.map(n => n.title));
    expect(d.nodes[0]?.subtitle).toBe("确认是否允许发送");
    expect(d.edges.map(e => [e.fromNode, e.toNode, e.label])).toEqual([["a", "c", "通过"], ["a", "b", "无效"]]);
    expect(d.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    expect(outlineDiagram({ ...graph, nodes: graph.nodes.slice(0, 1), edges: [] }).nodes).toHaveLength(1);
  });

  it("opens the approved anchor even for another section and never reveals graph IDs", () => {
    const reveal = vi.fn();
    renderToStaticMarkup(<BusinessCanvas snapshot={snapshot} outline={graph} cursor={{ nodeId: "n2" }}
      host={{} as VSCodeHost} history={new ViewHistory()} reveal={reveal} />);
    const canvas = vi.mocked(ReadingCanvas).mock.calls.at(-1)?.[0];
    expect(canvas?.snapshot).toMatchObject({ sources: [], measure: false, viewKey: "send/p0/ai/example" });
    expect(canvas?.snapshot.page).toBeUndefined();
    expect(canvas?.items).toEqual([]);
    expect(canvas?.cursor?.nodeId).toBe("a");
    canvas?.reveal?.({ nodeId: "c" });
    canvas?.reveal?.({ nodeId: "made-up" });
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(reveal).toHaveBeenCalledWith({ nodeId: "n4", spanIndex: 1 });
    expect(snapshot.sources[0]?.spans[0]?.text).toBe("call();");
  });
});
