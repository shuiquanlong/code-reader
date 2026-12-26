import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, type ReadingDocument } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
const documents: ReadingDocument[] = [];
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
});
afterEach(() => {
  for (const doc of documents.splice(0)) doc.dispose();
});

async function open(text: string, file = "sample.cpp", language = "cpp", english = false) {
  const doc = await createReadingDocument(engine, file, text, language, english);
  documents.push(doc);
  return doc;
}

describe("Current-file guide", () => {
  it("keeps same-named types, nested types, declarations and qualified definitions separate", async () => {
    const text = `namespace a { class Field { int id; struct Limits { int max; }; public: bool valid(); }; }
      namespace b { struct Field { int code; bool valid(){ return check(code); } }; }
      bool a::Field::valid() { return check(id); }
      bool unknown::Field::valid() { return false; }`;
    const doc = await open(text);
    const symbols = doc.symbols!;
    const a = doc.typeAt?.(text.indexOf("int id"));
    const b = doc.typeAt?.(text.indexOf("int code"));
    if (!a || !b) throw new Error("Expected two distinct Field types");
    expect(a.name).toBe("Field");
    expect(a.fields?.map(f => f.name)).toEqual(["id"]);
    expect(b.fields?.map(f => f.name)).toEqual(["code"]);
    expect(doc.typeAt?.(text.indexOf("int max"))?.name).toBe("Limits");
    expect(symbols.filter(r => r.owner === symbols.indexOf(a)).map(r => r.name)).toEqual(["Limits", "valid", "a::Field::valid"]);
    expect(symbols.filter(r => r.owner === symbols.indexOf(b)).map(r => r.callees)).toEqual([["check"]]);
    expect(symbols.at(-1)?.owner).toBeUndefined();
    expect(doc.functionAt(text.indexOf("check(id)"))?.name).toBe("a::Field::valid");
  });

  it("indexes fields on an anonymous C typedef and methods on a Python class", async () => {
    const c = await open("typedef struct { int id; char tag; } Packet;", "file.c", "c");
    expect(c.typeAt?.(19)?.name).toBe("Packet");
    expect(c.typeAt?.(39)?.name).toBe("Packet");
    expect(c.typeAt?.(19)?.fields?.map(m => m.name)).toEqual(["id", "tag"]);
    const python = await open("class Field:\n    def get(self):\n        return self.id\n", "field.py", "python");
    expect(python.symbols?.find(r => r.name === "get")?.owner).toBe(0);
  });
});

describe("CPP01 · active language and declarations", () => {
  it.each(["packet.h", "packet.hpp"])("lists C++ prototypes without fabricating a body in %s", async file => {
    const doc = await open(`class Packet {
      public:
        ~Packet();
        bool operator==(const Packet& rhs) const;
        bool valid() const;
    };
    template<class T> T decode(const T& value);`, file);
    expect(doc.functions).toHaveLength(0);
    expect(doc.symbols?.map(s => s.name)).toEqual(["Packet", "~Packet", "operator==", "valid", "decode"]);
    expect(doc.symbols?.find(s => s.name === "decode")?.summary).toContain("template<class T> T decode(const T& value);");
    expect(doc.symbols?.find(s => s.name === "operator==")?.kind).toBe("函数声明");
    expect(doc.layoutCount).toBe(0);
  });

  it("preserves qualified names, overload keys, destructor and operator spelling in an uppercase .C file", async () => {
    const text = `Packet::~Packet() {}
      bool Packet::operator==(const Packet& rhs) const { return same(rhs); }
      bool PacketHandler::handle(int n) { return n > 0; }
      bool PacketHandler::handle(const Packet& p) { return p.valid(); }
      template<class T> T Storage<T>::get() { return T{}; }`;
    const doc = await open(text, "driver.C");
    expect(doc.functions.map(fn => fn.name)).toEqual([
      "Packet::~Packet", "Packet::operator==", "PacketHandler::handle", "PacketHandler::handle", "Storage<T>::get",
    ]);
    expect(new Set(doc.functions.map(fn => fn.key)).size).toBe(5);
    expect(doc.functionAt(text.indexOf("same(rhs)"))?.name).toBe("Packet::operator==");
    expect(doc.symbols?.find(s => s.name === "Storage<T>::get")?.summary).toContain("template<class T>");
    const operator = doc.build(doc.functions[1]!.key);
    expect(operator.semantic?.diagram.title).toBe("Packet::operator==");
    expect(operator.sources[0]?.summary).toContain("bool Packet::operator==(const Packet& rhs) const");
  });

  it("uses the editor mode for C headers and discards hover state with the old tree", async () => {
    const c = await open("/** Count bytes. */\nint count(const char *p);", "mixed.h", "c");
    expect(c.symbols).toHaveLength(1);
    expect(c.symbols?.[0]).toMatchObject({ name: "count", line: 2, kind: "函数声明" });
    expect(c.hover?.(c.symbols![0]!.start + 4)).toContain("Count bytes.");
    c.dispose();
    expect(c.hover?.(c.symbols![0]!.start + 4)).toBeUndefined();
    const cpp = await open("bool Parser::ready() { return true; }", "mixed.h");
    expect(cpp.functions[0]?.name).toBe("Parser::ready");
    expect(cpp.symbols?.some(s => s.name === "count")).toBe(false);
  });
});

