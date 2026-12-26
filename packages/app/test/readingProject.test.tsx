import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HostEvent, NodeSourceSpan, ProjectGraph, ProjectState, ReadingSnapshot } from "@tracer/core";
import { initialState, receive, stampOf, ViewHistory } from "../src/reading/state";
import { callChoices, DefinitionButton, initializerChoices, ProjectDefinitions } from "../src/reading/ProjectDefinition";
import { anchorProject, projectLayout, projectSelection } from "../src/reading/projectGraph";
import { ProjectActions, ProjectDetails, projectNodes } from "../src/reading/ProjectCards";
import { ReadingProject, ReadingTabs } from "../src/reading/ReadingProject";
import { ReadingArchitecture } from "../src/reading/ReadingArchitecture";
import { FileGuide } from "../src/reading/FileGuide";
import { ClassGuide } from "../src/reading/ClassGuide";
import { Labels, labels } from "../src/reading/labels";

vi.mock("../src/canvas/nodes", () => ({ Handles: () => null }));
vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof React>();
  return { ...react, useLayoutEffect: react.useEffect };
});

const graph: ProjectGraph = {
  current: "root", partial: true, caption: "2 个调用者 · 4 个调用点 · 2 个文件",
  nodes: [
    { id: "root", kind: "function", label: "handle()", expandable: true, openable: true, definition: true },
    { id: "a", kind: "function", label: "parse()", detail: "a.cpp" },
    { id: "b", kind: "function", label: "parse()", detail: "b.cpp" },
  ],
  edges: [
    { id: "root", from: "root", to: "root", kind: "call", recursive: true },
    { id: "a-1", from: "root", to: "a", kind: "candidate", links: [{ id: "x", label: "<script>", detail: "a.cpp · L1" }] },
    { id: "b-1", from: "root", to: "b", kind: "candidate" },
  ],
};
const ready: ProjectState = {
  phase: "ready", generation: 2, done: 100, total: 100, skipped: 1, back: false, calls: graph,
};
const snapshot: ReadingSnapshot = {
  kind: "event", type: "readingSnapshot", sessionId: "s", documentVersion: 1, revision: 1,
  title: "handle", fileName: "handle.cpp", viewKey: "handle/42", line: 11, focus: null,
  diagram: { version: 1, title: "handle", nodes: [], edges: [] },
  pinned: false, measure: false, sources: [], symbols: [], project: ready,
};
const event = (project: ProjectState): Extract<HostEvent, { type: "readingProject" }> => ({
  kind: "event", type: "readingProject", ...stampOf(snapshot), viewKey: snapshot.viewKey, project,
});

