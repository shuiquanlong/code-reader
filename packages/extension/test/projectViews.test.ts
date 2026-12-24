import { beforeAll, describe, expect, it } from "vitest";
import { parseToHost, parseToWebview, type ProjectGraph, type ReadingSnapshot } from "@tracer/core";
import { buildProjectIndex, buildProjectIndexAsync, Engine, parseProjectFile, type ProjectFile } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { ProjectViews, type Evidence } from "../src/reading/projectViews";

const stamp = { sessionId: "session", revision: 3, documentVersion: 5, viewKey: "view" };
const snapshots = { kind: "event", type: "readingProject", ...stamp } as const;
const state = { phase: "ready", generation: 2, done: 1, total: 1, skipped: 0, back: false };
let engine: Engine;
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
});

function parse(path: string, text: string) {
  return parseProjectFile(engine, path, text, "cpp");
}

function fixture(file: ProjectFile, others: ProjectFile[] = [], skipped = 0) {
  const index = buildProjectIndex([...others, file]);
  const views = new ProjectViews(index, skipped);
  const snapshot: ReadingSnapshot = {
    kind: "event", type: "readingSnapshot", ...stamp, fileName: file.path, title: "Fixture", line: 1,
    diagram: null, focus: null, pinned: false, symbols: [], measure: false, language: "zh-CN",
    sources: [{
      nodeId: "n1", spans: [],
      calls: file.calls.map(({ start, end }) => ({ start, end, spanIndex: 0, callId: "c" + start + "-" + end })),
    }],
  };
  function draw(name: string, evidence?: Evidence) {
    const current = file.symbols.find(s => s.name === name)!;
    const data = views.project(snapshot, file.path, current.identifierStart, "demo", evidence);
    expect(parseToWebview({ ...snapshots, project: { ...state, ...data } }).ok).toBe(true);
    return data;
  }
  return { views, index, snapshot, draw };
}

function checkGraph(graph: ProjectGraph) {
  const ids = new Set(graph.nodes.map(node => node.id));
  expect(ids.size).toBe(graph.nodes.length);
  if (graph.current) expect(ids.has(graph.current)).toBe(true);
  for (const edge of graph.edges) {
    expect(ids.has(edge.from)).toBe(true);
    expect(ids.has(edge.to)).toBe(true);
  }
}