describe("HOV01 · current-file static evidence", () => {
  it("shows the declared base, members, local signature, position and Doxygen comments", async () => {
    const text = [
      "/**", " * Local packet.", " * @brief Header and sequence.", " */",
      "struct Packet : public Base {",
      "  int sequence;", "  bool valid() const;", "};",
      "/// Store one packet.", "void save(const Packet& p);",
      "void handle(const Packet& p) { save(p); }",
    ].join("\r\n");
    const doc = await open(text);
    const type = doc.hover?.(text.lastIndexOf("Packet"));
    expect(type).toContain("仅当前文件");
    expect(type).toContain("L5–8");
    expect(type).toContain("struct Packet : public Base");
    expect(type).toContain("int sequence;");
    expect(type).toContain("bool valid() const;");
    expect(type).toContain("Local packet.");
    expect(type).toContain("@brief Header and sequence.");
    const call = doc.hover?.(text.lastIndexOf("save"));
    expect(call).toContain("同名候选");
    expect(call).toContain("void save(const Packet& p);");
    expect(call).toContain("Store one packet.");
    const sources = doc.build(doc.functions[0]!.key).sources;
    const card = sources.find(s => s.calls.length === 1)?.calls[0]?.summary;
    expect(card).toContain("调用点 · save(p)");
    expect(card).toContain("Store one packet.");
    expect(card).not.toContain("void handle(const Packet& p)");
    expect(sources[0]?.summary).toContain("void handle(const Packet& p)");
    expect(card).not.toMatch(/调用次数|项目统计|跨文件/);
  });

  it("marks a long member list as partial and omits method bodies from type summaries", async () => {
    const fields = Array.from({ length: 12 }, (_, i) => "int member" + i + ";").join("\n");
    const doc = await open(`struct Packet { int get() { return privateCall(); } ${fields} };`);
    const card = doc.symbols?.find(s => s.name === "Packet")?.summary;
    expect(card).toContain("int get()");
    expect(card).toContain("int member0;");
    expect(card).toContain("…");
    expect(card).not.toContain("member11");
    expect(card).not.toContain("privateCall");
  });

  it("keeps repeated signatures as candidates without claiming an overload was resolved", async () => {
    const text = "int read(int);\nint read(double);\nint use() { return read(3); }";
    const doc = await open(text);
    const card = doc.hover?.(text.lastIndexOf("read"));
    expect(card).toContain("多个同名候选");
    expect(card).toContain("read L1");
    expect(card).toContain("read L2");
    expect(doc.build(doc.functions[0]!.key).sources.find(s => s.calls.length)?.calls[0]?.summary).toContain(card);
  });

  it("does not attach a trailing or separated comment to the next declaration", async () => {
    const text = "int x; // describes x\nint first();\n/// not second\n\nint second();";
    const doc = await open(text, "decl.h", "c");
    expect(doc.symbols).toHaveLength(2);
    for (const item of doc.symbols ?? []) {
      expect(item.summary).toContain("无前导注释");
      expect(item.summary).not.toMatch(/describes x|not second/);
    }
  });

  it("preserves untrusted comments and arguments as inert source text in the summary payload", async () => {
    const comment = '<img src="test"> [click](command:example) **note**';
    const text = `/// ${comment}\nvoid log(const char*);\nvoid f() { log("</span>"); }`;
    const doc = await open(text);
    const summary = doc.build(doc.functions[0]!.key).sources.find(s => s.calls.length)?.calls[0]?.summary;
    expect(typeof summary).toBe("string");
    expect(summary).toContain(comment);
    expect(summary).toContain('log("</span>")');
  });

  it("reports absent declarations without inferring definitions from included headers", async () => {
    const text = '#include "packet.hpp"\nvoid handle(const Packet& p) { save(p); }';
    const doc = await open(text);
    const card = doc.build(doc.functions[0]!.key).sources.find(s => s.calls.length)?.calls[0]?.summary;
    expect(card).toContain("调用点 · save(p)");
    expect(card).toContain("当前文件未找到匹配声明");
    expect(card).not.toMatch(/同名候选|成员 ·|调用次数/);
    expect(doc.hover?.(text.indexOf("Packet"))).toMatch(/未获取声明|未找到匹配声明/);
    const en = await open(text, "main.cpp", "cpp", true);
    expect(en.hover?.(text.indexOf("Packet"))).toContain("No declaration available");
    const sources = en.build(en.functions[0]!.key).sources;
    const english = sources.find(s => s.calls.length)?.calls[0]?.summary;
    expect(sources[0]?.summary).toContain("Current file");
    expect(english).toContain("Call site · save(p)");
    expect(english).toContain("No matching declaration in this file");
    expect(english).not.toContain("当前文件");
  });
});