describe("reading project updates", () => {
  it("offers AI scanning without a source index and shows an actionable reason when blocked", () => {
    const render = (blocked?: "trust" | "workspace" | "choose" | "remote") =>
      renderToStaticMarkup(<ReadingArchitecture history={new ViewHistory()} en={false} enabled send={() => {}}
        ai={{ mode: "off", phase: "unavailable", visible: true, authorized: false, items: [],
          total: 0, pending: 0, failed: 0, batch: 0, batches: 0,
          architecture: { phase: "idle", root: blocked ? undefined : "reader", blocked } }} />);
    expect(render()).toContain("点击顶部「AI 分析」");
    expect(render()).toContain('data-view="main"');
    expect(render()).toContain("全局主流程");
    expect(render()).toContain("业务流程");
    expect(render()).not.toContain('data-action="architecture" disabled');
    expect(render()).toContain("启用手动模式");
    expect(render("trust")).toContain("管理工作区信任");
    expect(render("workspace")).toContain("打开项目文件夹");
    expect(render("choose")).toContain("选择项目文件夹");
    expect(render("remote")).toContain("本地窗口");
    expect(render("workspace")).not.toContain('data-action="architecture"');
  });

  it("replaces a main flow independently while keeping the saved architecture key", () => {
    const base = receive(initialState, snapshot);
    const scan = { key: "same", model: "demo", time: 1, files: 3, sampled: 3, skipped: 0 };
    const report = { ...scan, diagrams: [{ title: "Modules", graph }, { title: "Flow", graph }] };
    const update = (key?: string): Extract<HostEvent, { type: "readingAi" }> => ({
      kind: "event", type: "readingAi", ...stampOf(snapshot), viewKey: snapshot.viewKey,
      ai: { phase: "idle", mode: "manual", items: [], visible: true, authorized: true, total: 0, pending: 0,
        batch: 0, batches: 0, failed: 0, architecture: { phase: "idle", report: { ...report,
          mainFlow: key ? { ...scan, graph, title: "Entry", key } : undefined } } },
    });
    const before = receive(base, update());
    const first = receive(before, update("one"));
    const progress = receive(first, update("one"));
    expect(progress.ai?.architecture?.report).toBe(first.ai?.architecture?.report);
    expect(progress.ai?.architecture?.report?.mainFlow?.key).toBe("one");
    const after = receive(progress, update("two"));
    expect(after.ai?.architecture?.report?.mainFlow?.key).toBe("two");
    expect(after.ai?.architecture?.report?.diagrams).toEqual(report.diagrams);
  });

  it("rejects stale project responses and retains the exact source and flow objects", () => {
    const state = receive(initialState, snapshot);
    const update = event({ ...ready, generation: 3 });
    const fresh = receive(state, update);
    expect(fresh.snapshot).toBe(snapshot);
    expect(fresh.project).toBe(update.project);
    expect(receive(fresh, event(ready))).toBe(fresh);
    for (const wrong of [{ sessionId: "other" }, { viewKey: "another" }, { revision: 2 }, { documentVersion: 8 }]) {
      expect(receive(fresh, { ...update, ...wrong })).toBe(fresh);
    }
    const busy = receive(fresh, { kind: "event", type: "readingState", ...stampOf(snapshot), pinned: false, busy: true });
    expect(receive(busy, update)).toBe(busy);
  });

  it("retains previous geometry during progress and accepts replacement graphs on completion", () => {
    const scan = { ...ready, phase: "indexing" as const, done: 0, generation: 3 };
    const state = receive(receive(initialState, snapshot), event(scan));
    const next = receive(state, event({ ...scan, calls: { ...graph }, done: 20 }));
    expect(next.project?.calls).toBe(graph);
    expect(next.project?.done).toBe(20);
    const fresh = { ...ready, generation: 4, calls: { ...graph, partial: false } };
    expect(receive(next, event(fresh)).project?.calls).toBe(fresh.calls);
  });

  it("shows type search and navigable source evidence, retaining class geometry during indexing", () => {
    const classes: ProjectGraph = { partial: false, current: "p", nodes: [
      { id: "p", kind: "type", classKind: "class", label: "Reader" },
      { id: "q", kind: "type", classKind: "struct", label: "Input" },
    ], edges: [{ id: "pq", from: "p", to: "q", kind: "composes", links: [
      { id: "location", label: "input", detail: "read.hpp:5" },
    ] }] };
    const view = renderToStaticMarkup(<ReadingProject session="s" view="classes" history={new ViewHistory()}
      command={vi.fn()} project={{ ...ready, classes }} />);
    expect(view).toContain('data-view="classes"');
    expect(view).toContain("查找类型");
    const details = renderToStaticMarkup(<ProjectDetails graph={classes} edge={classes.edges[0]} />);
    expect(details).toMatch(/组合.*Reader.*Input.*input.*read.hpp:5/);
    const scan = { ...ready, classes, phase: "indexing" as const };
    const state = receive(receive(initialState, snapshot), event(scan));
    expect(receive(state, event({ ...scan, classes: undefined, done: 5 })).project?.classes).toBe(classes);
    const missing = renderToStaticMarkup(<ReadingProject session="s" view="classes" history={new ViewHistory()} project={ready} />);
    expect(missing).toContain("未找到类");
    expect(missing).not.toContain('data-action="findClass"');
  });

  it("renders class roles, collaboration, grouped member notes and local source links only for a matching diagram", () => {
    const classes: ProjectGraph = { partial: false, classKey: "key", nodes: [
      { id: "c", kind: "type", classKind: "class", label: "Store", detail: "store.hpp",
        members: [{ id: "f", kind: "field", name: "size", line: 5, signature: "int size", comment: "<script>" },
          { id: "m", kind: "method", name: "save", line: 6, signature: "bool save()" }] },
      { id: "d", kind: "type", classKind: "struct", label: "Data" },
    ], edges: [{ id: "r", from: "c", to: "d", kind: "depends" }] };
    const rows = new Map([["c", "持久化数据"], ["m", "保存内容"], ["r", "接收输入"], ["overview", "模块协作"]]
      .map(([id, brief]) => [id!, { nodeId: id!, brief: brief!, detail: brief + "详情" }]));
    const item = classes.nodes[0]!;
    const Card = projectNodes.project;
    const html = renderToStaticMarkup(
      <ClassGuide.Provider value={{ rows, send: vi.fn() }}>
        <ProjectActions.Provider value={{ view: "classes", command: vi.fn(), selected: "node/c", select: vi.fn(), locate: vi.fn() }}>
          <Card id="c" type="project" data={{ item, current: true }} dragging={false} draggable={false}
            selectable={false} selected={false} deletable={false} isConnectable={false} zIndex={0}
            positionAbsoluteX={0} positionAbsoluteY={0} />
          <ProjectDetails node={item} graph={classes} />
          <ProjectDetails edge={classes.edges[0]} graph={classes} />
        </ProjectActions.Provider>
      </ClassGuide.Provider>);
    expect(html).toMatch(/AI · 持久化数据.*补全成员.*成员变量.*int size.*L5.*成员函数.*保存内容详情/s);
    expect(html).toContain("接收输入详情");
    expect(html).not.toContain("<script>");
    const render = (key: string) => renderToStaticMarkup(<ReadingProject session="s" view="classes"
      history={new ViewHistory()} command={vi.fn()} explain={vi.fn()} project={{ ...ready, classes }} ai={{
        phase: "unavailable", mode: "manual", items: [], visible: true, total: 0, batch: 0, batches: 0, failed: 0, pending: 0,
        authorized: true, classGuide: { key, model: "Test", rows: [...rows.values()] },
      }} />);
    expect(render("key")).toContain("模块协作详情");
    expect(render("stale")).not.toContain("模块协作详情");
    expect(render("stale")).not.toContain('data-action="classes"');
    expect(projectLayout(classes, true, true).boxes[0]?.height).toBe(116);
  });

  it("lists local evidence or AI notes inline, retains signatures and isolates type members", () => {
    const symbols: ReadingSnapshot["symbols"] = [
      { nodeId: "a", name: "Packet", line: 10, category: "type", comment: "@ingroup IO\n@brief 单字节报文。" },
      { nodeId: "b", ownerId: "a", name: "valid", line: 23, category: "definition", signature: "bool valid() const" },
      { nodeId: "c", ownerId: "a", name: "raw", line: 30, category: "field", signature: "unsigned raw" },
      { nodeId: "d", name: "send", line: 50, category: "definition", signature: "void send()" },
    ];
    const render = (typeId?: string) => renderToStaticMarkup(<FileGuide
      snapshot={{ ...snapshot, diagram: null, fileGuide: { typeId }, symbols }}
      notes={[{ nodeId: "b", brief: "判断报文是否合法。", detail: "排除保留值。<img>" }]}
      enabled open={vi.fn()} reveal={vi.fn()} />);
    const file = render();
    expect(file).toContain("单字节报文。");
    expect(file).toContain("Packet · 成员");
    expect(file).toContain("send · 流程");
    const type = render("a");
    expect(type).not.toContain("send");
    expect(type).toContain("valid · 流程");
    expect(type).toContain("判断报文是否合法。");
    expect(type).toContain("排除保留值。&lt;img&gt;");
    expect(type).toContain("bool valid() const");
    expect(type).toContain("unsigned raw");
  });

  it("localizes the tabs and offers only the actions valid for the current phase", () => {
    const en = renderToStaticMarkup(<Labels.Provider value={labels("en")}>
      <ReadingTabs tab="calls" change={vi.fn()} enabled />
    </Labels.Provider>);
    expect(en).toContain('data-tab="calls" aria-pressed="true"');
    expect(en).toMatch(/Guide.*Calls.*Classes.*Project/);
    const render = (phase: ProjectState["phase"]) => renderToStaticMarkup(
      <ReadingProject session="s" view="calls" history={new ViewHistory()} command={vi.fn()}
        project={{ ...ready, phase, message: "<img>" }} />,
    );
    const scanning = render("indexing");
    expect(scanning).toContain('data-action="cancel"');
    expect(scanning).toContain("<progress");
    expect(scanning).toContain("上次结果");
    expect(scanning).not.toContain("<img>");
    expect(render("cancelled")).toContain('data-action="start"');
    expect(render("unavailable")).not.toMatch(/data-action="(start|refresh|cancel)"/);
    expect(render("ready")).toMatch(/刷新索引.*部分结果.*2 个调用者/);
  });
});

