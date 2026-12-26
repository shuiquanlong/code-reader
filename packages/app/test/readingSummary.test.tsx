import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { layoutFlow, type AiItem, type Diagram, type DiagramNode, type NodeSourceSpan, type ReadingAi,
  type ReadingSnapshot } from "@tracer/core";
import { ReadingActions, readerNodes } from "../src/reading/ReadingCard";
import { UsageContent } from "../src/reading/ReadingUsage";
import { menuActions, primaryAction, ReadingAiToolbar } from "../src/reading/ReadingAiToolbar";
import { Labels, labels } from "../src/reading/labels";
import type { VSCodeHost } from "../src/host/VSCodeHost";
import { canNavigate, initialState, receive, stampOf } from "../src/reading/state";
import { anchorViewport, indexSummaries, summaryLayout, visibleItems } from "../src/reading/summary";

// Server-side tests exercise the rendered card content without mounting a React Flow canvas.
vi.mock("../src/canvas/nodes", () => ({ Handles: () => null }));
vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof React>();
  return { ...react, useLayoutEffect: react.useEffect };
});

const node: DiagramNode = { id: "n1", type: "text", kind: "layer", title: "run", x: 0, y: 0, width: 272, height: 52 };
const source: NodeSourceSpan = {
  nodeId: node.id, summary: "entry definition",
  spans: [{ spanIndex: 0, line: 1, start: 0, end: 6, text: "go(x);" }],
  calls: [{ callId: "go", spanIndex: 0, start: 0, end: 5, summary: "old call tooltip" }],
};
const merged: NodeSourceSpan = {
  nodeId: node.id, calls: [], summary: "entry definition",
  spans: ["x=1;", "y=x;"].map((text, i) => ({ text, line: 3, spanIndex: i, start: i * 4, end: i * 4 + 4 })),
};
const item = { nodeId: node.id, brief: "block summary", detail: "<img src=x>" };
const ai: ReadingAi = {
  mode: "manual", authorized: true, phase: "done", visible: true, items: [item],
  total: 3, pending: 0, failed: 0, batch: 1, batches: 1,
};

function renderCard(data: DiagramNode, location: NodeSourceSpan, items: AiItem[] = []) {
  const Card = readerNodes.reading;
  if (!Card) throw new Error("Missing reader node");
  const summaries = indexSummaries(items, [location]);
  return renderToStaticMarkup(
    <ReadingActions.Provider value={{ cursor: null, walk: null, selected: null, followWalk: false, reveal: vi.fn(), summaries }}>
      <Card id={data.id} type="reading" data={{ node: data, source: location }} dragging={false} draggable={false}
        selectable={false} selected={false} deletable={false} isConnectable={false} zIndex={0}
        positionAbsoluteX={0} positionAbsoluteY={0} />
    </ReadingActions.Provider>,
  );
}

