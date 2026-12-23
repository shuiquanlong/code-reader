import dagre from "@dagrejs/dagre";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createReadingDocument, Engine, focusAt, type ReadingDocument } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
const documents: ReadingDocument[] = [];
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const document of documents.splice(0)) document.dispose();
});

async function open(text: string, language = "cpp", file = "example.cpp") {
  const doc = await createReadingDocument(engine, file, text, language);
  documents.push(doc);
  return doc;
}

describe("NAV01 · live buffer source mapping", () => {
  it("one parse and one real Dagre layout for 200 movements including repeated positions", async () => {
    const parse = vi.spyOn(engine, "parse");
    const layout = vi.spyOn(dagre, "layout");
    const text = "int f(int x) { if (x) return 1; return 0; }\nint g() { return 2; }";
    const doc = await open(text, "c", "a.c");
    const key = doc.functions[0]!.key;
    const flow = doc.build(key);
    const steps = ["if (", "return 1", "return 0", "return 0"].map((piece) => text.indexOf(piece));
    for (let i = 0; i < 200; i++) {
      const offset = steps[i % steps.length]!;
      const fn = doc.functionAt(offset)!;
      expect(fn.name).toBe("f");
      expect(doc.build(fn.key)).toBe(flow);
      const focus = focusAt(flow.sources, offset);
      expect(focus?.nodeId).toBe(["n2", "n3", "n4", "n4"][i % 4]);
    }
    expect(parse).toHaveBeenCalledTimes(1);
    expect(layout).toHaveBeenCalledTimes(1);
    expect(doc.layoutCount).toBe(1);
    doc.build(doc.functions[1]!.key);
    expect(doc.build(key)).toBe(flow);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(layout).toHaveBeenCalledTimes(2);
    expect(doc.layoutCount).toBe(2);
  });

  it("keeps all subrows in a merged card, including row seven, without matching gaps", async () => {
    const rows = Array.from({ length: 7 }, (_, i) => "x += " + i + ";");
    const text = ["void f(int x) {", ...rows.map((s) => "  " + s), "  // gap", "", "}"].join("\r\n");
    const doc = await open(text, "c", "steps.c");
    const { sources, diagram } = doc.build(doc.functions[0]!.key);
    const merged = sources.find((s) => s.spans.length === 7)!;
    expect(diagram.nodes.find((n) => n.id === merged.nodeId)?.rows).toHaveLength(5);
    for (const [spanIndex, statement] of rows.entries()) {
      const start = text.indexOf(statement);
      const end = start + statement.length;
      expect(merged.spans[spanIndex]).toEqual({ start, end, line: spanIndex + 2, text: statement, spanIndex });
      expect(focusAt(sources, start)).toEqual({ nodeId: merged.nodeId, spanIndex });
      expect(focusAt(sources, end)).toBeNull();
      expect(focusAt(sources, start - 1)).toBeNull();
    }
    expect(focusAt(sources, text.indexOf("// gap"))).toBeNull();
    expect(focusAt(sources, text.lastIndexOf("}"))).toBeNull();
  });

  it("uses source UTF-16 offsets for qualified declarations, CRLF, emoji, tabs and nested calls", async () => {
    const text = [
      "// 中文😀", "int Store::run(int x) {", '\tlog("🚀");  save(f(g(x), g(x)));',
      "\tif (ready(x)) { return value(x); }", "\treturn 0;", "}",
    ].join("\r\n");
    const doc = await open(text, "cpp", "mixed.h");
    const fn = doc.functionAt(text.indexOf("save"))!;
    expect(fn).toMatchObject({ name: "Store::run", start: text.indexOf("int Store"), end: text.length, line: 2 });
    const { sources } = doc.build(fn.key);
    const identifier = sources[0]!.identifierSpan!;
    expect(text.slice(identifier.start, identifier.end)).toBe("run");
    const calls = sources.flatMap((s) => s.calls);
    const callee = (at: number) => {
      const callId = focusAt(sources, at)?.callId;
      const c = calls.find((item) => item.callId === callId);
      return c && text.slice(c.start, c.end);
    };
    expect(callee(text.indexOf("🚀"))).toBe('log("🚀")');
    expect(callee(text.indexOf("save"))).toBe("save(f(g(x), g(x)))");
    expect(callee(text.indexOf("f(g"))).toBe("f(g(x), g(x))");
    const first = text.indexOf("g(x)");
    const second = text.lastIndexOf("g(x)");
    expect(callee(first)).toBe("g(x)");
    expect(callee(first + 4)).toBe("f(g(x), g(x))");
    expect(focusAt(sources, first)?.callId).not.toEqual(focusAt(sources, second)?.callId);
    expect(callee(text.indexOf("ready"))).toBe("ready(x)");
    expect(callee(text.indexOf("value"))).toBe("value(x)");
    expect(focusAt(sources, text.indexOf("if ("))?.nodeId).not.toBe(focusAt(sources, text.indexOf("return value"))?.nodeId);
    for (const { spans } of sources) for (const { text: code, start, end } of spans) expect(text.slice(start, end)).toBe(code);
  });

  it("keeps calls in an inline lambda separate from the enclosing statement on the same line", async () => {
    const text = "int outer() { return apply([](int x) { return scale(x); }, arg()); }\n";
    const doc = await open(text, "cpp", "actual.C");
    const outer = doc.functionAt(text.indexOf("apply"))!;
    const inner = doc.functionAt(text.indexOf("scale"))!;
    expect(outer.name).toBe("outer");
    expect(inner.key).not.toBe(outer.key);
    expect(inner.name).not.toBe("x");
    expect(doc.functionAt(inner.end)).toBe(outer);
    expect(doc.functionAt(outer.end)).toBeUndefined();
    const calls = (key: string) => doc.build(key).sources.flatMap((s) => s.calls.map((c) => text.slice(c.start, c.end)));
    expect(calls(inner.key)).toEqual(["scale(x)"]);
    expect(calls(outer.key)).toEqual(["apply([](int x) { return scale(x); }, arg())", "arg()"]);
  });

  it("releases the old tree once and rebuilds fresh spans under a stable viewport key", async () => {
    const text = "int f(){return 0;}";
    const parse = vi.spyOn(engine, "parse");
    const doc = await open(text);
    const tree = await parse.mock.results[0]!.value;
    const deletion = vi.spyOn(tree, "delete");
    const key = doc.functions[0]!.key;
    doc.build(key);
    doc.dispose();
    doc.dispose();
    expect(deletion).toHaveBeenCalledTimes(1);
    expect(doc.functionAt(0)).toBeUndefined();
    expect(() => doc.build(key)).toThrow();
    const edited = await open(text.replace("0", "100"));
    expect(edited.functions[0]?.key).toBe(key);
    expect(edited.build(key).sources[1]?.spans[0]?.text).toBe("return 100;");
    const next = await open("\n\n" + text);
    expect(next.functions[0]?.key).toBe(key);
    expect(next.build(key).sources[0]?.spans[0]?.start).toBe(2);
    expect(next.functionAt(0)).toBeUndefined();
    expect(next.functions[0]?.line).toBe(3);
  });

  it("distinguishes equal names across scopes and overloads", async () => {
    const doc = await open("namespace A { struct C { void f(){} void f(int){} }; } namespace B { void f(){} }");
    expect(doc.functions.map(f => f.key)).toEqual(["A::C::f#0", "A::C::f#1", "B::f#0"]);
  });

  it("keeps resolved statements and returns at their own call sites", async () => {
    const result = await engine.flow("calls.c", "int f(){\n  setup();\n  return run();\n}", { kind: "function", line: 1 },
      (name) => ({ name, path: "target.c", line: 90 }));
    if (!result.ok) throw new Error(result.reason);
    expect(result.diagram.nodes.map((n) => n.source)).toEqual([1, 2, 3].map((line) => ({ line, path: "calls.c" })));
    expect(result.diagram.nodes[1]?.rows?.[0]?.text).toContain("target.c:90");
  });
});
