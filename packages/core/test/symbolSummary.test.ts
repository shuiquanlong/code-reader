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
    const card = sources.find(s => s.calls.length === 1)?.summary;
    expect(card).toContain("调用点 · save(p)");
    expect(card).toContain("Store one packet.");
    expect(card).toContain("void handle(const Packet& p)");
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
    expect(doc.build(doc.functions[0]!.key).sources.find(s => s.calls.length)?.summary).toContain(card);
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
    const summary = doc.build(doc.functions[0]!.key).sources.find(s => s.calls.length)?.summary;
    expect(typeof summary).toBe("string");
    expect(summary).toContain(comment);
    expect(summary).toContain('log("</span>")');
  });

  it("reports absent declarations without inferring definitions from included headers", async () => {
    const text = '#include "packet.hpp"\nvoid handle(const Packet& p) { save(p); }';
    const doc = await open(text);
    const card = doc.build(doc.functions[0]!.key).sources.find(s => s.calls.length)?.summary;
    expect(card).toContain("调用点 · save(p)");
    expect(card).toContain("当前文件未找到匹配声明");
    expect(card).not.toMatch(/同名候选|成员 ·|调用次数/);
    expect(doc.hover?.(text.indexOf("Packet"))).toMatch(/未获取声明|未找到匹配声明/);
    const en = await open(text, "main.cpp", "cpp", true);
    expect(en.hover?.(text.indexOf("Packet"))).toContain("No declaration available");
    const english = en.build(en.functions[0]!.key).sources.find(s => s.calls.length)?.summary;
    expect(english).toContain("Current file");
    expect(english).toContain("Call site · save(p)");
    expect(english).toContain("No matching declaration in this file");
    expect(english).not.toContain("当前文件");
  });
});
