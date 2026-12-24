import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, focusAt, languageById, languageForPath, LANGUAGES, readingCapabilities,
  Walkthrough, type ReadingDocument } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
const opened: ReadingDocument[] = [];
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
afterEach(() => { for (const doc of opened.splice(0)) doc.dispose(); });

async function open(code: string, language: string, file = "src/example", en = false) {
  const doc = await createReadingDocument(engine, file, code, language, en);
  opened.push(doc);
  return doc;
}

const fixtures: Record<string, string> = {
  python: "def score(n):\n    if n < 0:\n        return reject(n)\n    while n > 0:\n        n -= 1\n    return n\n",
  javascript: "function score(n) {if (n < 0) return reject(n); while (n > 0) { n--; } return n;}",
  typescript: "function score(n: number) {if (n < 0) return reject(n); while (n > 0) { n--; } return n;}",
  tsx: "function score(n: number) {if (n < 0) return reject(n); while (n > 0) { n--; } return <span>{n}</span>;}",
  java: "class Grade { int score(int n) {if (n < 0) return reject(n); while (n > 0) { n--; } return n;} }",
  csharp: "class Grade { int score(int n) {if (n < 0) return reject(n); while (n > 0) { n--; } return n;} }",
  go: "package grade\nfunc score(n int) int { if n < 0 {return reject(n)}; for n > 0 { n-- }; return n }",
  rust: "fn score(mut n: i32) -> i32 { if n < 0 { return reject(n); } while n > 0 { n -= 1; } return n; }",
  kotlin: "fun score(x: Int): Int {\n var n = x\n if (n < 0) return reject(n)\n while (n > 0) { n-- }\n return n\n}",
  php: "<?php function score($n) {if ($n < 0) return reject($n); while ($n > 0) { $n--; } return $n;}",
  ruby: "def score(n)\n  if n < 0\n    return reject(n)\n  end\n  while n > 0\n    n -= 1\n  end\n  return n\nend",
  swift: "func score(_ x: Int) -> Int {\n var n = x\n if n < 0 { return reject(n) }\n while n > 0 { n -= 1 }\n return n\n}",
  scala: "object Grade {\n def score(x: Int): Int = {\n var n = x\n if (n < 0) reject(n)\n while (n > 0) { n -= 1 }\n n\n }\n}",
  dart: "int score(int n) {if (n < 0) return reject(n); while (n > 0) { n--; } return n;}",
  lua: "function score(n)\n if n < 0 then return reject(n) end\n while n > 0 do n = n - 1 end\n return n\nend",
  zig: "fn score(x:i32) i32 {var n = x; if (n < 0) return reject(n); while (n > 0) {n -= 1;} return n;}",
};

