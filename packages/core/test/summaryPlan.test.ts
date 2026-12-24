import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, type ReadingDocument } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
const openDocs: ReadingDocument[] = [];
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
afterEach(() => {
  for (const doc of openDocs.splice(0)) doc.dispose();
});

async function open(text: string, language = "cpp") {
  const doc = await createReadingDocument(engine, "C:/private/LOCAL_PATH.cpp", text, language);
  openDocs.push(doc);
  const fn = doc.functions[0]!;
  const flow = doc.build(fn.key);
  return { doc, fn, flow, plan: (page = 0) => flow.summaryPlan!(page) };
}

describe("A05 / B01 · allowlisted local C/C++ summary inputs", () => {
  it("extracts exact approved spans, never file or hover metadata, and retains the negated condition", async () => {
    const text = [
      "/// NEVER_SEND_DOC 🚀", "void save(int);", "/// OUTER_COMMENT", "bool handle(int /* SIG_NOTE */ p) {",
      "\tif (!valid(/* GUARD_NOTE */ p)) return false;", "  save(p); // AFTER", "  return true;", "}", "int OTHER_FILE_SYMBOL;",
    ].join("\r\n");
    const { flow, plan } = await open(text);
    expect(flow.sources[0]?.summary).toContain("OUTER_COMMENT");
    expect(flow.sources.flatMap(s => s.calls).at(-1)?.summary).toContain("NEVER_SEND_DOC");
    const result = plan();
    expect(result.complete).toBe(true);
    expect(result.signature).toMatch(/^bool handle\(int\s+p\)$/);
    expect(result.targets.map(t => [t.kind, t.line])).toEqual([["if", 5], ["return", 5], ["plain", 6], ["return", 7]]);
    expect(result.targets[0]?.code).toMatch(/^if \(!valid\(\s*p\)\)$/);
    expect(JSON.stringify(result)).not.toMatch(/LOCAL_PATH|OUTER_COMMENT|NEVER_SEND|SIG_NOTE|GUARD_NOTE|AFTER|OTHER_FILE_SYMBOL/);
    expect(plan()).toEqual(result);
  });

  it("B06 maps a merged block and each subrow separately while standalone calls remain separate", async () => {
    const { plan } = await open("int f(){ int x = 0; /* DO_NOT_SEND */ int y = 1; decode(x); save(y); return x; }", "c");
    expect(plan().targets).toEqual([
      { nodeId: "n2", kind: "plain", line: 1, code: "int x = 0;\nint y = 1;" },
      { nodeId: "n2", spanIndex: 0, kind: "plain", line: 1, code: "int x = 0;" },
      { nodeId: "n2", spanIndex: 1, kind: "plain", line: 1, code: "int y = 1;" },
      { nodeId: "n3", kind: "plain", line: 1, code: "decode(x);" },
      { nodeId: "n4", kind: "plain", line: 1, code: "save(y);" },
      { nodeId: "n5", kind: "return", line: 1, code: "return x;" },
    ]);
  });

  it("isolates the first page from an overlapping for update, comments, a lambda and other functions", async () => {
    const text = `void f() {
      for (int i = init(); /* HIDDEN_COMMENT */ test(i); OTHER_PAGE_UPDATE(i)) {
        auto g = [i]() { return NESTED_LAMBDA(i); };
        ${"work();".repeat(125)}
        OTHER_PAGE_BODY();
      }
    }
    void unrelated(){ OTHER_FUNCTION(); }`;
    const { doc, flow, plan } = await open(text);
    expect(flow.pages?.count).toBe(2);
    const first = plan(0);
    const second = plan(1);
    expect(doc.layoutCount).toBe(0);
    expect(first.complete || second.complete).toBe(false);
    expect(first.targets.find(t => t.kind === "for")?.code).toBe("test(i)");
    expect(JSON.stringify(first)).not.toMatch(/OTHER_PAGE|NESTED_LAMBDA|HIDDEN_COMMENT|OTHER_FUNCTION/);
    expect(second.targets.find(t => t.kind === "for-update")?.code).toBe("OTHER_PAGE_UPDATE(i)");
    expect(JSON.stringify(second)).not.toMatch(/init\(|test\(|HIDDEN_COMMENT|NESTED_LAMBDA|OTHER_FUNCTION/);
  });

  it("isolates a previous-page initializer from the next-page loop head even on one line", async () => {
    const { plan } = await open(`void f(){ ${"pre();".repeat(98)} for(int x=INIT_MARKER();test(x);update(x)){${"work();".repeat(30)}} }`);
    expect(plan(0).targets.at(-1)?.code).toBe("int x=INIT_MARKER();");
    expect(plan(1).targets[0]?.code).toBe("test(x)");
    expect(JSON.stringify(plan(1))).not.toContain("INIT_MARKER");
  });

  it("assigns a range expression and a C++20 initializer to distinct targets, including their internal comments", async () => {
    const { plan } = await open("void f(){ for(auto n=seed(/*A_NOTE*/); const auto& x : collection(n/*B_NOTE*/)) work(x); }");
    const result = plan();
    expect(result.targets.map(t => t.kind)).toEqual(["for-init", "for-init", "range-for", "plain"]);
    expect(result.targets[2]?.code).toBe("const auto& x");
    expect(JSON.stringify(result)).not.toMatch(/A_NOTE|B_NOTE/);
    expect(result.targets.filter(t => t.code.includes("collection"))).toHaveLength(1);
    expect(result.complete).toBe(true);
  });

  it("does not recover an unreachable update through the header display range", async () => {
    const { plan } = await open("void f(){for(int i=0; ok(i); OMIT_UPDATE()) { return; } }");
    expect(plan().complete).toBe(false);
    expect(JSON.stringify(plan())).not.toContain("OMIT_UPDATE");
  });

  it("B07 isolates same-line lambdas and never promotes a partial outer graph to a whole-function summary", async () => {
    const text = "int run(){ auto a=[](int x){ return first(x); }; auto b=[](long y){return second(y);}; return a(1); }";
    const { doc, plan } = await open(text);
    expect(plan().complete).toBe(false);
    expect(JSON.stringify(plan())).not.toMatch(/first|second/);
    const a = doc.build(doc.functionAt(text.indexOf("first"))!.key);
    const b = doc.build(doc.functionAt(text.indexOf("second"))!.key);
    expect(a.sources[0]?.summary).toContain("Lambda · L1–1\n[](int x)");
    expect(b.sources[0]?.summary).toContain("Lambda · L1–1\n[](long y)");
    expect(a.summaryPlan!(0).signature).toBe("[](int x)");
    expect(b.summaryPlan!(0).signature).toBe("[](long y)");
    expect(JSON.stringify(a.summaryPlan!(0))).not.toMatch(/second|run/);
    expect(JSON.stringify(b.summaryPlan!(0))).not.toMatch(/first|run/);
  });

  it("uses syntax for comments and preserves string contents", async () => {
    const { plan } = await open('void f(){ log("a/* marker */b", "https://example.test"); /* hidden */ next(/**/); }');
    const result = plan();
    expect(result.targets[0]?.code).toContain("a/* marker */b");
    expect(result.targets[0]?.code).toContain("https://example.test");
    expect(JSON.stringify(result)).not.toMatch(/hidden|\/\*\*\//);
  });

  it("excludes opaque directive arguments that hide a function body or inline comment", async () => {
    const text = "void f(){\n#define L [](){ return BODY_MARKER(); }\n#undef X // SECRET_NOTE\nwork();\n}";
    const { plan } = await open(text);
    expect(plan().complete).toBe(false);
    expect(JSON.stringify(plan())).not.toMatch(/BODY_MARKER|SECRET_NOTE/);
    expect(plan().targets.map(t => t.code)).toContain("work();");
  });

  it("only offers plans for a live whole-function view with an explicit supported editor language", async () => {
    const { doc, fn, plan } = await open("void f(){ a(); b(); }", "c");
    expect(doc.build(fn.key, { start: fn.start, end: fn.end }).summaryPlan).toBeUndefined();
    const script = await open("function f(){ return 1; }", "javascript");
    expect(script.plan().targets.map(t => t.code)).toEqual(["return 1;"]);
    expect(script.doc.build(script.fn.key, { start: 0, end: script.fn.end }).summaryPlan).toBeUndefined();
    expect((await open("void f(){ a(); }", "plaintext")).flow.summaryPlan).toBeUndefined();
    for (const index of [-1, 0.1, 1, NaN]) expect(() => plan(index)).toThrow();
    doc.dispose();
    expect(() => plan()).toThrow();
  });

  it("rejects unsafe main fragments or signatures without returning sensitive text in an error", async () => {
    const literals = ['"/home/private/file"', '"C:/private/file"', '"C:\\\\private\\\\file"', '"\\\\\\\\server\\\\share"',
      '"192.168.0.1"', '"-----BEGIN PRIVATE KEY-----"', '"Bearer FAKE_VALUE"'];
    const sources = literals.map(token => `void f(){ send(${token}); }`);
    sources.push('void f(const char* password="EXAMPLE"){ work(); }', 'void f(){ const char *api_key = "EXAMPLE"; }');
    for (const source of sources) expect((await open(source)).plan).toThrow(/^Invalid or unsafe summary source$/);
  });

  it("does not accept stale spans or a damaged syntax tree", async () => {
    const { flow, plan } = await open("void f(){ ok(); }");
    flow.sources[1]!.spans[0]!.text = "another();";
    expect(plan).toThrow();
    expect((await open("void f(){ if (x && ) hit(); }")).plan).toThrow();
  });

  it("omits dead code and suppresses a whole-function claim even on one page", async () => {
    const { plan } = await open("int f(){ return ok(); omitted(); }");
    expect(plan().complete).toBe(false);
    expect(plan().targets.map(t => t.code)).toEqual(["return ok();"]);
  });

  it.each(["c", "cpp"])("matches nested compile guards, alternatives and exact boundaries in %s", async language => {
    const { plan } = await open([
      "void f(){", "#ifndef PLATFORM", "  install();", "#elif defined(SECOND)", "#if EXTRA",
      "  enable();", "#else // PRIVATE_NOTE", "  disable();", "#endif", "#else", "  other();", "#endif", "}",
    ].join("\n"), language);
    const p = plan();
    expect(p.complete).toBe(true);
    expect(p.targets.filter(t => t.kind === "preproc").map(t => t.code)).toEqual([
      "#ifndef PLATFORM", "#elif defined(SECOND)", "#if EXTRA",
    ]);
    expect(p.boundaries).toEqual([{ line: 7, directive: "#else" }, { line: 9, directive: "#endif" },
      { line: 10, directive: "#else" }, { line: 12, directive: "#endif" }]);
    expect(JSON.stringify(p)).not.toContain("PRIVATE_NOTE");
  });

  it.each([0, 1])("omits only the inactive branch under literal #if %i", async value => {
    const disabled = "for(int i=0;i<3;i++) DISABLED_MARKER();";
    const live = "active();";
    const text = ["void f(){", "#if " + value, value ? live : disabled, "#else",
      value ? disabled : live, "#endif", "after();", "}"].join("\n");
    const plan = (await open(text)).plan();
    expect(plan.complete).toBe(true);
    expect(plan.targets.map(t => t.code)).toEqual(["#if " + value, live, "after();"]);
    expect(JSON.stringify(plan)).not.toContain("DISABLED_MARKER");
  });

  it("does not use guards to mask omitted code, unsafe literals or damaged syntax", async () => {
    const partial = (await open("void f(){\n#ifdef FLAG\nauto x=[](){ hidden(); };\n#endif\nnext();\n}")).plan();
    expect(partial.complete).toBe(false);
    expect(JSON.stringify(partial)).not.toContain("hidden");
    expect((await open('void f(){\n#ifdef FLAG\nsend("/etc/dummy");\n#endif\n}')).plan).toThrow();
  });

  it("builds the complete plan independently of any one section and without extra layout", async () => {
    const { flow, doc, plan } = await open("void f(){\n#ifdef FLAG\n" + "check();\n".repeat(128) + "#endif\n}");
    const layouts = doc.layoutCount;
    expect(plan(0).complete).toBe(false);
    expect(plan(1).complete).toBe(false);
    expect(flow.functionPlan!()).toMatchObject({ complete: true, boundaries: [{ line: 131, directive: "#endif" }] });
    expect(flow.functionPlan!().targets).toHaveLength(129);
    expect(doc.layoutCount).toBe(layouts);
    doc.dispose();
    expect(() => flow.functionPlan!()).toThrow();
  });

  it("B02 separates target counts from page size, even around batch thresholds", async () => {
    for (const count of [16, 17, 64, 65, 118, 119]) {
      const { plan, flow } = await open(`void f(){ ${"work();".repeat(count)} }`);
      const first = plan();
      expect(flow.pages?.count).toBe(count <= 118 ? 1 : 2);
      expect(first.complete).toBe(count <= 118);
      const targets = first.targets.concat(flow.pages?.count === 2 ? plan(1).targets : []);
      expect(targets).toHaveLength(count);
      expect(targets.every(t => t.code === "work();")).toBe(true);
    }
  });
});
