import { beforeAll, describe, expect, it } from "vitest";
import { buildProjectIndex, Engine, languageForPath, parseProjectFile } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });

const parse = (path: string, text: string) => parseProjectFile(engine, path, text, languageForPath(path)!.id);

describe("Cross-language project index", () => {
  it("collects bounded, direct type references without scanning strings, declarations or nested scopes", async () => {
    const file = await parse("refs.cpp", [
      "void prototype(Phantom p);",
      "api::Reply run(const api::Request& req, api::lib::Options* cfg) {",
      '  /* Hidden local; */ const char *label = "StringType";',
      "  std::vector<view::Row> rows; view::Row again; Widget widget(req);",
      "  auto f = [](const Inner& input){ LambdaOnly nested; };",
      "  struct X { Private value; void task(Child c) { ChildOnly local; } };",
      "  struct { Hidden field; } anonymous;",
      "  Unknown::go(req); return {};",
      "}",
      "void other(){ Elsewhere e; }",
    ].join("\r\n"));
    const refs = (name: string) => file.symbols.find(s => s.name === name)?.typeRefs;
    expect(refs("run")).toEqual(["api::Reply", "api::Request", "api::lib::Options", "std::vector", "view::Row", "Widget"]);
    expect(refs("prototype")).toBeUndefined();
    expect(refs("task")).toEqual(["Child", "ChildOnly"]);
    expect(refs("other")).toEqual(["Elsewhere"]);
    expect(file.symbols.find(s => s.name.startsWith("lambda@"))?.typeRefs).toEqual(["Inner", "LambdaOnly"]);
    const many = await parse("limit.cpp", "void demo(){" + Array.from({ length: 100 }, (_, i) => "T" + i + " x" + i + ";").join("") + "}");
    expect(many.symbols[0]?.typeRefs).toHaveLength(32);
    expect(many.symbols[0]?.typeRefs?.at(-1)).toBe("T31");
  });

  it.each([
    ["c", "struct Reply run(const struct Request *in){ Record item; Process(NotAType); }", ["Reply", "Request", "Record"]],
    ["ts", "function run(q: api.Request): api.Reply { const fn = (x: Nested) => x; let r: Record; Process(NotAType); }",
      ["api::Request", "api::Reply", "Record"]],
    ["py", "def run(q: api.Request) -> api.Reply:\n    def child(x: Nested):\n        pass\n    r: Record = Process(NotAType)\n",
      ["api::Request", "api::Reply", "Record"]],
    ["cs", "class A { api.Reply run(api.Request q){ Record r = new Record(); Process(NotAType); } }",
      ["api::Reply", "api::Request", "Record"]],
    ["java", "class A { api.Reply run(api.Request q){ Record r = new Record(); Process(NotAType); } }",
      ["api::Reply", "api::Request", "Record"]],
    ["go", "package p\nfunc run(q api.Request) api.Reply { var r Record; Process(NotAType) }\n",
      ["api::Request", "api::Reply", "Record"]],
    ["rs", "fn run(q:api::Request) -> api::Reply { let r: Record = Process(NotAType); }",
      ["api::Request", "api::Reply", "Record"]],
  ] as const)("uses only explicit %s type positions", async (ext, code, expected) => {
    const file = await parse("app." + ext, code);
    expect(file.symbols.find(s => s.name === "run")?.typeRefs).toEqual(expected);
  });

  it("does not interpret string interpolation, capitalized variables or strings as references", async () => {
    const file = await parse("app.ts", 'function run(Thing: Api){ const s = `${Thing as Hidden}`; const p = "Ghost"; }');
    expect(file.symbols.find(s => s.name === "run")?.typeRefs).toEqual(["Api"]);
  });

  it.each([
    ["py", "def run():\n    work()\n", "def work():\n    pass\n"],
    ["js", "function run(){ work(); }", "function work() {}"],
    ["ts", "function run(){ work(); }", "function work() {}"],
    ["tsx", "function run(){ work(); return <div/>; }", "function work() {}"],
    ["java", "class A {void run(){ work(); }}", "class B {void work(){}}"],
    ["cs", "class A {void run(){ work(); }}", "class B {void work(){}}"],
    ["go", "package p\nfunc run(){ work() }\n", "package p\nfunc work() {}\n"],
    ["rs", "fn run(){ work(); }", "fn work() {}"],
    ["kt", "fun run(){ work() }\n", "fun work() {}\n"],
    ["php", "<?php function run(){ work(); }", "<?php function work() {}"],
    ["rb", "def run()\n work()\nend", "def work()\n nil\nend"],
    ["swift", "func run(){ work() }", "func work() {}"],
    ["scala", "object A {def run() = { work() }}", "object B {def work() = {}}"],
    ["dart", "void run(){ work(); }", "void work() {}"],
    ["lua", "function run() work() end", "function work() end"],
    ["zig", "fn run() void { work(); }", "fn work() void {}"],
  ])("maps %s sites to their caller without counting a spelling match as proof", async (ext, caller, callee) => {
    const file = await parse("app." + ext, caller);
    const impl = await parse("lib." + ext, callee);
    const index = buildProjectIndex([file, impl, await parse("other.cpp", "void work(){}")]);
    const fn = index.matches("run")[0]!;
    expect(fn).toBeDefined();
    const calls = index.outgoing(fn.id);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.calleeStart).toBe(caller.indexOf("work"));
    expect(index.at(file.path, call.calleeStart)?.id).toBe(fn.id);
    expect(index.resolve(call).target).toBeUndefined();
    expect(index.resolve(call).candidates.map(s => s.path)).toEqual([impl.path]);
    expect(index.stats(impl.symbols.find(s => s.name === "work")!.id).sites).toBe(0);
  });

  it("keeps exact offsets for named arrows, nested calls and inferred relative web imports", async () => {
    const code = 'import {work} from "./lib";\r\n/*😀*/ export const run = () => work(work());';
    const file = await parse("src/main.tsx", code);
    const impl = await parse("src/lib.ts", "export function work() {}");
    const index = buildProjectIndex([file, impl]);
    expect(index.include(file.includes[0]!)).toBe("src/lib.ts");
    expect(index.includeKind(file.includes[0]!)).toBe("inferred");
    expect(index.matches("run")[0]?.identifierStart).toBe(code.indexOf("run"));
    expect(file.calls.map(c => code.slice(c.start, c.end))).toEqual(["work(work())", "work()"]);
    expect(index.callAt(file.path, code.lastIndexOf("work"))?.start).toBe(code.lastIndexOf("work"));
    expect(buildProjectIndex([file, impl, await parse("src/lib.js", "")]).include(file.includes[0]!)).toBeUndefined();
  });

  it("links Python relative modules without merging repeated same-line calls", async () => {
    const file = await parse("pkg/ui.py", "from .worker import work\ndef run():\n    work(); work()\n");
    const impl = await parse("pkg/worker.py", "def work():\n    pass\n");
    const index = buildProjectIndex([file, impl]);
    expect(index.include(file.includes[0]!)).toBe("pkg/worker.py");
    expect(file.calls).toHaveLength(2);
    expect(file.calls[0]?.calleeColumn).toBe(4);
    expect(file.calls[1]?.calleeColumn).toBe(12);
  });

  it.each([
    ["py", "from .lib import work as do_work\ndef main():\n    do_work()\n", "def work():\n    pass\n"],
    ["ts", 'import {work as do_work} from "./lib"; function main(){ do_work() }', "export function work() {}"],
  ])("narrows %s named imports to the intended module and handles aliases", async (ext, code, lib) => {
    const file = await parse("pkg/app." + ext, code);
    const impl = await parse("pkg/lib." + ext, lib);
    const other = await parse("pkg/unrelated." + ext, lib);
    const index = buildProjectIndex([file, other, impl]);
    const call = file.calls[0]!;
    expect(index.resolve(call)).toMatchObject({ via: "import", candidates: [{ path: impl.path }] });
    expect(index.resolve(call).target).toBeUndefined();
    expect(buildProjectIndex([file, other]).resolve(call).candidates).toHaveLength(0);
  });

  it("keeps calls within iteration callbacks as separate scopes", async () => {
    const file = await parse("main.ts", "function f(){ xs.map(x => test(x)); }");
    const index = buildProjectIndex([file]);
    const inner = file.calls.find(c => c.name === "test")!;
    expect(inner.caller).not.toBe(index.matches("f")[0]!.id);
    expect(index.symbols.get(inner.caller)?.name).toContain("callback");
  });

  it("retains a file-only entry where no supported callable grammar exists", async () => {
    const file = await parse("app.ex", "defmodule App do\n  def run(), do: work()\nend\n");
    expect(file.calls).toHaveLength(0);
    expect(file.symbols).toHaveLength(0);
    expect(buildProjectIndex([file]).files.has(file.path)).toBe(true);
  });
});