describe("entry definition and card summaries", () => {
  it("provides an entry-only usage button independently of AI and renders all documentation as text", () => {
    const usage = { signature: "bool run(int x)", description: "<img src=invalid>", pattern: "run(x)",
      parameters: [{ declaration: "int x", doc: "输入值" }], returnType: "bool", returns: ["返回真"],
      exits: ["L7  return true;"], calls: ["test(x)"], notes: ["@pre x > 0"], partial: true };
    const entry = { ...node, kind: "start" as const };
    const location = { ...source, usage };
    expect(renderCard(entry, location)).toContain('aria-label="函数使用说明"');
    expect(renderCard(node, location)).not.toContain("reader-usage-button");
    expect(renderCard(entry, { ...location, summary: undefined })).not.toContain("reader-usage-button");
    const plain = renderToStaticMarkup(<UsageContent usage={usage} />);
    expect(plain).toContain("run(x)");
    expect(plain).toContain("输入值");
    expect(plain).toContain("部分源码信息");
    expect(plain).not.toMatch(/AI 补充|<img/);
    const generated = renderToStaticMarkup(<UsageContent usage={usage} item={item} />);
    expect(generated).toContain("AI 补充说明");
    expect(generated).not.toContain("<img");
  });

  it("keeps only the real entry's host-provided definition and separates AI text", () => {
    const entry = { ...node, kind: "start" as const };
    const plain = renderCard(entry, source);
    expect(plain).toContain('data-summary="entry definition"');
    expect(plain).not.toContain("reader-ai-cell");
    const generated = renderCard(entry, source, [item]);
    expect(generated).toContain("entry definition\n\nAI · block summary");
    expect(generated).toContain("&lt;img src=x&gt;");
    expect(generated).not.toContain("<img");
    expect(renderCard(entry, { ...source, summary: undefined })).not.toContain("data-summary");
  });

  it("keeps clickable call IDs without native, accessible or static tooltip fallbacks", () => {
    const html = renderCard(node, source);
    expect(html).toContain('data-call="go"');
    expect(html).not.toMatch(/data-summary|title=|aria-description|entry definition|old call tooltip|reader-ai-cell/);
    const generated = renderCard(node, source, [item]);
    expect(generated).toContain("AI · block summary");
    expect(generated).not.toMatch(/entry definition|old call tooltip|title=/);
  });

  it("renders the full brief and each guide field directly in the card as escaped text", () => {
    const brief = "判断缓存的版本是否与当前请求一致，必要时重新读取并更新本地记录";
    const html = renderCard({ ...node, kind: "start" }, source, [
      { ...item, brief, detail: "使用场景 · 重新打开文件\n主要流程 · 检查 <input> 后读取\n返回 · 读取结果" },
    ]);
    expect(html).toContain("<strong>" + brief + "</strong>");
    expect(html.match(/class="reader-ai-line"/g)).toHaveLength(3);
    expect(html).toContain("<b>主要流程</b> · 检查 &lt;input&gt; 后读取");
    expect(html).not.toMatch(/<input>|height:24px/);
    const single = renderCard(node, source, [{ ...item, detail: item.brief }]);
    expect(single).not.toContain("reader-ai-line");
  });

  it("isolates consecutive assignments, including a row with no result in a summarized block", () => {
    const plain = renderCard(node, merged);
    expect(plain).not.toMatch(/data-summary|aria-description|title=|reader-ai/);
    const html = renderCard(node, merged, [item, { nodeId: node.id, spanIndex: 1, brief: "second only" }]);
    expect(html.match(/reader-ai-cell/g)).toHaveLength(2);
    expect(html.match(/reader-ai-expand/g)).toHaveLength(2);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html.split("</div>")[0]?.split(">")[0]).not.toContain("data-summary");
    const rows = html.split('class="reader-row"');
    expect(rows[1]).not.toMatch(/summary|aria-description|reader-ai-expand/);
    expect(rows[2]).toContain('data-summary="AI · second only"');
    expect(rows[2]).toContain("<strong>second only</strong>");
    expect(rows[2]).toContain("<strong>block summary</strong>");
    expect(rows[2]).toContain('class="reader-ai-line">&lt;img src=x&gt;</span>');
    const rowOnly = renderCard(node, merged, [{ ...item, spanIndex: 0 }]);
    expect(rowOnly).toContain('data-annotated="true"');
    expect(rowOnly.match(/reader-ai-cell/g)).toHaveLength(1);
    expect(rowOnly.split('class="reader-row"')[2]).not.toContain("reader-ai-cell");
  });

  it("does not expand unconfirmed, hidden, missing or synthetic targets", () => {
    expect(visibleItems({ ...ai, mode: "off" })).toHaveLength(0);
    expect(visibleItems({ ...ai, visible: false })).toHaveLength(0);
    expect(visibleItems({ ...ai, phase: "unavailable" })).toHaveLength(0);
    const summaries = indexSummaries([item, { ...item, nodeId: "page-1" }, { ...item, spanIndex: 7 }], [merged]);
    expect(summaries.size).toBe(1);
    expect(summaries.get(node.id)?.rows.size).toBe(0);
  });
});