describe("A01 · panel definitions are restricted to actual function entries", () => {
  it("documents usage from the signature and Doxygen without exporting any documentation", async () => {
    const text = [
      "/** @brief 读取一条报文。",
      " * @param[in] p 待读报文",
      " * @param[out] dst 结果存放位置",
      " * @pre LOCAL_DOC_ONLY",
      " * @retval false 报文无效",
      " * @return 其他情况取决于保存结果",
      " */",
      "bool read(const Packet& p, int* dst, int limit = 4) {",
      "  if (!p.valid()) return false;",
      "  return save(p, dst, limit);",
      "}",
    ].join("\r\n");
    const doc = await open(text);
    const flow = doc.build(doc.functions[0]!.key);
    const usage = flow.sources[0]?.usage;
    expect(usage).toMatchObject({
      description: "读取一条报文。", pattern: "read(p, dst, limit)", returnType: "bool",
      parameters: [
        { declaration: "const Packet& p", doc: "[in] 待读报文" },
        { declaration: "int* dst", doc: "[out] 结果存放位置" },
        { declaration: "int limit = 4", example: "L10  return save(p, dst, limit);" },
      ],
      notes: ["@pre LOCAL_DOC_ONLY"], returns: ["false 报文无效", "其他情况取决于保存结果"],
      calls: ["p.valid()", "save(p, dst, limit)"],
    });
    expect(usage?.exits[0]).toContain("!p.valid() 为真 → return false;");
    expect(JSON.stringify(flow.summaryPlan?.(0))).not.toMatch(/LOCAL_DOC_ONLY|待读报文|同名片段/);
    expect(flow.sources.filter(s => s.usage)).toHaveLength(1);
  });

  it("retains local guidance for paged functions without attributing a nested return to the caller", async () => {
    const body = Array.from({ length: 140 }, (_, i) => "use(" + i + ");").join("\n");
    const doc = await open("int run(int id) { auto task = [](){return innerOnly();};\n" + body + "\nreturn id; }");
    const flow = doc.build(doc.functions[0]!.key);
    expect(flow.pages?.count).toBeGreaterThan(1);
    const usage = flow.pages?.get(0).sources[0]?.usage;
    expect(usage?.pattern).toBe("run(id)");
    expect(usage?.exits).toEqual(["L142  return id;"]);
    expect(usage?.partial).toBe(true);
    expect(JSON.stringify(usage)).not.toMatch(/innerOnly/);
    expect(flow.pages?.get(1).sources.some(s => s.usage)).toBe(false);
    expect(flow.summaryPlan?.(0).complete).toBe(false);
  });

  it("handles C void lists, callbacks, missing parameter names, constructors and trailing return types", async () => {
    const c = await open("void run(void) {} int apply(int (*cb)(int), int n) { return cb(n); }", "test.c", "c");
    expect(c.build(c.functions[0]!.key).sources[0]?.usage).toMatchObject({ pattern: "run()", parameters: [], returnType: "void" });
    expect(c.build(c.functions[1]!.key).sources[0]?.usage?.pattern).toBe("apply(cb, n)");
    const cpp = await open("class C { C(int x) {} }; void use(int) {} auto two = [](int n) -> long {return 2*n;};");
    const entries = cpp.functions.map(f => cpp.build(f.key).sources[0]?.usage);
    expect(entries[0]?.pattern).toBeUndefined();
    expect(entries[1]?.pattern).toBeUndefined();
    expect(entries[2]).toMatchObject({ pattern: "two(n)", returnType: "long" });
  });

  it("offers caller guidance without guessing whether a pointer is nullable or a reference is an output", async () => {
    const doc = await open("int read(std::string_view s, bool flag, int *count, int& x, const Packet& p) { return x; }");
    const guide = doc.build(doc.functions[0]!.key).sources[0]?.usage;
    expect(guide?.parameters.map(p => p.hint)).toEqual([
      expect.stringContaining("字符数据"), expect.stringContaining("true 或 false"), expect.stringContaining("是否允许为空"),
      expect.stringContaining("左值"), expect.stringContaining("常量引用"),
    ]);
    expect(guide?.description).toBeUndefined();
  });

  it("keeps call evidence separate from the panel, including selections starting at the declaration", async () => {
    const text = "/// Count items.\nint f(int x) { int a = 0; ++a; if (x) save(a); return a; }";
    const doc = await open(text);
    const fn = doc.functions[0]!;
    const flow = doc.build(fn.key);
    expect(flow.sources.filter(s => s.summary).map(s => s.nodeId)).toEqual(["n1"]);
    expect(flow.sources[0]?.summary).toContain("Count items.");
    expect(flow.sources[0]?.summary).not.toContain("save(a)");
    const selected = doc.build(fn.key, { start: fn.start, end: fn.end });
    expect(selected.sources.every(s => !Object.hasOwn(s, "summary"))).toBe(true);
    expect(selected.sources.every(s => !s.usage)).toBe(true);
    expect(selected.sources.flatMap(s => s.calls)[0]?.summary).toContain("save(a)");
  });

  it("uses the exact lambda signature and line span without including the enclosing or nested body", async () => {
    const text = "void outer() {\n auto twice = [](int x) -> int {\n   return dbl(x);\n };\n}";
    const doc = await open(text);
    const lambda = doc.functionAt(text.indexOf("dbl"))!;
    const flow = doc.build(lambda.key);
    expect(flow.sources[0]?.summary).toContain("Lambda · L2–4\n[](int x) -> int\n无前导注释");
    expect(flow.sources[0]?.summary).not.toMatch(/outer|dbl/);
    expect(flow.sources[1]?.summary).toBeUndefined();
    const nested = await open("void f(){ auto x=[z=[](){ return hidden(); }](){ return z(); }; }");
    const entry = nested.build(nested.functions[1]!.key).sources[0]?.summary;
    expect(entry).toContain("Lambda");
    expect(entry).not.toContain("hidden");
  });
});
