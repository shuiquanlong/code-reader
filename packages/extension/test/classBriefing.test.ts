import { beforeAll, describe, expect, it } from "vitest";
import { Engine, parseProjectFile } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { classBriefing, type ClassSource } from "../src/reading/classBriefing";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });

describe("Class member declarations", () => {
  it("keeps access, overloads, callbacks and comments without bodies or assigned values", async () => {
    const code = `class Store {
      // 消息条数
      int size = 555, *items;
      void (*notify)(int);
    public:
      Store() : size(13) {}
      ~Store() {}
      int save(int x) { return hidden(x); }
      int save(double x) const;
      struct Internal { int hidden; };
      #if EXTRA
      bool ready;
      #endif
    };`;
    const file = await parseProjectFile(engine, "a.hpp", code, "cpp");
    const members = file.symbols.find(s => s.name === "Store")!.classInfo!.members;
    expect(members.map(m => m.name)).toEqual(["size", "items", "notify", "Store", "~Store", "save", "save", "ready"]);
    expect(members[0]).toMatchObject({ access: "private", kind: "field", comment: "消息条数", signature: "int size" });
    expect(members[2]?.kind).toBe("field");
    expect(members[5]).toMatchObject({ access: "public", signature: "int save(int x)", kind: "method" });
    expect(members[6]?.signature).toContain("double x");
    expect(members.map(m => m.signature).join(" ")).not.toMatch(/hidden|555|13/);
    for (const m of members) expect(code.slice(m.start, m.end)).toBe(m.name);
  });

  it.each([
    ["c", "typedef struct { int id; void (*run)(int); } Task;", ["id", "run"]],
    ["python", "class Task:\n    id: int = 7\n    def run(self):\n        pass", ["id", "run"]],
    ["javascript", "class Task { id = 7; run(){return 7;} }", ["id", "run"]],
    ["typescript", "class Task { private id: number = 7; run(): void {} }", ["id", "run"]],
    ["java", "class Task { private int id = 7; void run(){} }", ["id", "run"]],
  ] as const)("extracts direct %s declarations", async (language, code, names) => {
    const file = await parseProjectFile(engine, "sample", code, language);
    const members = file.symbols.find(s => s.name === "Task")!.classInfo!.members;
    expect(members.map(m => m.name)).toEqual(names);
    expect(members.map(m => m.signature).join(" ")).not.toContain("7");
  });
});

function source(count: number): ClassSource {
  return {
    files: ["hidden.hpp"], names: new Map([["id", "demo::Example"]]), valid: async () => true,
    graph: { classKey: "key", partial: false, edges: [], nodes: [{
      id: "id", label: "Example", kind: "type", classKind: "class",
      members: Array.from({ length: count }, (_, i) => ({ kind: "field" as const, line: i + 1, id: "id-" + i,
        name: "field" + i, signature: i ? "int field" + i : 'char field0 = "hidden"', comment: "hidden" })),
    }] },
  };
}

describe("Class briefing budget and boundary", () => {
  it("keeps the focused type complete when the neighbors exceed the diagram budget", () => {
    const large = source(160);
    large.graph.nodes.push({ id: "focus", label: "Center", kind: "type", classKind: "class",
      members: [{ id: "save", name: "save", kind: "method", signature: "void save()", line: 2 }] });
    large.graph.current = "focus";
    large.names.set("focus", "Center");
    const task = classBriefing(large);
    expect(task.remaining).toBe(160);
    expect(task.optional).toHaveLength(1);
    expect(task.optional[0]?.input).toContain("void save()");
    expect(task.optional[0]?.input).not.toContain("field0");
  });

  it("isolates member tasks, caps batches and skips completed items", () => {
    const full = source(175);
    const task = classBriefing(full);
    expect(task.overview).toHaveLength(1);
    expect(task.optional).toHaveLength(0);
    expect(task.remaining).toBe(175);
    const saved = [{ nodeId: "id-1", brief: "ok" }];
    const selected = classBriefing(full, "id", saved);
    expect(selected.overview).toEqual([]);
    expect(selected.optional.length).toBeLessThanOrEqual(16);
    expect(selected.plan.targets).toHaveLength(174);
    expect(selected.optional.every(b => b.indices.length <= 16 && b.classBrief)).toBe(true);
    expect(selected.optional.map(b => b.input).join(" ")).not.toMatch(/hidden|id-0/);
    expect(selected.plan.targets.some(t => t.nodeId === "id-1")).toBe(false);
    expect(() => classBriefing(full, "not-visible")).toThrow("unsafe");
  });
  it("screens sensitive declaration text before any model call", () => {
    const full = source(2);
    full.graph.nodes[0]!.members![0]!.signature = "int ghp_1234567890123456789";
    expect(() => classBriefing(full)).toThrow("unsafe");
  });
});