describe("project cards, anchors and navigation", () => {
  it("links a single constructor directly and offers a choice when its arguments contain another call", () => {
    const initializers = initializerChoices([{ callId: "init", text: "Box(int)",
      initializer: { nodeId: "n", label: "构造 Box", line: 1 } }]);
    const render = (source: NodeSourceSpan) => renderToStaticMarkup(
      <ProjectDefinitions.Provider value={{ go: vi.fn(), hints: new Map(), disabled: false, initializers }}>
        <DefinitionButton source={source} />
      </ProjectDefinitions.Provider>);
    const source = { nodeId: "n", spans: [], calls: [] };
    expect(render(source)).toContain('data-action="definition"');
    expect(render(source)).not.toContain("aria-haspopup");
    expect(render({ ...source, nodeId: "other" })).toBe("");
    expect(render({ ...source, calls: [{ callId: "inner", spanIndex: 0, start: 5, end: 8 }] }))
      .toContain('aria-haspopup="dialog"');
  });

  it("keeps recursive and ambiguous edges distinct, and draws only links to visible nodes", () => {
    const layout = projectLayout({ ...graph, edges: [...graph.edges, { id: "x", from: "root", to: "absent", kind: "call" }] });
    expect(layout.nodes).toHaveLength(3);
    expect(layout.edges.map(e => e.id)).toEqual(["root", "a-1", "b-1"]);
    expect(layout.edges[0]).toMatchObject({ sourceHandle: "s-right", targetHandle: "t-top" });
    expect(projectSelection(graph, "node/root")).toEqual({ node: graph.nodes[0], edge: undefined });
    expect(projectSelection(graph, "edge/root")).toEqual({ node: undefined, edge: graph.edges[0] });
    expect(projectSelection(graph, "node/absent").node).toBeUndefined();
    expect(projectLayout(graph, true).edges[1]).toMatchObject({ sourceHandle: "s-bottom", targetHandle: "t-top" });
  });

  it("preserves the selected card's screen coordinates and scale when expanding the graph", () => {
    const before = projectLayout({ ...graph, nodes: graph.nodes.slice(0, 2) });
    const after = projectLayout(graph);
    const viewport = { x: -10, y: 18, zoom: 1.25 };
    const next = anchorProject(before, after, viewport, "root");
    const point = (layout: typeof after, view: typeof viewport) => {
      const root = layout.byId.get("root");
      if (!root) throw new Error("missing anchor");
      return [view.x + root.x * view.zoom, view.y + root.y * view.zoom, view.zoom];
    };
    expect(point(before, viewport)).toEqual(point(after, next));
    expect(anchorProject(before, after, viewport, "missing")).toBe(viewport);
  });

  it("offers explicit actions, renders text-only candidates and keeps duplicate names separate", () => {
    const item = graph.nodes[0];
    if (!item) throw new Error("missing project node");
    const Card = projectNodes.project;
    const html = renderToStaticMarkup(
      <ProjectActions.Provider value={{ view: "calls", command: vi.fn(), selected: "node/root", select: vi.fn(), locate: vi.fn() }}>
        <Card id={item.id} type="project" data={{ item, current: true }} dragging={false} draggable={false}
          selectable={false} selected={false} deletable={false} isConnectable={false} zIndex={0}
          positionAbsoluteX={0} positionAbsoluteY={0} />
        <ProjectDetails node={item} graph={graph} />
        <ProjectDetails edge={graph.edges[1]} graph={graph} />
      </ProjectActions.Provider>,
    );
    expect(html).toContain('data-selected="true"');
    for (const action of ["open", "definition", "expand"]) expect(html).toContain('data-action="' + action + '"');
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html.match(/parse\(\)/g)).toHaveLength(3);
  });

  it("lets the user explicitly choose nested and repeated calls without reusing statement summaries", () => {
    const source: NodeSourceSpan = {
      nodeId: "n", summary: "do not show",
      spans: [{ spanIndex: 0, line: 9, text: "f(g(),g());", start: 11, end: 22 }],
      calls: [[11, 21], [13, 16], [17, 20], [10, 13]].map(([start = 0, end = 0], i) =>
        ({ callId: String(i), spanIndex: 0, start, end })),
    };
    expect(callChoices(source).map(c => [c.id, c.text])).toEqual([["0", "f(g(),g())"], ["1", "g()"], ["2", "g()"]]);
    const html = renderToStaticMarkup(<ProjectDefinitions.Provider value={{ go: vi.fn(), hints: new Map(), disabled: false }}>
      <DefinitionButton source={source} />
    </ProjectDefinitions.Provider>);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toMatch(/data-summary|do not show/);
  });
});
