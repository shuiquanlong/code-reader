import { beforeAll, describe, expect, it } from "vitest";
import { Engine, focusAt, languageById } from "../src/engine";
import { buildCFlow } from "../src/engine/cFlow";
import type { SemanticFlow } from "../src/engine/control";
import { parseDiagram } from "../src/schema/diagram";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
});

async function build(text: string, lang = "c", selection?: string, english = false) {
  const spec = languageById(lang)!;
  const tree = (await engine.parse(spec, text))!;
  try {
    const fn = tree.rootNode.descendantsOfType("function_definition")[0]!;
    const start = selection ? text.indexOf(selection) : -1;
    const flow = buildCFlow(spec, fn, "sample." + lang, text, "f", selection ? { start, end: start + selection.length } : undefined, english);
    expect(parseDiagram(flow.diagram).ok).toBe(true);
    for (const source of flow.sources) {
      for (const span of source.spans) expect(text.slice(span.start, span.end)).toBe(span.text);
    }
    return flow;
  } finally {
    tree.delete();
  }
}

function at(flow: SemanticFlow, title: string) {
  const node = flow.diagram.nodes.find(n => n.title === title);
  if (!node) throw new Error(`Missing ${title}: ${flow.diagram.nodes.map(n => n.title)}`);
  return node.id;
}
const destinations = (flow: SemanticFlow, title: string) =>
  flow.control.filter(e => e.from === at(flow, title)).map(e => [e.kind, flow.diagram.nodes.find(n => n.id === e.to)?.title]);
const kinds = (flow: SemanticFlow) => flow.diagram.nodes.map(n => flow.steps[n.id]?.kind);