describe("LANG01 · portable reading through the real packaged grammars", () => {
  it("uses grammar IDs and VS Code aliases without guessing unsupported languages", () => {
    expect(LANGUAGES.filter(l => ["B", "C"].includes(readingCapabilities(l.id).tier)).map(l => l.id).sort())
      .toEqual(Object.keys(fixtures).sort());
    expect(languageById("typescriptreact")?.id).toBe("tsx");
    expect(languageById("javascriptreact")?.id).toBe("javascript");
    expect(languageById("c_sharp")?.id).toBe("csharp");
    expect(languageForPath("A.C")?.id).toBe("cpp");
    expect(languageForPath("A.c")?.id).toBe("c");
    expect(readingCapabilities("plaintext")).toMatchObject({ tier: "D", flow: false, walkthrough: false });
  });

  it.each(Object.entries(fixtures))("%s maps the exact call, exposes a local guide, branches and walks a loop", async (language, code) => {
    const spec = languageById(language)!;
    const doc = await open(code, language, "src/score" + spec.extensions[0]);
    const fn = doc.functionAt(code.indexOf("reject"))!;
    expect(fn.name).toBe("score");
    const flow = doc.build(fn.key);
    expect(flow.warning).toBeUndefined();
    const sem = flow.semantic!;
    expect(doc.build(fn.key)).toBe(flow);
    expect(doc.layoutCount).toBe(1);
    expect(doc.hover?.(code.indexOf("score"))).toContain("score");
    expect(flow.sources[0]!.summary).toContain("函数定义");
    expect(flow.sources[0]!.usage?.signature).toContain("score");
    expect(flow.sources[0]!.usage?.parameters.length).toBeGreaterThan(0);
    expect(flow.sources.slice(1).some(s => s.summary || s.usage)).toBe(false);
    const hit = focusAt(flow.sources, code.indexOf("reject"));
    expect(hit?.callId).toBeTruthy();
    const site = flow.sources.flatMap(s => s.calls).find(c => c.callId === hit!.callId)!;
    expect(code.slice(site.start, site.end)).toMatch(/^reject\(\$?n\)$/);
    for (const span of flow.sources.flatMap(s => s.spans)) expect(code.slice(span.start, span.end)).toBe(span.text);
    const choice = focusAt(flow.sources, code.indexOf("if "))!;
    expect(sem.steps[choice.nodeId]?.kind).toBe("if");
    const player = new Walkthrough(sem, "zh-CN");
    const decision = player.dispatch({ type: "start", nodeId: choice.nodeId })!;
    expect(decision.choices.map(c => c.label)).toEqual(["成立", "不成立"]);
    expect(player.dispatch({ type: "choose", edgeId: decision.choices[0]!.edgeId })?.nodeId).toBe(hit!.nodeId);
    expect(player.dispatch({ type: "back" })?.nodeId).toBe(decision.nodeId);
    const loop = player.dispatch({ type: "choose", edgeId: decision.choices[1]!.edgeId })!;
    expect(sem.steps[loop.nodeId]?.loopId).toBe(loop.nodeId);
    expect(loop.choices).toHaveLength(2);
    player.dispatch({ type: "choose", edgeId: loop.choices[0]!.edgeId });
    expect(player.dispatch({ type: "next" })).toMatchObject({ nodeId: loop.nodeId, loopCount: 1 });
    const exit = player.dispatch({ type: "choose", edgeId: loop.choices[1]!.edgeId })!;
    expect(sem.steps[exit.nodeId]!.kind).toBe(language === "scala" ? "plain" : "return");
    const plan = flow.functionPlan!();
    expect(plan.signature).toContain("score");
    expect(plan.targets.some(t => t.code.includes("reject"))).toBe(true);
    expect(plan).toEqual(flow.summaryPlan!(0));
    expect(sem.control.every(e => sem.steps[e.from] && sem.steps[e.to])).toBe(true);
  });

  it("returns a file-only document for Elixir, never a fabricated graph or AI target", async () => {
    const doc = await open("defmodule Sample do\n def read(), do: :ok\nend", "elixir");
    expect(doc.functions).toEqual([]);
    expect(doc.functionAt(15)).toBeUndefined();
    expect(() => doc.build("fake")).toThrow("暂不支持");
    expect(readingCapabilities("elixir").flow).toBe(false);
  });

  it("uses assignment anchors and preserves separate nested callback ownership", async () => {
    const text = "const total = (xs: number[]) => {\r\n  const note = '😀';\r\n  xs.map(x => nested(x));\r\n  return report(xs);\r\n};";
    const doc = await open(text, "typescriptreact", "score.tsx");
    const outer = doc.functionAt(text.indexOf("total"))!;
    const inner = doc.functionAt(text.indexOf("nested"))!;
    expect(outer.name).toBe("total");
    expect(inner.key).not.toBe(outer.key);
    const flow = doc.build(outer.key);
    expect(focusAt(flow.sources, text.indexOf("total"))?.nodeId).toBe(flow.sources[0]!.nodeId);
    expect(focusAt(flow.sources, text.indexOf("report"))?.callId).toBeTruthy();
    expect(doc.build(inner.key).sources.flatMap(s => s.calls)).toHaveLength(1);
    expect(JSON.stringify(flow.functionPlan!())).not.toContain("nested");
    expect(flow.functionPlan!().complete).toBe(false);
  });

  it("distinguishes Python loop-else exhaustion from break, supports elif and skips a function docstring", async () => {
    const code = [
      "def emit(xs):", "    \"\"\"Local docs only\"\"\"", "    for n in xs:", "        if n == 1:", "            break",
      "        elif n == 2:", "            continue", "        else:", "            send(n)", "    else:",
      "        finished()", "    return 0",
    ].join("\n");
    const doc = await open(code, "python");
    const flow = doc.build(doc.functions[0]!.key);
    const id = (part: string) => focusAt(flow.sources, code.indexOf(part))!.nodeId;
    const edge = (part: string, kind: string) => flow.semantic!.control.find(e => e.from === id(part) && e.kind === kind);
    expect(edge("if n == 1", "false")?.to).toBe(id("elif n"));
    expect(edge("for n", "false")?.to).toBe(id("finished"));
    expect(edge("break", "break")?.to).toBe(id("return"));
    expect(edge("continue", "continue")).toBeDefined();
    expect(JSON.stringify(flow.functionPlan!())).not.toContain("Local docs");
  });

  it("isolates an explicit language from an extension fallback and rejects stale, sensitive or partial export scopes", async () => {
    const code = "function f() { /* host-only */ return <span>ok</span>; }";
    const local = await open(code, "plaintext", "f.tsx");
    expect(local.build(local.functions[0]!.key).summaryPlan).toBeUndefined();
    const active = await open(code, "typescriptreact", "f.tsx");
    const flow = active.build(active.functions[0]!.key);
    expect(flow.functionPlan!().targets[0]?.code).toBe("return <span>ok</span>;");
    expect(active.build(active.functions[0]!.key, { start: 0, end: code.length }).summaryPlan).toBeUndefined();
    active.dispose();
    expect(() => flow.functionPlan!()).toThrow();
    const secret = await open("def get():\n  token = f'not-for-export'\n  return token", "python");
    expect(() => secret.build(secret.functions[0]!.key).functionPlan!()).toThrow("unsafe");
    const path = await open('function open() { return <span title="/outside/file">ok</span>; }', "typescriptreact");
    expect(() => path.build(path.functions[0]!.key).functionPlan!()).toThrow("unsafe");
  });

  it("keeps 120 visible nodes, page focus and a distinct whole-function plan", async () => {
    const code = "function collect() {\n" + Array.from({ length: 128 }, (_, i) => "  emit(" + i + ");").join("\n") + "\n}";
    const doc = await open(code, "javascriptreact", "collect.jsx", true);
    const flow = doc.build(doc.functions[0]!.key);
    const id = focusAt(flow.sources, code.indexOf("emit(116)"))!.nodeId;
    expect(flow.pages!.pageFor(id)).toBe(1);
    expect(flow.pages!.get(1).sources.some(s => s.nodeId === id)).toBe(true);
    expect(flow.diagram.nodes.length).toBeLessThanOrEqual(120);
    expect(flow.functionPlan!().targets.length).toBe(128);
    expect(flow.summaryPlan!(0).complete).toBe(false);
    expect(flow.sources[0]!.summary).toContain("Definition");
  });

  it.each(["typescriptreact", "javascriptreact", "c_sharp", "python"])(
    "%s displays only the requested statement and never exports the selection", async language => {
      const python = language === "python";
      const code = python ? "def run():\n    before()\n    selected()\n    after()\n"
        : language === "c_sharp" ? "class Demo { void run(){ before(); selected(); after(); } }"
        : "function run(){ before(); selected(); after(); }";
      const doc = await open(code, language);
      const start = code.indexOf("selected");
      const fn = doc.functionAt(start)!;
      const flow = doc.build(fn.key, { start, end: start + "selected()".length });
      expect(flow.functionPlan).toBeUndefined();
      expect(flow.summaryPlan).toBeUndefined();
      expect(focusAt(flow.sources, start)?.callId).toBeTruthy();
      expect(focusAt(flow.sources, code.indexOf("after"))).toBeNull();
      expect(focusAt(flow.sources, code.indexOf("before"))).toBeNull();
      expect(flow.semantic!.control.some(e => e.kind === "leave-selection")).toBe(true);
      expect(doc.build(fn.key).functionPlan!().targets).toHaveLength(3);
    });

  it("distinguishes incomplete semantic coverage from a normal page boundary", async () => {
    const code = "def consume():\n" + "    emit()\n".repeat(5_025);
    const doc = await open(code, "python");
    const flow = doc.build(doc.functions[0]!.key);
    expect(flow.truncated).toBe(true);
    expect(flow.warning).toContain("上限");
    expect(flow.pages!.get(0).page?.truncated).toBe(true);
    expect(flow.semantic!.diagram.nodes.length).toBeLessThanOrEqual(5_000);
    expect(focusAt(flow.sources, code.lastIndexOf("emit"))).toBeNull();
    expect(flow.summaryPlan!(0).complete).toBe(false);
    expect(flow.functionPlan!().complete).toBe(false);
  }, 15_000);

  it("does not step through a Java exception handler as if its target were known", async () => {
    const code = "class Guard { int run(){ try { return check(); } catch (Exception e) { return 0; } } }";
    const doc = await open(code, "java");
    const flow = doc.build(doc.functions[0]!.key);
    const walk = new Walkthrough(flow.semantic!, "zh-CN");
    walk.dispatch({ type: "start" });
    expect(walk.dispatch({ type: "next" })!.status).toBe("stopped");
    expect(flow.warning).toContain("尚未验证");
    expect(flow.functionPlan!().complete).toBe(false);
  });
});
