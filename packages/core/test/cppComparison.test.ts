import { beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, languageById, parseProjectFile } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
const cpp = languageById("cpp")!;

describe("C++ member comparisons and function ownership", () => {
  it("preserves the original conditions, template calls, UTF-16 offsets and AI scope", async () => {
    const text = [
      "// 边界 🔎",
      "bool check(Node n, Node* other) {",
      "  if (n.size < 0 || other->size < 0) return false;",
      "  return n.read<int>() > 0;",
      "}",
      "int next() { return dispatch(); }",
    ].join("\r\n");
    const tree = (await engine.parse(cpp, text))!;
    try {
      expect(tree.rootNode.hasError).toBe(false);
      expect(tree.rootNode.text).toBe(text);
      const operators = tree.rootNode.descendantsOfType("binary_expression")
        .map(n => n?.childForFieldName("operator")?.text);
      expect(operators).toEqual(["||", "<", "<", ">"]);
      expect(tree.rootNode.descendantsOfType("template_method").map(n => n?.text)).toEqual(["read<int>"]);
    } finally { tree.delete(); }

    const index = await parseProjectFile(engine, "test.cpp", text, "cpp");
    expect(index.partial).toBe(false);
    const dispatch = index.calls.find(c => c.name === "dispatch")!;
    expect(dispatch.calleeStart).toBe(text.indexOf("dispatch"));
    expect(dispatch.calleeLine).toBe(5);
    expect(dispatch.calleeColumn).toBe(20);
    expect(index.symbols.find(s => s.id === dispatch.caller)?.name).toBe("next");
    const doc = await createReadingDocument(engine, "test.cpp", text, "cpp");
    try {
      const next = doc.functionAt(dispatch.calleeStart)!;
      expect(next.name).toBe("next");
      const graph = doc.build(next.key);
      expect(graph.sources.flatMap(s => s.calls).map(c => c.start)).toContain(dispatch.start);
      const first = doc.build(doc.functionAt(text.indexOf("n.size"))!.key);
      expect(first.warning).toBeUndefined();
      const condition = "n.size < 0 || other->size < 0";
      expect(first.sources.flatMap(s => s.spans).some(s => s.text.includes(condition))).toBe(true);
      const targets = first.functionPlan!().targets.map(t => t.code).join("\n");
      expect(targets).toContain(condition);
      expect(targets).not.toContain("dispatch");
      expect(graph.functionPlan!().targets.map(t => t.code).join("\n")).not.toContain("n.size");
    } finally { doc.dispose(); }
  });

  it("handles opposing comparisons without treating strings or real template arguments as operators", async () => {
    const text = 'bool good(Data d) { /* o.k < 7 */ trace("n.k < 6"); return d.a < x || d.b > y; }';
    const tree = (await engine.parse(cpp, text))!;
    try {
      expect(tree.rootNode.hasError).toBe(false);
      expect(tree.rootNode.text).toBe(text);
      expect(tree.rootNode.descendantsOfType("string_literal")[0]?.text).toBe('"n.k < 6"');
    } finally { tree.delete(); }
  });

  it("does not hide unrelated syntax errors or change valid spaced templates", async () => {
    const text = "void f() { if (o.x < 0) f(); } void g() { o.call < int > (); int n = ; }";
    const tree = (await engine.parse(cpp, text))!;
    try {
      expect(tree.rootNode.hasError).toBe(true);
      expect(tree.rootNode.text).toBe(text);
      expect(tree.rootNode.descendantsOfType("template_method").map(n => n?.text)).toContain("call < int >");
    } finally { tree.delete(); }
    const c = await parseProjectFile(engine, "c.c", "int sign(struct C c) { return c.n < 0; }", "c");
    expect(c.partial).toBe(false);
  });
});