describe("M2 C/C++ · real grammar and control transfers", () => {
  it("localizes generated labels without translating Chinese identifiers or string literals", async () => {
    const flow = await build('void f(){ a++; b++; if (函数结束) print("是"); for(auto x:items) work(); }', "cpp", undefined, true);
    expect(flow.diagram.nodes.map(n => n.title)).toEqual([
      "f", "2 statements", "函数结束", 'print("是")', "items", "x ∈ items", "work()", "Advance iterator", "End of function",
    ]);
    expect(flow.control.filter(e => e.kind === "true").map(e => e.guardText)).toEqual(["Yes", "Next item"]);
    const selected = await build("void f(){ a(); b(); }", "c", "a();", true);
    expect(selected.diagram.nodes.map(n => n.title)).toEqual(["Selection entry", "a()", "Outside selection"]);
  });
  it("C01 stops on the null guard, retains M1 IDs and excludes unreachable statements", async () => {
    const flow = await build("int f(int *p) { if (!p) return 0; int x = *p; save(x); return x; unreachable(); }");
    expect(flow.diagram.nodes.map(n => n.id)).toEqual(["n1", "n2", "n3", "n4", "n5", "n6"]);
    expect(destinations(flow, "!p")).toEqual([["true", "return 0"], ["false", "int x = *p"]]);
    expect(destinations(flow, "return 0")).toEqual([]);
    expect(flow.steps.n3?.stopReason).toBe("return");
  });

  it("C02 consumes switch break and forwards continue to for update exactly once", async () => {
    const flow = await build("void f(){ for(int i=0;i<n;++i){ switch(v){ case 0:continue; case 1:break; default:return; } log(); } done(); }");
    expect(destinations(flow, "int i=0")).toEqual([["seq", "i<n"]]);
    expect(destinations(flow, "continue")).toEqual([["continue", "++i"]]);
    expect(destinations(flow, "break")).toEqual([["break", "log()"]]);
    expect(destinations(flow, "++i")).toEqual([["loop-back", "i<n"]]);
    const test = at(flow, "i<n");
    expect(flow.control.filter(e => e.loopId === test)).toMatchObject([{ from: at(flow, "++i"), to: test }]);
    expect(flow.steps[at(flow, "break")]?.loopId).toBeUndefined();
  });

  it("C02 nests loops and handles omitted update, braces and early loop exits", async () => {
    const flow = await build("void f(){ while(outer){ for(;inner;){ if(s) continue; break; } next(); } }");
    expect(destinations(flow, "continue")).toEqual([["continue", "inner"]]);
    expect(destinations(flow, "break")).toEqual([["break", "next()"]]);
    expect(destinations(flow, "next()")).toEqual([["loop-back", "outer"]]);
    expect(flow.steps[at(flow, "break")]?.loopId).toBe(at(flow, "inner"));
  });

  it("C02 retains reasons at the selection boundary and splits a merged row group", async () => {
    const selection = "v++; if (x) break; continue;";
    const flow = await build(`void f(){ while(ok){ a++; ${selection} } done(); }`, "c", selection);
    expect(flow.sources.flatMap(s => s.spans.map(span => span.text))).toEqual(["v++;", "if (x)", "break;", "continue;"]);
    for (const jump of ["break", "continue"]) {
      expect(destinations(flow, jump)).toEqual([["leave-selection", "离开选区"]]);
      expect(flow.control.find(e => e.from === at(flow, jump))?.guardText).toBe(jump);
    }
  });

  it("C02 maps the for header without duplicating initializer or update calls", async () => {
    const header = "for(int i=begin(); check(i); step(i))";
    const text = `void f(){ ${header} { work(i); } }`;
    const flow = await build(text);
    expect(flow.sources.flatMap(s => s.calls.map(c => text.slice(c.start, c.end)))).toEqual([
      "begin()", "check(i)", "work(i)", "step(i)",
    ]);
    for (const [token, wanted] of [["for(", "for"], ["begin", "for-init"], ["check", "for"], ["step", "for-update"]] as const) {
      const key = focusAt(flow.sources, text.indexOf(token))!.nodeId;
      expect(flow.steps[key]?.kind).toBe(wanted);
    }
    expect(flow.sources.find(s => s.nodeId === at(flow, "check(i)"))?.spans[0]?.text).toBe(header);
  });

  it("C03 shares the first real case node, preserves explicit fallthrough and adds no-match", async () => {
    const flow = await build("void f(){ switch(x) { case 1: case 2: one(); [[fallthrough]]; case 3: two(); break; } done(); }", "cpp");
    const choices = flow.control.filter(e => e.from === at(flow, "x"));
    expect(choices.map(e => [e.guardText, e.kind, e.to])).toEqual([
      ["case 1", "case", at(flow, "one()")], ["case 2", "case", at(flow, "one()")],
      ["case 3", "case", at(flow, "two()")], [undefined, "no-match", at(flow, "done()")],
    ]);
    expect(destinations(flow, "one()")).toEqual([["fallthrough", "two()"]]);
    expect(destinations(flow, "break")).toEqual([["break", "done()"]]);
    const fallback = await build("void f(){ switch(x){case 1: return; default: fallback();} }");
    expect(fallback.control.some(e => e.kind === "no-match")).toBe(false);
    expect(destinations(fallback, "return")).toEqual([]);
  });

  it("C03 stops at a switch with cross-block labels", async () => {
    const flow = await build("void f(){ switch(n){ case 0: do { a(); case 1: b(); } while(--n); } done(); }");
    expect(flow.steps[at(flow, "n")]?.stopReason).toBe("unknown");
    expect(flow.warning).toContain("跨块");
    expect(destinations(flow, "n")).toEqual([]);
  });

  it("maps discontinuous control keywords without adding spurious executable rows", async () => {
    const text = "void f(){ do { switch(x){ case 1: case 2: if(a) b(); else c(); default: break; } } while(ok); }";
    const flow = await build(text);
    for (const [token, kind] of [["do", "do"], ["while", "do"], ["else", "if"], ["case 1", "switch"],
      ["case 2", "switch"], ["default", "switch"]] as const) {
      const id = focusAt(flow.sources, text.indexOf(token))!.nodeId;
      expect(flow.steps[id]?.kind).toBe(kind);
      expect(flow.sources.find(s => s.nodeId === id)?.spans).toHaveLength(1);
    }
  });

  it("C04 enters the body first and counts a round only on reaching the tail test", async () => {
    const loop = "do { work(); if (abort) continue; } while(ok());";
    const flow = await build(`void f(){ ${loop} done(); }`);
    expect(destinations(flow, "f")).toEqual([["seq", "work()"]]);
    expect(destinations(flow, "continue")).toEqual([["continue", "ok()"]]);
    expect(destinations(flow, "ok()")).toEqual([["true", "work()"], ["false", "done()"]]);
    expect(flow.control.filter(e => e.loopId)).toHaveLength(2);
    const selected = await build(`void f(){ setup(); ${loop} done(); }`, "c", loop);
    expect(destinations(selected, "选区入口")).toEqual([["seq", "work()"]]);
  });

  it("C04 advances a range iterator, evaluates range once, and offers genuine exits only", async () => {
    const flow = await build("void f(){ for(auto& x : items()) { if(skip) continue; work(); } done(); }", "cpp");
    expect(destinations(flow, "continue")).toEqual([["continue", "推进迭代器"]]);
    expect(destinations(flow, "推进迭代器")).toEqual([["loop-back", "& x ∈ items()"]]);
    expect(flow.sources.flatMap(s => s.calls)).toHaveLength(3);
    const loop = "for(auto x:items) { continue; }";
    const selected = await build(`void f(){ a(); ${loop} done(); }`, "cpp", loop);
    expect(destinations(selected, "continue")).toEqual([["continue", "推进迭代器"]]);
    for (const loop of ["for(;;)", "while(1)", "while(true)", "while((1U))", "for(;0x10;)"]) {
      const infinite = await build(`void f(){ ${loop} { ping(); } done(); }`, "cpp");
      expect(infinite.control.some(e => e.kind === "false")).toBe(false);
      expect(infinite.diagram.nodes.map(n => n.title)).not.toContain("done()");
      expect(infinite.control.filter(e => e.loopId)).toHaveLength(1);
    }
  });

  it("C05 patches forward and backward gotos after scanning labels past terminators", async () => {
    const flow = await build("void f(){ goto done; dead(); again: retry(); return; done: goto again; }");
    expect(destinations(flow, "goto done")).toEqual([["goto", "done:"]]);
    expect(destinations(flow, "goto again")).toEqual([["goto", "again:"]]);
    expect(destinations(flow, "again:")).toEqual([["seq", "retry()"]]);
    expect(flow.diagram.nodes.map(n => n.title)).not.toContain("dead()");
    for (const source of ["goto *ptr;", "goto x; auto l=[](){ x: return; };", "goto x; x: f(); x: g();",
      "\n#ifdef X\ngoto x;\n#else\nx: done();\n#endif\n"]) {
      const unknown = await build(`void f(){ ${source} }`, "cpp");
      expect(Object.values(unknown.steps).find(s => s.kind === "goto")?.stopReason).toBe("unknown");
      expect(unknown.control.some(e => e.kind === "goto")).toBe(false);
    }
  });

  it("C05 records first-match preprocessor alternatives, skip, inversions and mutations", async () => {
    const flow = await build([
      "void f(){", "#ifdef X", "a();", "#elif defined(Y)", "b();", "#else", "c();", "#endif",
      "#ifndef X", "d();", "#endif", "#define X 1", "#undef X", "#if X", "e();", "#endif", "}",
    ].join("\n"));
    const branches = flow.control.filter(e => e.kind.startsWith("preproc"));
    expect(branches.map(e => e.assumptions)).toEqual([
      { X: true }, { X: false }, { Y: true }, { Y: false }, { X: false }, { X: true }, undefined, undefined,
    ]);
    expect(destinations(flow, "#ifdef X")).toContainEqual(["preproc-skip", "#elif defined(Y)"]);
    expect(destinations(flow, "#ifndef X")).toContainEqual(["preproc-skip", "#define X 1"]);
    expect(flow.steps[at(flow, "#define X 1")]?.macro).toEqual({ name: "X", defined: true });
    expect(flow.steps[at(flow, "#undef X")]?.macro).toEqual({ name: "X", defined: false });
    const comment = await build("void f(){\n#undef X // changed\n}");
    expect(comment.steps.n2?.macro).toEqual({ name: "X", defined: false });
  });

  it("CPP03 follows declaration order with distinct field and nested call ranges", async () => {
    const text = "struct C{ int a,b; C(); }; C::C(): b(makeB()), a{makeA()} { run(); }";
    const flow = await build(text, "cpp");
    expect(flow.diagram.nodes.map(n => n.title)).toEqual(["f", "a{makeA()}", "b(makeB())", "run()", "函数结束"]);
    expect(flow.sources.flatMap(s => s.calls.map(c => text.slice(c.start, c.end)))).toEqual(
      ["a{makeA()}", "makeA()", "b(makeB())", "makeB()", "run()"]);
    expect(focusAt(flow.sources, text.indexOf("makeB"))?.nodeId).toBe(at(flow, "b(makeB())"));
    const unknown = await build("C::C(): b(2), a(1) { run(); }", "cpp");
    expect(kinds(unknown)).toEqual(["entry", "initializers", "plain", "end"]);
    expect(unknown.sources[1]?.spans).toHaveLength(2);
    expect(unknown.warning).toContain("顺序未确定");
  });

  it("CPP03 orders virtual and direct bases before members, and marks delegation", async () => {
    const text = "struct V{}; struct B:virtual V{}; struct D:B{int x; D():x(2),B(),V(){} };";
    const flow = await build(text, "cpp");
    expect(flow.diagram.nodes.map(n => n.title)).toEqual(["f", "V()", "B()", "x(2)", "函数结束"]);
    const delegated = await build("struct C{ C(): C(1) {} C(int); };", "cpp");
    expect(delegated.diagram.nodes[1]?.subtitle).toBe("委托构造");
  });

  it("CPP03 keeps handlers hypothetical and coroutine suspension conditional", async () => {
    const flow = await build("void f(){ try { throw x; dead(); } catch(...){ recover(); } }", "cpp");
    const thrown = at(flow, "throw x");
    expect(flow.steps[thrown]?.stopReason).toBe("throw");
    expect(flow.control.filter(e => e.from === thrown)).toMatchObject([{ kind: "exception" }]);
    expect(flow.diagram.edges.find(e => e.fromNode === thrown)?.style).toBe("dashed");
    const co = await build("Task f(){ int x = co_await read(); co_yield x; co_return x; dead(); }", "cpp");
    expect(kinds(co)).toEqual(["entry", "co_await", "co_yield", "co_return"]);
    expect(co.steps.n2?.message).toContain("可能挂起");
    expect(co.steps.n4?.stopReason).toBe("co_return");
  });

  it("keeps incomplete conditions, loop headers and missing #endif distinct from normal completion", async () => {
    const broken = await build("void f(){ if(a && ) x(); else y(); }");
    expect(broken.steps.n2).toMatchObject({ kind: "if", stopReason: "syntax" });
    expect(broken.control.filter(e => e.from === "n2").map(e => e.kind)).toEqual(["true", "false"]);
    const loop = await build("void f(){ for(int i=;i<n;++i) work(); }");
    expect(loop.steps[at(loop, "i<n")]?.stopReason).toBe("syntax");
    const macro = await build("void f(){\n#ifdef X\na();\n}");
    expect(macro.steps.n2?.stopReason).toBe("syntax");
  });

  it("uses bounded groups, keeps all source rows and stops explicitly at the semantic limit", async () => {
    const rows = Array.from({ length: 2401 }, (_, i) => `x += ${i};`);
    const text = `void f(){ ${rows.join("\n")} }`;
    const flow = await build(text);
    expect(flow.truncated).toBe(false);
    expect(flow.sources[1]?.spans).toHaveLength(8);
    expect(flow.diagram.nodes[1]?.rows).toHaveLength(5);
    expect(focusAt(flow.sources, text.indexOf("x += 1991;"))).toEqual({ nodeId: "n250", spanIndex: 7 });
    const limit = await build(`void f(){ ${"run();".repeat(5050)} }`);
    expect(limit.truncated).toBe(true);
    expect(limit.diagram.nodes.length).toBeLessThanOrEqual(5000);
    expect(limit.warning).toContain("上限");
    expect(Object.values(limit.steps).at(-1)?.stopReason).toBe("limit");
    const narrow = await build(`void f(){ ${"run();".repeat(5050)} last(); goto tail; tail: return; }`, "c", "last(); goto tail;");
    expect(narrow.truncated).toBe(false);
    expect(destinations(narrow, "选区入口")).toEqual([["seq", "last()"]]);
    expect(destinations(narrow, "goto tail")).toEqual([["leave-selection", "离开选区"]]);
  }, 10000);
});