describe("local display geometry", () => {
  it("keeps the base graph immutable, caches expanded dimensions and preserves a fractional viewport", () => {
    const graph: Diagram = { version: 1, title: "run", nodes: [node, { ...node, id: "n2" }].map(n => ({ ...n })),
      edges: [{ id: "e", fromNode: "n1", toNode: "n2" }] };
    layoutFlow(graph.nodes, graph.edges);
    const original = structuredClone(graph);
    const measured = new Map([[node.id, 187.2]]);
    const expanded = summaryLayout(graph, measured);
    expect(graph).toEqual(original);
    expect(expanded.nodes[0]?.height).toBe(188);
    expect(expanded.nodes[1]?.height).toBe(node.height);
    expect(expanded.edges).toBe(graph.edges);
    expect(summaryLayout(graph, new Map())).toBe(graph);
    expect(summaryLayout(graph, new Map([[node.id, 188]]))).toBe(expanded);
    expect(summaryLayout(graph, new Map([[node.id, 0]]))).toBe(graph);
    const taller = summaryLayout(graph, new Map([[node.id, 981], ["n2", 96]]));
    expect(taller.nodes[1]!.y).toBeGreaterThan(taller.nodes[0]!.y + 981);
    expect(taller.nodes[1]!.height).toBe(96);
    const view = { x: 91.75, y: -400, zoom: 1.375 };
    const moved = anchorViewport(graph, expanded, view, "n2");
    expect(moved.zoom).toBe(view.zoom);
    expect(moved.y).toBe(view.y - (188 - node.height) * view.zoom);
    expect(anchorViewport(expanded, graph, moved, "n2")).toEqual(view);
    expect(anchorViewport(graph, expanded, view, "n1")).toBe(view);
  });
});

