import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { buildIncludeResolver, buildProjectIndex, Engine, parseProjectFile } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
});

function parse(path: string, text: string, language: "c" | "cpp" = "cpp") {
  return parseProjectFile(engine, path, text, language);
}

describe("CALL01 · project call sites", () => {
  it("keeps offsets in C and C++ headers with separately guarded linkage braces", async () => {
    const header = ["#pragma once", "#ifdef __cplusplus", 'extern "C"', "{", "#endif",
      "// 😀", "void publish(int value);", "#ifdef __cplusplus", "}", "#endif", ""].join("\r\n");
    for (const language of ["c", "cpp"] as const) {
      const file = await parse("public.h", header, language);
      expect(file.partial).toBe(false);
      expect(file.symbols).toHaveLength(1);
      expect(file.symbols[0]).toMatchObject({ name: "publish", identifierStart: header.indexOf("publish"), identifierLine: 6 });
      const broken = header.replace("void publish(int value);", "void publish(;");
      expect((await parse("public.h", broken, language)).partial).toBe(true);
    }
  });

  it("counts callers, sites, files and unresolved outgoing sites independently, ignoring repeated snapshots and sites", async () => {
    const a = await parse("a.c", "void save(void) {} void f(void) { save(); save(); save(); missing(); }", "c");
    const b = await parse("b.c", "void save(void); void g(void) { save(); }", "c");
    a.calls.push(structuredClone(a.calls[0]!));
    const index = buildProjectIndex([a, b, structuredClone(a)]);
    const save = index.matches("save").find(s => s.definition)!;
    const prototype = index.matches("save").find(s => !s.definition)!;
    expect(index.canonical(prototype.id)).toBe(save.id);
    expect(index.stats(save.id)).toEqual({ callers: 2, sites: 4, files: 2, unresolved: 0 });
    expect(index.stats(prototype.id)).toEqual(index.stats(save.id));
    expect(new Set(index.incoming(save.id).map(c => c.id)).size).toBe(4);
    const f = index.matches("f")[0]!;
    expect(index.outgoing(f.id)).toHaveLength(4);
    expect(index.stats(f.id).unresolved).toBe(1);
    expect(index.calls.size).toBe(5);
    const edited = await parse("b.c", "void g(void) {}", "c");
    expect(buildProjectIndex([a, b, edited]).stats(save.id).sites).toBe(3);
  });

  it("preserves duplicate, nested, self-recursive and mutually recursive sites beyond sixty unique names", async () => {
    const many = Array.from({ length: 70 }, (_, i) => "unknown" + i + "();").join(" ");
    const text = "int f(int n) { " + many + " return f(g(n)) + g(n); } int g(int n){return f(n);}";
    const file = await parse("calls.cpp", text);
    const index = buildProjectIndex([file]);
    const f = index.matches("f")[0]!;
    const g = index.matches("g")[0]!;
    expect(file.partial).toBe(false);
    expect(index.outgoing(f.id)).toHaveLength(73);
    expect(index.stats(f.id)).toEqual({ callers: 2, sites: 2, files: 1, unresolved: 70 });
    expect(index.stats(g.id)).toEqual({ callers: 1, sites: 2, files: 1, unresolved: 0 });
    const inner = text.indexOf("g(n)");
    expect(index.callAt(file.path, inner)?.name).toBe("g");
    expect(index.callAt(file.path, inner + 4)?.name).toBe("f");
    expect(index.callAt(file.path, inner + 5)).toBeUndefined();
  });

  it("keeps a lambda's calls separate from the parent function and labels global initializers", async () => {
    const text = "int read() {return 7;} int v=read(); void f(){auto cb=[](){read();}; read(); cb();}";
    const file = await parse("init.cpp", text);
    const index = buildProjectIndex([file]);
    const lambda = index.at(file.path, text.indexOf("read();};"))!;
    expect(lambda.name).toMatch(/^lambda@/);
    expect(index.outgoing(lambda.id).map(c => c.name)).toEqual(["read"]);
    expect(index.outgoing(index.matches("f")[0]!.id).map(c => c.name)).toEqual(["read", "cb"]);
    expect(index.stats(index.matches("read")[0]!.id)).toMatchObject({ sites: 3, callers: 2 });
    expect(file.calls[0]?.caller).toBe("");
    expect(file.calls.at(-1)?.dynamic).toBe(true);
  });

  it("returns a partial snapshot after syntax recovery or a per-file budget limit", async () => {
    const broken = await parse("a.c", "void f(void) { read(); } int unfinished(", "c");
    expect(broken.partial).toBe(true);
    expect(broken.calls).toHaveLength(1);
    const many = await parse("a.cpp", '#include "a.h"\n'.repeat(2_001));
    expect(many.partial).toBe(true);
    expect(many.includes).toHaveLength(2_000);
  });
});