describe("CALL01 · call graph projection", () => {
  it("shows callback arguments and candidate invocations separately, including the reverse direction", async () => {
    const file = await parse("jobs.cpp", "void work() {} void run(void (*cb)()) { cb(); } void start(){ run(work); }");
    const { draw } = fixture(file);
    const from = draw("run");
    expect(from.hints[1]?.text).toContain("仅传入回调，未计作调用 · work");
    expect(from.hints[0]?.text).toContain("回调候选");
    const callback = from.calls.edges.find(e => e.kind === "candidate");
    expect(callback?.label).toContain("回调候选");
    const to = draw("work");
    expect(to.calls.edges.find(e => e.kind === "candidate")?.to).toBe(to.calls.current);
    expect(to.calls.caption).toContain("已解析上游 0 个调用者");
    const service: Evidence = new Map([[file.calls[0]!.id, new Set([file.symbols[0]!.id])]]);
    const confirmed = draw("work", service);
    expect(confirmed.calls.edges.map(e => e.kind)).toEqual(["service"]);
    expect(confirmed.calls.caption).toContain("已解析上游 1 个调用者");
  });

  it("marks virtual candidates without adding a false incoming count or unrelated classes", async () => {
    const file = await parse("draw.cpp", "struct A {virtual void run(){} }; struct B:A {void run() override {} };" +
      "struct C {void run(){} }; void doIt(A &a){a.run();}");
    const graph = fixture(file).draw("doIt").calls;
    expect(graph.edges.map(e => e.label)).toEqual(["语法推断 · 虚调用候选", "语法推断 · 虚调用候选"]);
    expect(graph.nodes.some(n => n.label === "C::run")).toBe(false);
  });

  it("keeps virtual implementations selectable when the provider only identifies the base slot", async () => {
    const file = await parse("device.cpp", "struct Base {virtual void close(){} }; struct Impl:Base {void close() override {} }; " +
      "void stop(Base &b){b.close();}");
    const { views, draw, index, snapshot } = fixture(file);
    const site = file.calls[0]!;
    const base = index.matches("close").find(s => s.qualified === "Base::close")!;
    const impl = index.matches("close").find(s => s.qualified === "Impl::close")!;
    const evidence: Evidence = new Map([[site.id, new Set([base.id])]]);
    const from = draw("stop", evidence);
    expect(views.hasVirtualChoices(site)).toBe(true);
    expect(views.targets(site).target).toBeUndefined();
    expect(from.hints[0]?.text).toContain("虚调用候选 × 2");
    expect(from.calls.edges.map(e => e.kind)).toEqual(["candidate", "candidate"]);
    for (const member of [base, impl]) {
      const { calls } = views.project(snapshot, file.path, member.identifierStart, "demo", evidence);
      expect(calls.edges.some(e => e.to === calls.current && e.kind === "candidate")).toBe(true);
      expect(calls.caption).toContain("0 个调用者");
    }
    expect(draw("stop", new Map([[site.id, new Set([""])]])).calls.edges).toHaveLength(0);
    expect(views.hasVirtualChoices(site)).toBe(false);
  });

  it("distinguishes a smart pointer's virtual declaration from its possible implementations", async () => {
    const file = await parse("socket.cpp", "struct Socket {virtual void close() = 0;}; " +
      "struct Tcp:Socket {void close() override {}}; struct Udp:Socket {void close() override {}}; " +
      "void finish(std::unique_ptr<Socket>& p){p->close();}");
    const { draw, index, views } = fixture(file);
    const decl = index.matches("close").find(s => s.qualified === "Socket::close")!;
    const site = file.calls[0]!;
    const { calls, hints } = draw("finish", new Map([[site.id, new Set([decl.id])]]));
    expect(views.hasVirtualChoices(site)).toBe(true);
    expect(hints[0]?.text).toContain("虚函数声明");
    expect(hints[0]?.text.match(/候选实现/g)).toHaveLength(2);
    expect(calls.edges.map(e => e.kind)).toEqual(["candidate", "candidate", "candidate"]);
    expect(calls.nodes.filter(n => n.badge === "声明").map(n => n.label)).toEqual(["Socket::close"]);
  });

  it("exposes a direct initializer only on its visible statement and expires old ids", async () => {
    const code = "struct Box { Box(int v){} }; void f(){ Box b(1); Box c(2); }";
    const file = await parse("box.cpp", code);
    const { views, snapshot, draw } = fixture(file);
    const start = code.indexOf("Box b");
    const text = "Box b(1);";
    snapshot.sources[0]!.spans.push({ spanIndex: 0, start, end: start + text.length, text, line: 1 });
    const choices = draw("f").hints.filter(h => h.initializer);
    expect(choices).toHaveLength(1);
    expect(choices[0]!.initializer).toMatchObject({ nodeId: "n1", line: 1 });
    expect(views.calls.get(choices[0]!.callId)).toMatchObject({ construction: true, name: "Box" });
    expect(snapshot.sources[0]!.calls).toHaveLength(0);
    snapshot.sources.length = 0;
    expect(draw("f").hints).toHaveLength(0);
    expect(views.calls.has(choices[0]!.callId)).toBe(false);
  });

  it("yields during large merges, preserves the synchronous index and discards cancelled results", async () => {
    const file = await parse("x.cpp", "void target(){} void f(){target();}");
    const empty = await parse("empty.cpp", "");
    const input = [file, ...Array.from({ length: 600 }, (_, i) => ({ ...empty, path: i + ".cpp" }))];
    let turns = 0;
    const built = await buildProjectIndexAsync(input, () => true, async () => { turns++; }, 0);
    expect(turns).toBeGreaterThan(0);
    expect(built?.matches("target")).toEqual(buildProjectIndex(input).matches("target"));
    expect(built?.calls.size).toBe(1);
    let active = true;
    expect(await buildProjectIndexAsync(input, () => active, async () => { active = false; }, 0)).toBeUndefined();
  });

  it("keeps a header declaration in the structure map while unifying service and static references on its definition", async () => {
    const header = await parse("store.h", "// 原型说明\nvoid save(int n);");
    const source = await parse("store.cpp", '#include "store.h"\nvoid save(int value) {} void f(){save(1); save(2);}');
    const { views, draw } = fixture(header, [source]);
    const prototype = header.symbols[0]!;
    const definition = source.symbols[0]!;
    const evidence: Evidence = new Map([[source.calls[0]!.id, new Set([prototype.id, definition.id])]]);
    const { calls, map } = draw("save", evidence);
    expect(calls.nodes.filter(n => n.label === "save")).toHaveLength(1);
    expect(calls.edges.map(e => e.kind).sort()).toEqual(["call", "service"]);
    expect(calls.edges.every(edge => edge.to === calls.current)).toBe(true);
    expect(calls.caption).toContain("1 个调用者 · 2 个调用点 · 1 个文件");
    expect(views.destinations.get(calls.current!)?.path).toBe(source.path);
    const hint = views.callHint(source.calls[0]!);
    expect(hint).toContain("声明 · store.h:2");
    expect(hint).toContain("void save(int n);");
    expect(hint).toContain("原型说明");
    const node = map.nodes.find(n => n.label === "save")!;
    expect(node.badge).toBe("声明");
    expect(node.hint).toContain("原型说明");
    expect(node.hint).toContain("2 个调用点");
    expect(views.destinations.get(node.id)?.path).toBe(header.path);
  });

  it("aggregates caller statistics and links each same-line site once, even when service evidence overlaps", async () => {
    const file = await parse("src/save.cpp", "void save() {} void f() { save(); save(); save(); }");
    const other = await parse("src/g.cpp", "void g() { save(); }");
    const { views, index, draw } = fixture(file, [other]);
    const save = index.matches("save")[0]!;
    const call = file.calls[0]!;
    const evidence: Evidence = new Map([[call.id, new Set([save.id, save.id])]]);
    const { calls, hints } = draw("save", evidence);
    expect(calls.caption).toContain("2 个调用者 · 4 个调用点 · 2 个文件");
    expect(calls.edges.filter(e => e.kind === "service")).toHaveLength(1);
    expect(calls.edges.filter(e => e.kind === "call")).toHaveLength(2);
    expect(hints[0]?.text).toContain("语言服务");
    expect(hints[1]?.text).toContain("语法推断");
    const links = calls.edges.flatMap(edge => edge.links ?? []);
    expect(links).toHaveLength(4);
    expect(new Set(links.map(link => link.id)).size).toBe(4);
    for (const link of links) {
      const destination = views.destinations.get(link.id)!;
      expect(destination.start).toBe(destination.call?.start);
      expect(destination.end).toBe(destination.call?.end);
    }
    expect(draw("save").calls.edges.some(e => e.kind === "service")).toBe(false);
  });

  it("shows overload alternatives without counting them, resolves a selected service target and keeps external sites textual", async () => {
    const file = await parse("overloads.cpp", "void put(int x) {} void put(double x) {} void f(){ put(1); sdk::send(); }");
    const { views, index, draw } = fixture(file);
    const choices = index.matches("put");
    const caller = index.matches("f")[0]!;
    const first = draw("f");
    expect(first.calls.caption).toContain("出向未解析 2");
    expect(first.calls.edges.map(e => e.kind)).toEqual(["candidate", "candidate"]);
    expect(first.calls.edges.some(e => e.recursive)).toBe(false);
    expect(first.calls.nodes.filter(n => n.label === "put").every(n => n.hint?.includes("0 个调用点"))).toBe(true);
    const unknown = first.calls.nodes.find(n => n.id === first.calls.current)!.links!;
    expect(unknown).toHaveLength(1);
    expect(unknown[0]?.label).toContain("sdk::send");
    expect(views.hover(file.path, caller.identifierStart)).toContain("出向未解析 2");
    const call = file.calls[0]!;
    const selected = draw("f", new Map([[call.id, new Set([choices[0]!.id])]]));
    expect(selected.calls.edges.map(e => e.kind)).toEqual(["service"]);
    expect(selected.calls.caption).toContain("出向未解析 1");
    expect(views.hover(file.path, call.calleeStart)).toContain("语言服务");
    const ambiguous = draw("f", new Map([[call.id, new Set(choices.map(s => s.id))]]));
    expect(ambiguous.calls.edges.map(e => e.kind)).toEqual(["candidate", "candidate"]);
  });

  it("marks recursive back edges and expands and collapses only the chosen frontier", async () => {
    const file = await parse("cycle.cpp", "void f(){f();g();} void g(){f();tail();} void tail(){}");
    const { views, draw } = fixture(file);
    const initial = draw("f").calls;
    expect(initial.nodes.map(n => n.label)).toEqual(["f", "g"]);
    expect(initial.edges.filter(e => e.recursive)).toHaveLength(2);
    expect(initial.edges.filter(e => e.from === e.to && e.recursive)).toHaveLength(1);
    const g = initial.nodes.find(n => n.label === "g")!;
    views.toggle("calls", g.id, true);
    const expanded = draw("f").calls;
    checkGraph(expanded);
    expect(expanded.nodes.map(n => n.label)).toContain("tail");
    expect(expanded.edges).toHaveLength(4);
    views.toggle("calls", g.id, false);
    expect(draw("f").calls.nodes.map(n => n.label)).not.toContain("tail");
    views.toggle("calls", initial.current, false);
    expect(draw("f").calls.nodes).toHaveLength(1);
    views.toggle("calls");
    expect(draw("f").calls.nodes).toHaveLength(2);
  });

  it("preserves every call hint in nested member chains with the same start offset", async () => {
    const file = await parse("chain.cpp", "void f(){factory().read();}");
    const { draw, views, index } = fixture(file);
    expect(file.calls).toHaveLength(2);
    for (const site of file.calls) expect(index.siteAt(file.path, site.start, site.end)).toBe(site);
    expect(draw("f").hints).toHaveLength(2);
    expect(new Set([...views.calls.values()].map(c => c.id)).size).toBe(2);
  });

  it("marks partial results and caps site links without losing the full count", async () => {
    const file = await parse("large.cpp", "void save(){} void f(){" + "save();".repeat(103) + "}");
    const { draw, snapshot } = fixture(file);
    snapshot.language = "en";
    const graph = draw("save").calls;
    expect(graph.partial).toBe(true);
    expect(graph.caption).toContain("103 sites");
    expect(graph.edges[0]?.links).toHaveLength(100);
    expect(graph.edges[0]?.label).toContain("103");
    const partial = fixture(file, [], 1).draw("f");
    expect(partial.calls.partial).toBe(true);
    expect(partial.map.partial).toBe(true);
    expect(partial.hints[0]?.text).toContain("部分结果");
  });
});