describe("independent summary state", () => {
  const snapshot: ReadingSnapshot = {
    kind: "event", type: "readingSnapshot", sessionId: "s", revision: 1, documentVersion: 1, title: "run",
    line: 1, fileName: "sample.cpp", viewKey: "f/1", measure: false, pinned: false, diagram: null, sources: [source],
    symbols: [], focus: { nodeId: node.id }, ai,
    walk: { nodeId: node.id, spanIndex: 0, step: 1, choices: [], explanation: "go", status: "playing",
      canBack: false, canReselect: false },
  };
  const first = receive(initialState, snapshot);
  const event = { kind: "event", type: "readingAi", ...stampOf(snapshot), viewKey: snapshot.viewKey, ai } as const;

  it("keeps navigation, playback, graph and existing results stable throughout progress", () => {
    const running = receive(first, { ...event, ai: { ...ai, phase: "running", items: [{ ...item }] } });
    expect(canNavigate(running)).toBe(true);
    expect(running.ai?.items).toBe(first.ai?.items);
    expect(running.hintRevision).toBe(first.hintRevision);
    expect(running.cursor).toBe(first.cursor);
    expect(running.walk).toBe(first.walk);
    expect(running.snapshot).toBe(first.snapshot);
    const hidden = receive(running, { ...event, ai: { ...ai, visible: false } });
    expect(hidden.hintRevision).toBeGreaterThan(running.hintRevision);
    expect(visibleItems(hidden.ai)).toHaveLength(0);
    const revoked = receive(first, { ...event, ai: { ...ai, authorized: false, items: [] } });
    expect(revoked.hintRevision).toBeGreaterThan(first.hintRevision);
    expect(revoked.snapshot?.ai).toBeUndefined();
  });

  it("rejects wrong pages, old revisions and late updates after edits", () => {
    expect(receive(first, { ...event, viewKey: "f/2" })).toBe(first);
    expect(receive(first, { ...event, revision: 0 })).toBe(first);
    const edit = receive(first, { kind: "event", type: "readingState", ...stampOf(snapshot),
      revision: 2, documentVersion: 2, busy: true, pinned: false });
    expect(edit.ai).toBeUndefined();
    expect(receive(edit, event)).toBe(edit);
  });

  it.each([
    ["zh-CN", 1, 0, "重试 1 项", "已生成 7/8 · 失败 1"],
    ["zh-CN", 8, 0, "重试 8 项", "已生成 0/8 · 失败 8"],
    ["en", 1, 2, "Retry 1 item", "Generated 5/8 · 1 failed"],
  ] as const)("shows only successful rows in coverage and failed counts in retry, case %#", (lang, failed, pending, label, coverage) => {
    const state: ReadingAi = { ...ai, phase: "error", total: 8, pending, failed };
    const html = renderToStaticMarkup(
      <Labels.Provider value={labels(lang)}>
        <ReadingAiToolbar enabled snapshot={snapshot} ai={state} host={{} as VSCodeHost} />
      </Labels.Provider>,
    );
    expect(html).toContain('aria-label="' + label + '"');
    expect(html).toContain(coverage);
    expect(html).not.toContain("8/8");
  });

  it.each(["flow", "calls", "classes", "map", "architecture"] as const)("uses the top AI entry for %s", tab => {
    const state: ReadingAi = { ...ai, enhanced: true, items: [], phase: "idle", architecture: { phase: "idle", root: "sample" } };
    const html = renderToStaticMarkup(<ReadingAiToolbar tab={tab} enabled snapshot={snapshot} ai={state}
      project={{ phase: "ready", done: 1, generation: 1, total: 1, skipped: 0, back: false,
        [tab]: { nodes: [{ id: "one", kind: "function", label: "main" }], edges: [], partial: false } }}
      host={{} as VSCodeHost} />);
    expect(html).toContain('aria-label="AI 分析"');
    expect(html).toContain('data-action="analyze"');
    expect(html).toContain('data-auto="false"');
  });

  it("labels the final request and guide-only retries and exposes a separate multi-section action", () => {
    const render = (state: ReadingAi) => renderToStaticMarkup(
      <ReadingAiToolbar enabled snapshot={snapshot} ai={state} host={{} as VSCodeHost} />,
    );
    expect(render({ ...ai, phase: "running", overview: "running" })).toContain("汇总函数介绍");
    expect(render({ ...ai, phase: "error", overview: "retry" })).toContain("重试函数介绍");
    expect(menuActions(ai, true)).toContain("whole");
    expect(menuActions({ ...ai, allPages: true }, true)).not.toContain("whole");
    expect(menuActions({ ...ai, mode: "off" }, true)).not.toContain("whole");
  });

  it("keeps cancellation, continuation, retries and visibility as explicit distinct actions", () => {
    expect(primaryAction({ ...ai, mode: "off", phase: "idle" })).toBe("generate");
    expect(primaryAction({ ...ai, phase: "running" })).toBe("cancel");
    expect(primaryAction({ ...ai, pending: 2 })).toBe("continue");
    expect(primaryAction({ ...ai, phase: "error" })).toBe("retry");
    expect(primaryAction({ ...ai, visible: false })).toBe("show");
    expect(primaryAction(ai)).toBe("hide");
    expect(primaryAction({ ...ai, mode: "hover", phase: "idle", total: 0 })).toBe("generate");
    expect(menuActions({ ...ai, items: [], outline: {
      key: "graph", partial: false, origin: "model", edges: [],
      nodes: [{ id: "a", kind: "step", title: "初始化", nodeId: "x", line: 1, members: ["x"] }],
    }, phase: "idle" })).toContain("clear");
    expect(menuActions(ai)).toEqual(["local", "model", "copy", "paste", "file", "hide", "regenerate", "clear", "confirmation", "revoke"]);
    expect(menuActions({ ...ai, items: [], mode: "off", phase: "idle", authorized: false })).toEqual(["local", "model", "copy", "paste", "file", "confirmation"]);
    expect(menuActions({ ...ai, phase: "running" })).not.toContain("confirmation");
    expect(menuActions({ ...ai, failed: 7 })).toContain("copyFailed");
    expect(primaryAction({ ...ai, mode: "off", transfer: true, waiting: true })).toBe("paste");
    expect(primaryAction({ ...ai, transfer: true, pending: 4 })).toBe("copy");
    expect(visibleItems({ ...ai, mode: "off", transfer: true })).toEqual(ai.items);
    expect(menuActions({ ...ai, phase: "unavailable" })).toEqual(["revoke"]);
  });
});
