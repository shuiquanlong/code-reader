import { beforeAll, describe, expect, it } from "vitest";
import { buildProjectIndex, createReadingDocument, Engine, focusAt, parseProjectFile, Walkthrough } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });

describe("C++ named cast expressions in the project index", () => {
  it("counts the nested calls and preserves their positions without adding a conversion site", async () => {
    const text = [
      "int count() { return 1; }",
      "void load() {",
      "  consume(static_cast /* units */ <long>(count()));",
      "  auto p = const_cast<char*>(reinterpret_cast<const char*>(buffer()));",
      "  auto q = dynamic_cast<Worker*>(source());",
      "  static_cast<void>(q);",
      "}",
    ].join("\n");
    const file = await parseProjectFile(engine, "load.cpp", text, "cpp");
    const index = buildProjectIndex([file]);
    const load = index.matches("load")[0]!;
    expect(file.partial).toBe(false);
    expect(index.outgoing(load.id).map(c => c.name)).toEqual(["consume", "count", "buffer", "source"]);
    expect(index.stats(load.id).unresolved).toBe(3);
    expect(index.stats(index.matches("count")[0]!.id).sites).toBe(1);
    expect(index.callAt(file.path, text.lastIndexOf("count()"))?.name).toBe("count");
    expect(index.callAt(file.path, text.indexOf("reinterpret_cast"))).toBeUndefined();
  });

  it("retains calls on cast results, including members and function pointers", async () => {
    const text = [
      "void run(void* ptr, Fn ptrFn) {",
      "  static_cast<Worker*>(ptr)->Run();",
      "  dynamic_cast<Worker&>(get()).step();",
      "  static_cast<Fn>(ptrFn)(arg());",
      "}",
    ].join("\n");
    const file = await parseProjectFile(engine, "run.cpp", text, "cpp");
    expect(file.partial).toBe(false);
    expect(file.calls.map(c => c.callee)).toEqual([
      "static_cast<Worker*>(ptr)->Run", "dynamic_cast<Worker&>(get()).step", "get", "static_cast<Fn>(ptrFn)", "arg",
    ]);
    expect(file.calls[0]).toMatchObject({ name: "Run", calleeStart: text.indexOf("Run()") });
    expect(file.calls[3]?.dynamic).toBe(true);
  });

  it("keeps template helpers, conversion operators and C functions with the same spelling", async () => {
    const cpp = await parseProjectFile(engine, "convert.cpp", [
      "struct Number { operator int() const { return 1; } };",
      "void use(Number n) { safe_cast<int>(n); std::static_pointer_cast<Child>(p); static_cast_by_name<int>(n); }",
    ].join("\n"), "cpp");
    expect(cpp.partial).toBe(false);
    expect(cpp.symbols.some(s => s.name === "operator int")).toBe(true);
    expect(cpp.calls.map(c => c.name)).toEqual(["safe_cast", "static_pointer_cast", "static_cast_by_name"]);
    const c = await parseProjectFile(engine, "convert.c",
      "int static_cast(int x) { return x; } int use(void) { return static_cast(1); }", "c");
    expect(c.calls.map(call => call.name)).toEqual(["static_cast"]);
    expect(buildProjectIndex([c]).resolve(c.calls[0]!).target?.name).toBe("static_cast");
  });

  it("uses the same call spans for project navigation, entry usage and the walkthrough", async () => {
    const text = [
      "void load(int value) {",
      "  int n = static_cast<int>(count());",
      "  static_cast<void>(value);",
      "  if (dynamic_cast<Worker*>(find())) static_cast<Worker*>(ptr)->Run();",
      "}",
    ].join("\n");
    const file = await parseProjectFile(engine, "load.h", text, "cpp");
    const doc = await createReadingDocument(engine, file.path, text, "cpp");
    try {
      const flow = doc.build(doc.functions[0]!.key);
      const sites = flow.sources.flatMap(s => s.calls);
      expect(sites.map(c => [c.start, c.end])).toEqual(file.calls.map(c => [c.start, c.end]));
      expect(flow.sources.find(s => s.usage)?.usage?.calls).toEqual(["count()", "find()", "static_cast<Worker*>(ptr)->Run()"]);
      expect(focusAt(flow.sources, text.indexOf("count()"))?.callId).toBe(sites[0]!.callId);
      const standalone = focusAt(flow.sources, text.indexOf("static_cast<void>"));
      expect(standalone).toBeTruthy();
      expect(standalone?.callId).toBeUndefined();
      const walk = new Walkthrough(flow.semantic!, "zh-CN");
      walk.dispatch({ type: "play" });
      const first = walk.dispatch({ type: "tick" })!;
      expect(first.explanation).toContain("static_cast<int>");
      expect(first.explanation).not.toContain("多处调用");
      expect(walk.dispatch({ type: "tick" })?.nodeId).toBe(standalone?.nodeId);
    } finally {
      doc.dispose();
    }
  });

  it("keeps cast statements in the same flow while facts and call rows omit conversions", async () => {
    const text = [
      "void load(int value) {",
      "  int a = 1;",
      "  static_cast<void>(value);",
      "  int b = 2;",
      "  int n = static_cast<int>(count());",
      "  static_cast<Worker*>(get())->Run(ready());",
      "}",
    ].join("\n");
    const expected = ["count", "static_cast<Worker*>->Run", "get", "ready"];
    expect((await engine.facts("sample.cpp", text))?.functions[0]?.calls).toEqual(expected);
    const resolved: string[] = [];
    const flow = await engine.flow("sample.cpp", text, { kind: "function", line: 1 }, name => {
      resolved.push(name);
      return undefined;
    });
    if (!flow.ok) throw new Error(flow.reason);
    expect(resolved).toEqual(expected);
    expect(flow.diagram.nodes.map(n => n.source?.line)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(flow.diagram.nodes[2]?.rows).toEqual([]);
    expect(flow.diagram.edges).toHaveLength(5);
  });
});