describe("CPP02 · precise declarations and conservative static inference", () => {
  it("honors the declaration point, nested blocks, unnamed namespaces and using ambiguity", async () => {
    const file = await parse("imports.cpp", [
      "namespace blue { void paint() {} } namespace red { void paint() {} }",
      "void before() { paint(); }",
      "void blocks() { paint(); { using blue::paint; paint(); } paint(); }",
      "namespace local { using namespace red; void f(){ paint(); } }",
      "void outer() { paint(); }",
      "namespace { using namespace blue; }",
      "void visible() { paint(); ::paint(); }",
      "void conflict() { using namespace red; paint(); }",
    ].join("\n"));
    const index = buildProjectIndex([file]);
    expect(file.calls.map(c => index.resolve(c).target?.qualified)).toEqual([
      undefined, undefined, "blue::paint", undefined, "red::paint", undefined, "blue::paint", undefined, undefined,
    ]);
    expect(index.resolve(file.calls.at(-1)!).candidates.map(s => s.qualified).sort()).toEqual(["blue::paint", "red::paint"]);
    expect(index.stats(index.matches("blue::paint")[0]!.id).sites).toBe(2);
    expect(index.stats(index.matches("red::paint")[0]!.id).sites).toBe(1);
  });

  it("does not infer a unique target if a generated overload set exceeds the lookup budget", async () => {
    const imports = Array.from({ length: 33 }, (_, i) => "using namespace ns" + i + ";");
    const file = await parse("generated.cpp", [
      "namespace ns0 { void action() {} }", ...imports, "void f(){ action(); }",
    ].join("\n"));
    expect(file.partial).toBe(true);
    expect(buildProjectIndex([file]).resolve(file.calls[0]!).target).toBeUndefined();
  });

  it("imports are file-local and explicitly typed arguments can supply a namespace", async () => {
    const lib = await parse("lib.cpp", "namespace wire { struct Frame {}; void send(Frame& f) {} }");
    const source = await parse("use.cpp", [
      "void transmit(wire::Frame& frame) { send(frame); }",
      "void untyped() { send(other); }",
      "void transmit2() { wire::Frame f{}; send(f); }",
      "namespace { using namespace wire; }",
      "int main(){ Frame msg{}; send(msg); }",
    ].join("\n"));
    const elsewhere = await parse("else.cpp", "void test(){ send(other); }");
    const index = buildProjectIndex([lib, source, elsewhere]);
    const send = index.matches("wire::send")[0]!;
    expect(index.incoming(send.id).map(c => [c.path, c.line])).toEqual([
      ["use.cpp", 1], ["use.cpp", 3], ["use.cpp", 5],
    ]);
    expect(index.stats(send.id)).toMatchObject({ callers: 3, sites: 3, files: 1 });
    expect(index.resolve(elsewhere.calls[0]!).candidates).toEqual([]);
  });

  it("matches direct and list initialization at the variable token, preserving nested sites and UTF-16 columns", async () => {
    const lib = await parse("socket.cpp", [
      "namespace io { struct Socket { Socket(int x, int y); };",
      "Socket::Socket(int a, int b) {} }",
    ].join("\n"));
    const lines = [
      "using namespace io;",
      "int get(){ return 1; }",
      "void connect(int a, int b){",
      "  /* 😀 */ Socket first(a, 42);",
      "  Socket second(a, b);",
      "  io::Socket third{get(), b};",
      "  Socket fourth(a, {get()});",
      "}",
    ];
    const text = lines.join("\r\n");
    const source = await parse("use.cpp", text);
    const index = buildProjectIndex([lib, structuredClone(source)]);
    const target = index.matches("io::Socket::Socket").find(s => s.definition)!;
    const refs = index.incoming(target.id);
    expect(index.stats(target.id)).toMatchObject({ callers: 1, sites: 4, files: 1 });
    expect(index.outgoing(index.matches("connect")[0]!.id).map(c => c.name))
      .toEqual(["Socket", "Socket", "Socket", "get", "Socket", "get"]);
    for (const [i, name] of ["first", "second", "third", "fourth"].entries()) {
      const call = refs[i]!;
      expect(call).toMatchObject({ name: "Socket", construction: true, arity: 2, calleeStart: text.indexOf(name),
        calleeLine: i + 3, calleeColumn: lines[i + 3]!.indexOf(name), line: i + 4 });
      expect(text.slice(call.calleeStart, call.calleeEnd)).toBe(name);
      expect(index.callAt(source.path, text.indexOf(name))).toBe(call);
      expect(index.siteAt(source.path, call.start, call.end)).toBe(call);
    }
    expect(index.matches("second")).toHaveLength(0);
    expect(index.callAt(source.path, text.lastIndexOf("get()"))?.name).toBe("get");
    expect(buildProjectIndex([source]).calls.size).toBe(2);
  });

  it("does not invent constructors for aggregates, prototypes, aliases, scalars or same-named functions", async () => {
    const file = await parse("ctor.cpp", [
      "struct A { A(int n) {} A(double n) {} }; struct Data { int n; }; using Number = int;",
      "void Data(int n) {}",
      "void f(){ A a(1); A b(); A c(int n); A d(A()); A* p = nullptr;",
      "   int x(1); Number count{3}; struct Data payload{2}; auto last = A(2); }",
    ].join("\n"));
    const index = buildProjectIndex([file]);
    const calls = index.outgoing(index.matches("f")[0]!.id);
    expect(calls.map(c => c.name)).toEqual(["A", "A"]);
    expect(index.resolve(calls[0]!).target).toBeUndefined();
    expect(index.resolve(calls[0]!).candidates).toHaveLength(2);
    expect(index.matches("a")).toHaveLength(0);
    for (const name of ["b", "c", "d"]) expect(index.matches(name)).toHaveLength(1);
  });

  it("extracts named and anonymous C typedefs, callbacks and guarded forward declarations", async () => {
    const file = await parse("packet.h", [
      "// 数据", "typedef struct { int value; } Data;",
      "// 点", "typedef struct Point { int x, y; } Point;",
      "typedef void (*Callback)(int);", "#ifdef EXTRA", "struct Optional;", "#endif", "",
    ].join("\n"), "c");
    const index = buildProjectIndex([file]);
    expect(index.matches("Data")[0]).toMatchObject({ comment: "数据", members: ["int value;"] });
    expect(index.matches("Point")).toHaveLength(1);
    expect(index.matches("Point")[0]).toMatchObject({ comment: "点", members: ["int x, y;"] });
    expect(index.matches("Callback")[0]?.kind).toBe("type");
    expect(index.matches("Optional")[0]).toMatchObject({ kind: "type", definition: false });
  });

  it("preserves UTF-16 spans, zero-based provider positions, comments, member previews and signatures across CRLF", async () => {
    const lines = [
      "namespace api {",
      "// 缓存 😀",
      "class Box { public:",
      "  /** 写入一个值 */",
      "  void save(int n); int count;",
      "}; }",
      "/* 😀 */ void api::Box::save(int value) { /*😀*/ lib::send<int>(value, /*备注*/ 2); }",
    ];
    const text = lines.join("\r\n");
    const file = await parse("目录/盒子.C", text);
    const index = buildProjectIndex([structuredClone(file)]);
    expect(index.matches("api::Box")[0]).toMatchObject({
      definition: true, kind: "type", signature: "class Box", comment: "缓存 😀",
      members: ["void save(int n);", "int count;"],
    });
    expect(index.matches("api::Box::save")).toHaveLength(2);
    expect(index.matches("save")[0]).toMatchObject({ line: 5, comment: "写入一个值", definition: false });
    const fn = index.at(file.path, text.lastIndexOf("save"))!;
    expect(fn).toMatchObject({
      qualified: "api::Box::save", definition: true, signature: "void api::Box::save(int value)",
      identifierStart: text.lastIndexOf("save"), identifierLine: 6, identifierColumn: lines[6]!.indexOf("save"),
    });
    expect(text.slice(fn.identifierStart, fn.identifierEnd)).toBe("save");
    const call = index.outgoing(fn.id)[0]!;
    expect(call).toMatchObject({
      callee: "lib::send<int>", name: "send", line: 7, arity: 2,
      calleeLine: 6, calleeColumn: lines[6]!.indexOf("send"), calleeStart: text.indexOf("send"),
    });
    expect(text.slice(call.calleeStart, call.calleeEnd)).toBe("send");
    expect(text.slice(call.start, call.end)).toBe("lib::send<int>(value, /*备注*/ 2)");
    expect(index.at(file.path, fn.end)).toBeUndefined();
  });

  it("pairs prototype and definition, respects default and variadic arguments, and never counts ambiguous overloads", async () => {
    const file = await parse("lib.cpp", [
      "void run(int x); void run(int id) {} void run(double value) {} void run(int x, int y) {}",
      "void log(int severity, ...); void log(int level, ...) {}",
      "void optional(int x=1); void optional(int value) {}",
      "void f() { run(1); run(1, 2); optional(); log(1, 2, 3); }",
    ].join("\n"));
    const index = buildProjectIndex([file]);
    const [ambiguous, pair, optional, log] = file.calls.map(c => index.resolve(c));
    expect(ambiguous?.target).toBeUndefined();
    expect(ambiguous?.candidates).toHaveLength(2);
    for (const s of ambiguous!.candidates) expect(index.stats(s.id).sites).toBe(0);
    expect(pair?.target?.signature).toBe("void run(int x, int y)");
    expect(optional?.target?.signature).toBe("void optional(int value)");
    expect(log?.target?.name).toBe("log");
    expect(index.stats(index.matches("f")[0]!.id).unresolved).toBe(1);
  });

  it("keeps virtual dispatch, object members, shadowed callbacks and SDK calls unresolved", async () => {
    const file = await parse("virtual.cpp", [
      "class Base { public: virtual void open(); void f() { open(); } }; void Base::open() {}",
      "void cb(int n) {} void send() {}",
      "void g(void (*cb)(int), Base& base) { cb(1); (*cb)(2); base.open(); std::send(); sdk::open(); }",
    ].join("\n"));
    const index = buildProjectIndex([file]);
    expect(file.calls.map(c => c.name)).toEqual(["open", "cb", "cb", "open", "send", "open"]);
    expect(file.calls.every(c => !index.resolve(c).target)).toBe(true);
    expect(index.resolve(file.calls[0]!).candidates.map(s => s.qualified)).toEqual(["Base::open"]);
    expect(index.resolve(file.calls[3]!).candidates.map(s => s.qualified)).toEqual(["Base::open"]);
    expect(index.resolve(file.calls[4]!).candidates).toEqual([]);
    expect(index.matches("cb")).toHaveLength(1);
  });

  it("keeps static symbols file-local, honors namespace qualification, and separates pointers from functions", async () => {
    const a = await parse("src/a.cpp", [
      "namespace api { void work() {} }",
      "static void local() {}",
      "int f(), g(int); int (*ptr)(int); int (*factory())(void);",
      "void call() { local(); api::work(); work(); ptr(1); }",
    ].join("\n"));
    const b = await parse("src/b.cpp", "void other() { local(); ::api::work(); }");
    const index = buildProjectIndex([a, b]);
    expect(a.calls.map(c => index.resolve(c).target?.qualified)).toEqual(["local", "api::work", undefined, undefined]);
    expect(b.calls.map(c => index.resolve(c).target?.qualified)).toEqual([undefined, "api::work"]);
    expect(index.matches("ptr")).toEqual([]);
    for (const name of ["f", "g", "factory"]) {
      expect(index.matches(name)).toHaveLength(1);
      expect(index.at(a.path, index.matches(name)[0]!.identifierStart)?.name).toBe(name);
    }
  });

  it("links split declarations and definitions in the reader sample without treating member guesses as evidence", async () => {
    const files = await Promise.all(["handle.hpp", "handle.cpp", "main.cpp", "store.cpp"].map(name =>
      parse(name, readFileSync(new URL("../../../samples/reader/cpp/" + name, import.meta.url), "utf8"))));
    const index = buildProjectIndex(files);
    const save = index.matches("PacketHandler::save").find(s => s.definition)!;
    expect(save.path).toBe("store.cpp");
    expect(index.incoming(save.id).map(c => c.path)).toEqual(["handle.cpp"]);
    expect(index.stats(index.matches("ReadPacket")[0]!.id).sites).toBe(3);
    const call = files[1]!.calls.find(c => c.name === "handle")!;
    expect(index.resolve(call).target).toBeUndefined();
    expect(index.resolve(call).candidates[0]?.qualified).toBe("PacketHandler::handle");
  });
});

