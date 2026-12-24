import { beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, type ControlEdgeMeta, type SummaryPlan } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { contextBriefing, type ContextBundle } from "../src/reading/briefings";
import { contextEvidence } from "../src/reading/contextEvidence";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });

async function parse(body: string) {
  const text = "int run(int& out, bool ready) {\n" + body + "\n}";
  const doc = await createReadingDocument(engine, "demo.cpp", text, "cpp");
  try {
    const flow = doc.build(doc.functions[0]!.key);
    return { plan: flow.functionPlan!(), control: flow.semantic!.control };
  } finally { doc.dispose(); }
}

const bundle: ContextBundle = {
  files: ["private/helper.cpp"], valid: async () => true,
  excerpts: [{ kind: "function", name: "tools::publish", signature: "void publish(int n)", evidence: ["notify(n);"] }],
};

describe("Representative cross-function excerpts", () => {
  it("keeps a late call site, false branch, output and exit without presenting the intervening gap as code", async () => {
    const { plan, control } = await parse([
      "if (ready) return 2;",
      "measure();\n".repeat(30),
      "tools::publish(out);",
      "if (!ready) { prepare(); out = 10; } else { out = -1; }",
      "return out;",
    ].join("\n"));
    const request = contextBriefing(plan, bundle, control);
    const { signature } = request.plan;
    expect(signature).toMatch(/\[\.\.\.\][\s\S]*tools::publish\(out\);/);
    expect(signature).toMatch(/\[#(\d+) L\d+.*\] if \(!ready\)[\s\S]*\| #\1:true\] out = 10;[\s\S]*\| #\1:false\] out = -1;/);
    expect(signature).toMatch(/\| join\] return out;$/);
    expect(request.batch.input).not.toMatch(/helper\.cpp|private/);
    expect(signature.length).toBeLessThanOrEqual(plan.signature.length + 1801);
  });

  it("keeps compile-time alternatives distinct, including nested runtime checks", async () => {
    const { plan, control } = await parse([
      "#ifdef FEATURE",
      "if (ready) out = 5;",
      "#else",
      "out = 7;",
      "#endif",
      "return out;",
    ].join("\n"));
    const text = contextEvidence(plan, control, 1400).join("\n");
    expect(text).toContain("[#1 L2] #ifdef FEATURE");
    expect(text).toContain("[#2 L3 | #1:true] if (ready)");
    expect(text).toContain("[#3 L3 | #2:true] out = 5;");
    expect(text).toContain("[#4 L5 | #1:false] out = 7;");
    expect(text).toContain("[#5 L7 | join] return out;");
  });

  it("retains a common outer guard after an inner merge and selects a whole write from a large merged block", async () => {
    const { plan, control } = await parse([
      "if (ready) {",
      "  if (out < 0) reset(); else prepare();",
      '  const char* banner = "' + "z".repeat(1700) + '";',
      "  out = 42;",
      "}",
      "return out;",
    ].join("\n"));
    expect(plan.targets.some(t => t.spanIndex === 1 && t.code === "out = 42;")).toBe(true);
    const text = contextEvidence(plan, control, 500).join("\n");
    expect(text).toContain("[#1 L2] if (ready)");
    expect(text).toContain("L5 | #1:true | join] out = 42;");
    expect(text).toContain("L7 | join] return out;");
    expect(text).not.toContain("banner");
  });

  it("reserves space for outputs even with more early exits than the row budget", async () => {
    const { plan, control } = await parse([
      "if (!prepare()) return -1;\n".repeat(25),
      "if (ready) out = 1;",
      "return 0;",
    ].join("\n"));
    const text = contextEvidence(plan, control, 1400).join("\n");
    expect(text).toMatch(/if \(ready\)\n\[.*:true\] out = 1;/);
    expect(text).toContain("return -1;");
    expect(text).toContain("guard omitted");
    expect(text).toContain("return 0;");
  });

  it("skips oversized statements and preserves source ordering, without forwarding guard labels or node IDs", () => {
    const plan: SummaryPlan = { complete: true, signature: "int run(int& out)", targets: [
      { nodeId: "end", line: 9, kind: "return", code: "return out;" },
      { nodeId: "large", line: 2, kind: "plain", code: 'log("' + "x".repeat(1400) + '");' },
      { nodeId: "privateGuard", line: 4, kind: "if", code: "if (ok)" },
      { nodeId: "write", line: 5, kind: "plain", code: "out = get();" },
      { nodeId: "write", spanIndex: 0, line: 5, kind: "plain", code: "out = get();" },
    ] };
    const control: ControlEdgeMeta[] = [
      { edgeId: "privateId", from: "privateGuard", to: "write", kind: "true", guardText: "hidden label" },
    ];
    const text = contextEvidence(plan, control, 110).join("\n");
    expect(text).toBe("[...]\n[#2 L4] if (ok)\n[#3 L5 | #2:true] out = get();\n[#4 L9] return out;");
    expect(text.length).toBeLessThanOrEqual(110);
    const partial = contextEvidence({ ...plan, targets: plan.targets.filter(t => t.line >= 5) }, control, 100);
    expect(partial[0]).toContain("guard omitted");
    expect(partial.join("\n")).not.toContain("if (ok)");
  });

  it("never silently cuts a signature or an oversized conditional write", async () => {
    const { plan, control } = await parse("if (ready) out = assign(" + "1,".repeat(200) + "0);\nreturn out;");
    const text = contextEvidence(plan, control, 100).join("\n");
    expect(text).not.toContain("assign");
    expect(text).toContain("[...]");
    expect(text).toContain("return out;");
    const long = { ...bundle.excerpts[0]!, signature: "n".repeat(1501) };
    expect(() => contextBriefing(plan, { ...bundle, excerpts: [long] })).toThrow("size");
  });
});