describe("MAP01 · structure projection", () => {
  it("distinguishes relative and inferred includes, does not guess duplicates and marks visible cycles", async () => {
    const file = await parse("src/main.cpp", '#include "a.h"\n#include "shared.h"\n#include "duplicate.h"\nvoid f(){}');
    const headers = await Promise.all([
      parse("src/a.h", '#include "main.cpp"\nclass Value { int counter; };'),
      parse("include/shared.h", ""), parse("one/duplicate.h", ""), parse("two/duplicate.h", ""),
    ]);
    const { views, draw } = fixture(file, headers);
    const map = draw("f").map;
    checkGraph(map);
    expect(map.edges.filter(e => e.kind === "include").map(e => e.label).sort()).toEqual(["相对路径", "路径推断"].sort());
    expect(map.nodes.find(n => n.id === map.current)?.hint).toContain("duplicate.h");
    const header = map.nodes.find(n => n.label === "a.h")!;
    views.toggle("map", header.id, true);
    const expanded = draw("f").map;
    expect(expanded.edges.filter(e => e.kind === "include" && e.recursive)).toHaveLength(1);
    const type = expanded.nodes.find(n => n.label === "Value")!;
    expect(type.hint).toContain("counter");
    expect(views.hover(file.path, 0, "Value")).toContain("counter");
    expect(views.destinations.get(type.id)?.path).toBe("src/a.h");
    views.toggle("map", header.id, false);
    expect(draw("f").map.nodes.map(n => n.id)).not.toContain(type.id);
    expect(views.destinations.has(type.id)).toBe(false);
  });

  it("preserves the active file below nested directories even if root siblings exceed the node cap", async () => {
    const file = await parse("z/subdir/current.cpp", "void here(){}");
    const siblings = Array.from({ length: 110 }, (_, i): ProjectFile => ({
      path: "other" + i + ".cpp", symbols: [], calls: [], includes: [], language: "cpp", partial: false,
    }));
    const { views, draw } = fixture(file, siblings);
    const map = draw("here").map;
    expect(map.partial).toBe(true);
    expect(map.nodes.length).toBeLessThanOrEqual(100);
    checkGraph(map);
    expect(views.destinations.get(map.current!)?.path).toBe(file.path);
  });

  it("only sends opaque ids and maps live ids back to the exact identifier and site on the host", async () => {
    const file = await parse("hidden/source.cpp", "void work(){} void f(){work();}");
    const { views, draw } = fixture(file);
    const { map, calls } = draw("f");
    for (const graph of [map, calls]) {
      checkGraph(graph);
      for (const item of [...graph.nodes, ...graph.edges]) {
        expect(item.id).not.toContain(file.path);
        expect(item.id).not.toContain("work");
        expect(item.id).not.toContain("#");
        for (const link of item.links ?? []) expect(link.id).not.toContain(file.path);
      }
    }
    const target = calls.nodes.find(n => n.label === "work")!;
    expect(views.destinations.get(target.id)).toMatchObject({
      path: file.path, start: file.symbols[0]?.identifierStart, end: file.symbols[0]?.identifierEnd,
    });
    expect(views.destinations.has(file.path)).toBe(false);
    expect(views.destinations.has(file.symbols[0]!.id)).toBe(false);
  });
});