describe("MAP01 · one include and symbol index per root", () => {
  it("resolves exact local includes, rejects duplicate suffixes and preserves cycles as finite edges", async () => {
    const files = await Promise.all([
      parse("src/a.cpp", '#include "base.h"\n#include "../b/base.h"\n#include <base.h>\n#include "lib/unique.h"\n'),
      parse("src/base.h", '#include "a.cpp"\n'),
      parse("b/base.h", "#pragma once\n"),
      parse("includes/lib/unique.h", "#pragma once\n"),
    ]);
    const index = buildProjectIndex(files);
    const resolve = buildIncludeResolver(files.map(f => f.path).reverse());
    expect(files[0]!.includes.map(index.include)).toEqual(["src/base.h", "b/base.h", undefined, "includes/lib/unique.h"]);
    expect(files[0]!.includes.map(index.includeKind)).toEqual(["relative", "relative", undefined, "inferred"]);
    expect(files[0]!.includes.map(resolve)).toEqual(files[0]!.includes.map(index.include));
    expect(index.include(files[1]!.includes[0]!)).toBe("src/a.cpp");
    const inc = files[0]!.includes[0]!;
    for (const specifier of ["/etc/base.h", "../../src/base.h", "C:\\base.h"]) {
      expect(resolve({ ...inc, specifier })).toBeUndefined();
    }
  });

  it("cannot reuse a definition or header from a separate root with an identical source path", async () => {
    const source = '#include "defs.h"\nvoid f(){work();}';
    const a = buildProjectIndex([await parse("src/main.cpp", source), await parse("src/defs.h", "void work() {}")]);
    const b = buildProjectIndex([await parse("src/main.cpp", source)]);
    const fa = a.files.get("src/main.cpp")!;
    const fb = b.files.get("src/main.cpp")!;
    expect(a.resolve(fa.calls[0]!).target?.path).toBe("src/defs.h");
    expect(a.include(fa.includes[0]!)).toBe("src/defs.h");
    expect(b.resolve(fb.calls[0]!).target).toBeUndefined();
    expect(b.include(fb.includes[0]!)).toBeUndefined();
  });
});