describe("Class relationships", () => {
  it("focuses an out-of-line method's class, with grouped evidence and exact source links", async () => {
    const decl = `namespace io {
      struct Input {}; struct Config {}; struct Bus {}; struct Log {}; struct Status {};
      class Reader : public Input {
        Config config;
        std::shared_ptr<Bus> bus;
        Log &log;
        Status read(const Config &options);
      };
    }`;
    const header = await parse("io.hpp", decl);
    const impl = await parse("io.cpp", "namespace io { Status Reader::read(const Config &options) { return {}; } }");
    const { views, draw } = fixture(impl, [header]);
    const graph = draw("read").classes;
    checkGraph(graph);
    expect(graph.nodes.find(n => n.id === graph.current)?.label).toBe("Reader");
    expect(graph.edges.every(e => e.from === graph.current)).toBe(true);
    const links = Object.fromEntries(graph.edges.map(e => [graph.nodes.find(n => n.id === e.to)!.label, e] as const));
    expect(links.Input?.kind).toBe("inherits");
    expect(links.Bus?.kind).toBe("associates");
    expect(links.Log?.kind).toBe("associates");
    expect(links.Status?.kind).toBe("depends");
    expect(links.Config?.kind).toBe("composes");
    expect(links.Config?.links?.map(l => l.label)).toEqual(["组合 · config · Config", "依赖 · read() · Config"]);
    for (const [type, edge] of Object.entries(links)) for (const link of edge.links ?? []) {
      const location = views.destinations.get(link.id)!;
      expect(location.path).toBe("io.hpp");
      expect(decl.slice(location.start, location.end)).toBe(type);
    }
    expect(views.destinations.get(graph.current!)?.start).toBe(decl.indexOf("Reader"));
    views.toggle("classes", graph.current, false);
    expect(draw("read").classes.nodes).toHaveLength(1);
    expect(views.destinations.has(links.Config!.links![0]!.id)).toBe(false);
  });

  it("keeps namespaces, nested classes and template parameters separate, ignoring local variables", async () => {
    const f = await parse("types.hpp", `struct X {}; struct T {}; namespace mine {
      struct X {}; struct Base {}; struct Other {};
      template<class T> class Box : public Base {
        X first; ::X *second; T data; struct Inner { Other nested; }; void go(){ Other local; }
      };
    }`);
    const { draw } = fixture(f);
    const graph = draw("Box").classes;
    expect(graph.nodes.map(n => n.label).sort()).toEqual(["Base", "Box", "X", "mine::X"]);
    expect(graph.edges.map(e => e.kind)).toEqual(["inherits", "composes", "associates"]);
    expect(draw("Inner").classes.nodes.map(n => n.label)).toEqual(["Inner", "Other"]);
  });

  it("never chooses an arbitrary duplicate definition or unrelated namespace", async () => {
    const f = await parse("use.hpp", "struct Holder { Other hidden; Common ambiguous; };");
    const { draw } = fixture(f, [await parse("a.hpp", "namespace wrong { struct Other {}; } struct Common {};"),
      await parse("b.hpp", "struct Common {};")]);
    expect(draw("Holder").classes.edges).toEqual([]);
  });

  it("expands one hop, preserves cycles as associations and keeps graph ids independent", async () => {
    const f = await parse("a.hpp", "class A {}; class B: public A { C *c; }; class C { B *b; };");
    const { views, draw } = fixture(f);
    const { classes, map } = draw("A");
    expect(classes.nodes.map(n => n.label)).toEqual(["A", "B"]);
    expect(map.nodes.some(n => n.id === classes.current)).toBe(false);
    views.toggle("classes", classes.nodes[1]!.id, true);
    const expanded = draw("A").classes;
    expect(expanded.edges).toHaveLength(3);
    expect(expanded.edges.some(e => e.recursive)).toBe(false);
    views.toggle("classes");
    expect(draw("A").classes.nodes).toHaveLength(2);
  });

  it("identifies C typedef structs, arrays, nested smart pointers and conditional fields", async () => {
    const c = await parseProjectFile(engine, "test.c", "typedef struct { int n; } Point; struct Line { Point p[2]; };", "c");
    expect(fixture(c).draw("Line").classes.edges[0]?.kind).toBe("composes");
    const f = await parse("demo.hpp", `struct X {}; struct Y {}; struct Z {};
      class A {
      #ifdef X_ENABLED
        std::vector<std::unique_ptr<X>> list;
      #else
        std::array<Y, 2> values;
      #endif
        Z *a, &b;
      };`);
    const graph = fixture(f).draw("A").classes;
    expect(graph.edges.map(e => e.kind).sort()).toEqual(["associates", "associates", "composes"]);
    expect(graph.edges.flatMap(e => e.links ?? [])).toHaveLength(4);
  });

  it.each([
    ["python", "class A:\n    pass\nclass B(A):\n    pass", ["inherits"]],
    ["javascript", "class A {} class B extends A {}", ["inherits"]],
    ["typescript", "class A {} interface I {} class B extends A implements I {}", ["inherits", "implements"]],
    ["java", "class A {} interface I {} class B extends A implements I {}", ["inherits", "implements"]],
  ] as const)("reads simple %s class heritage", async (language, source, expected) => {
    const file = await parseProjectFile(engine, "sample", source, language);
    const graph = fixture(file).draw("B").classes;
    expect(graph.edges.map(e => e.kind)).toEqual(expected);
  });

  it("exposes partial results at the visible-node cap without losing the focused class", async () => {
    const f = await parse("large.hpp", "struct Base {};" + Array.from({ length: 56 }, (_, i) =>
      "struct Child" + i + " : Base {};").join("\n"));
    const { draw, views } = fixture(f);
    const graph = draw("Base").classes;
    expect(graph.partial).toBe(true);
    expect(graph.nodes).toHaveLength(32);
    expect(views.classIndex.types).toHaveLength(57);
    expect(graph.nodes[0]?.id).toBe(graph.current);
    checkGraph(graph);
  });
});

describe("project protocol boundary", () => {
  it("rejects fabricated locations, unrecognized actions and malformed versions in webview requests", () => {
    const valid = { ...stamp, action: "open", generation: 2, view: "calls", id: "opaque" };
    const accepts = (extra: object) => parseToHost({
      kind: "request", id: 7, method: "readingProject", params: { ...valid, ...extra },
    }).ok;
    expect(accepts({})).toBe(true);
    for (const extra of [
      { uri: "file:///outside" }, { path: "other.cpp" }, { offset: 0 }, { start: 1, end: 3 },
      { command: "run" }, { action: "delete" }, { id: "x".repeat(129) }, { view: "other" },
      { generation: -1 }, { generation: 0.5 }, { revision: -1 },
    ]) expect(accepts(extra)).toBe(false);
  });

  it("rejects oversized or malformed graphs on the way to the webview", () => {
    const accepts = (calls: object) => parseToWebview({ ...snapshots, project: { ...state, calls } }).ok;
    const node = { id: "id", kind: "function", label: "f" };
    const graph = { nodes: [node], edges: [], partial: false };
    expect(accepts(graph)).toBe(true);
    expect(accepts({ ...graph, nodes: Array(101).fill(node) })).toBe(false);
    expect(accepts({ ...graph, nodes: [{ ...node, hint: "x".repeat(2049) }] })).toBe(false);
    expect(accepts({ ...graph, edges: [{ id: "link", kind: "run", from: "id", to: "id" }] })).toBe(false);
  });
});
