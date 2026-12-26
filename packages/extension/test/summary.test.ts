import { beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, type SummaryPlan } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { batches, decode, decodeModel, overviewBatch, prompt, screenPlan } from "../src/reading/summary";

function example(count: number): SummaryPlan {
  return {
    signature: "void f(int n)", complete: true,
    targets: Array.from({ length: count }, (_, i) => ({
      nodeId: "internal-" + i, kind: "plain", line: i + 2, code: "step(" + i + ");",
    })),
  };
}
const indices = (plan: SummaryPlan) => plan.targets.map((_, i) => i);
const invalid = expect.objectContaining({ reason: "invalid" });

describe("Copilot request boundaries", () => {
  it.each([
    { count: 16, sizes: [16] },
    { count: 17, sizes: [16, 1] },
    { count: 64, sizes: [16, 16, 16, 16] },
    { count: 65, sizes: [16, 16, 16, 16] },
  ])("limits one confirmation for $count targets", ({ count, sizes }) => {
    const plan = example(count);
    const todo = indices(plan);
    const first = batches(plan, todo);
    expect(first.map(b => b.indices.length)).toEqual(sizes);
    expect(first.flatMap(b => b.indices)).toEqual(todo.slice(0, 64));
    expect(first.every(b => b.whole === (count <= 16))).toBe(true);
    if (count > 64) {
      expect(first.map(b => prompt(b, false)).join("\n")).not.toContain("step(64);");
      const next = batches(plan, todo.slice(64));
      expect(next).toHaveLength(1);
      expect(next[0]).toMatchObject({ whole: false, indices: [64] });
      expect(next[0]!.input).toContain("step(64);");
      expect(next[0]!.input).not.toContain("step(63);");
    }
  });

  it("schedules all automatic batches once, still respecting both count and byte limits", () => {
    const plan = example(130);
    const groups = batches(plan, indices(plan), 6000, "automatic");
    expect(groups.map(b => b.indices.length)).toEqual([...Array(8).fill(16), 2]);
    expect(groups.flatMap(b => b.indices)).toEqual(indices(plan));
    const bytes = Buffer.byteLength(batches(plan, [129])[0]!.input);
    const tiny = batches(plan, [121, 122, 123, 124, 125, 126], bytes, "automatic");
    expect(tiny.map(b => b.indices)).toEqual([[121], [122], [123], [124], [125], [126]]);
    plan.targets[126]!.code = "x".repeat(bytes);
    expect(() => batches(plan, [121, 126], bytes, "automatic")).toThrow(expect.objectContaining({ reason: "size" }));
  });

  it.each([[0, 0], [0, 2], [-1, 0], [0, 1.5]])("refuses invalid local indices %s and %s", (a, b) => {
    expect(() => batches(example(2), [a, b])).toThrow(invalid);
  });

  it("splits by UTF-8 bytes, never clipping a row or claiming full context", () => {
    const plan = example(2);
    for (const target of plan.targets) target.code = 'show("中文");';
    const bytes = Buffer.byteLength(batches(plan, [0])[0]!.input);
    const split = batches(plan, [0, 1], bytes);
    expect(split.map(b => b.indices)).toEqual([[0], [1]]);
    for (const batch of split) {
      expect(batch.whole).toBe(false);
      expect(Buffer.byteLength(batch.input)).toBe(bytes);
      expect(JSON.parse(batch.input).targets[0].code).toBe('show("中文");');
    }
    expect(() => batches(plan, [0], bytes - 1)).toThrow(expect.objectContaining({ reason: "size" }));
  });

  it("projects only the authorized fields for a retry, including the original row index", () => {
    const plan = example(3);
    Object.assign(plan.targets[1]!, { spanIndex: 2, summary: "HOVER_MARKER", path: "FILE_MARKER" });
    const [retry] = batches(plan, [1]);
    expect(JSON.parse(retry!.input)).toEqual({
      scope: "fragments", signature: plan.signature,
      targets: [{ target: "t1", kind: "plain", line: 3, row: 3, code: "step(1);" }],
    });
    for (const en of [false, true]) {
      const message = prompt(retry!, en);
      expect(message.endsWith(retry!.input)).toBe(true);
      expect(message).not.toMatch(/internal-|HOVER_MARKER|FILE_MARKER|step\([02]\)/);
    }
  });

  it.each([
    'password = "fixture";', 'api_key = "fixture";', 'open("/private/demo.cpp");',
    'open("C:\\private\\demo.cpp");', 'open("\\\\server\\share\\demo.cpp");',
    'connect("192.0.2.20");', 'open("https://example.invalid/test");',
  ])("rejects sensitive content in a signature or target without echoing it: case %#", code => {
    const plan = example(2);
    plan.targets[1]!.code = code;
    const unsafe = expect.objectContaining({ reason: "unsafe", message: "unsafe" });
    expect(() => screenPlan(plan)).toThrow(unsafe);
    expect(() => screenPlan({ ...example(1), signature: code })).toThrow(unsafe);
  });
});

describe("Copilot reply validation", () => {
  const plan = example(3);
  const [whole] = batches(plan, [0, 1, 2]);
  const read = (reply: unknown) => decode(JSON.stringify(reply), plan, whole!, "entry", false);

  it("requests usage guidance only for the whole function and accepts safe examples", () => {
    expect(prompt(whole!, false)).toContain("preconditions");
    expect(prompt(batches(plan, [1])[0]!, false)).not.toContain("preconditions");
    const guide = { brief: "检查参数", usage: "处理前先检查输入", preconditions: "准备好输入", example: "check(n)" };
    expect(read({ items: [], function: guide })[0]?.detail).toBe("使用场景 · 处理前先检查输入\n调用前提 · 准备好输入\n调用示例 · check(n)");
    for (const key of ["usage", "preconditions", "example"]) {
      expect(() => read({ items: [], function: { ...guide, [key]: "<script>bad</script>" } })).toThrow(invalid);
    }
  });

  it("maps by target ID, tolerates missing results and keeps the entry independent of the row count", () => {
    const result = read({
      items: [{ target: "t2", brief: "最后一步" }, { target: "t0", brief: "第一步" }],
      function: { brief: "调用三个步骤", parameters: "参数 n", returns: "无返回值", effects: "调用 step" },
    });
    expect(result).toEqual([
      { nodeId: "internal-2", brief: "最后一步" }, { nodeId: "internal-0", brief: "第一步" },
      { nodeId: "entry", brief: "调用三个步骤", detail: "参数 · 参数 n\n返回 · 无返回值\n副作用 · 调用 step" },
    ]);
  });

  it("refuses function conclusions with missing entry, incomplete graph, or partial batch", () => {
    const text = JSON.stringify({ function: { brief: "Whole" }, items: [] });
    const incomplete = batches({ ...plan, complete: false }, indices(plan))[0]!;
    const partial = batches(plan, [0])[0]!;
    expect(() => decode(text, plan, whole!, undefined, true)).toThrow(invalid);
    for (const batch of [incomplete, partial]) {
      expect(batch.whole).toBe(false);
      expect(() => decode(text, plan, batch, "entry", true)).toThrow(invalid);
    }
  });

  it("rejects a known ID outside this batch and refuses duplicate IDs or broken JSON", () => {
    const item = { target: "t1", brief: "Second" };
    const retry = batches(plan, [2])[0]!;
    expect(() => decode(JSON.stringify({ items: [item] }), plan, retry, "entry", true)).toThrow(invalid);
    expect(() => read({ items: [item, item] })).toThrow(invalid);
    expect(() => read({ items: [{ ...item, target: "unknown" }] })).toThrow(invalid);
    expect(() => decode('{"items":[', plan, whole!, "entry", true)).toThrow(invalid);
    expect(() => read({ items: [item], edges: [] })).toThrow(invalid);
    expect(() => read({ items: [{ ...item, nodeId: "entry" }] })).toThrow(invalid);
  });

  it.each(["<script>x</script>", "command:example", "javascript:noop", "https://example.invalid",
    "/private/demo.cpp", "C:\\private\\demo.cpp", "line\nbreak", "bad\u202etext", " ", "字".repeat(321)])(
    "rejects invalid text in node and entry details: case %#", detail => {
      expect(() => read({ items: [{ target: "t0", brief: "Text", detail }] })).toThrow(invalid);
      expect(() => read({ items: [], function: { brief: "Text", effects: detail } })).toThrow(invalid);
    },
  );

  it("enforces Unicode brief and detail limits", () => {
    const item = { target: "t0", brief: "𠮷".repeat(48), detail: "字".repeat(320) };
    expect(read({ items: [item] })[0]?.brief).toBe(item.brief);
    expect(() => read({ items: [{ ...item, brief: item.brief + "a" }] })).toThrow(invalid);
  });
});

describe("Function guide synthesis", () => {
  const plan = example(22);
  const rows = plan.targets.map((target, i) => ({ nodeId: target.nodeId, brief: "说明" + i,
    detail: "DETAIL_MARKER", origin: "PROVIDER_MARKER" }));

  it("keeps exact row identity and source order without forwarding statement bodies, providers or details", () => {
    const merged = example(3);
    Object.assign(merged.targets[1]!, { nodeId: "internal-0", spanIndex: 0 });
    Object.assign(merged.targets[2]!, { nodeId: "internal-0", spanIndex: 1 });
    const batch = overviewBatch(merged, [
      { ...rows[0]!, spanIndex: 1, brief: "最后" }, rows[0]!, { ...rows[0]!, spanIndex: 0, brief: "中间" },
    ]);
    expect(JSON.parse(batch.input).rows.map((row: string[]) => row[2])).toEqual(["说明0", "中间", "最后"]);
    expect(prompt(batch, false)).not.toMatch(/step\(|DETAIL_MARKER|PROVIDER_MARKER|internal-/);
    expect(prompt(batch, true)).toContain("English");
    expect(prompt(batch, false)).toContain("Simplified Chinese");
  });

  it("refuses partial or unsafe input, missing rows and oversize requests without truncating evidence", () => {
    expect(() => overviewBatch({ ...plan, complete: false }, rows)).toThrow(invalid);
    expect(() => overviewBatch(plan, rows.slice(1))).toThrow(invalid);
    expect(() => overviewBatch(plan, [{ ...rows[0]!, brief: "command:bad" }, ...rows.slice(1)])).toThrow(invalid);
    expect(() => overviewBatch(plan, rows, 100)).toThrow(expect.objectContaining({ reason: "size" }));
  });

  it("requires a detailed guide and refuses row replacements and unsafe content in the final response", () => {
    const batch = overviewBatch(plan, rows);
    const read = (fn: unknown, items?: unknown[]) =>
      decodeModel(JSON.stringify({ function: fn, items }), plan, batch, "entry", true);
    const guide = { brief: "Purpose", usage: "Usage text", steps: "Steps text" };
    expect(read(guide).items).toEqual([{ nodeId: "entry", brief: "Purpose", detail: "Usage · Usage text\nFlow · Steps text" }]);
    expect(read(guide, [{ target: "t0", brief: "replace" }])).toEqual(read(guide));
    expect(read({ ...guide, steps: "command:bad" }).guideProblem).toMatchObject({ fields: ["steps"], issue: "restricted" });
    expect(read({ ...guide, example: "<script>x</script>" }).guideProblem).toMatchObject({ fields: ["example"], issue: "restricted" });
    expect(read({ brief: "Only" }).guideProblem?.fields).toEqual(["usage", "steps"]);
    const conditional: SummaryPlan = { ...plan, boundaries: [{ line: 10, directive: "#endif" }] };
    expect(decodeModel(JSON.stringify({ function: guide }), conditional, batch, "entry", true).guideProblem?.fields).toEqual(["conditions"]);
  });

  it("allows longer CJK steps within the existing wire budget and rejects oversize or unsafe steps", () => {
    const task = overviewBatch(plan, rows);
    const read = (steps: string, usage = "读取配置") =>
      decodeModel(JSON.stringify({ brief: "解析配置", usage, steps }), plan, task, "entry", false);
    expect(read("步".repeat(640)).guideProblem).toBeUndefined();
    expect(read("𠮷".repeat(320)).guideProblem).toBeUndefined();
    for (const steps of ["步".repeat(641), "𠮷".repeat(321)]) {
      expect(read(steps).guideProblem).toMatchObject({ fields: ["steps"], issue: "length" });
    }
    expect(read("步".repeat(400) + "command:bad").guideProblem?.issue).toBe("restricted");
    expect(read("处理", "字".repeat(321)).guideProblem?.fields).toEqual(["usage"]);
    expect(prompt({ ...task, correction: { issue: "length", fields: ["steps"] } }, false)).toContain("120 个汉字");
  });
});

describe("Automatic model replies", () => {
  const plan = { ...example(8), complete: false };
  const batch = batches(plan, indices(plan))[0]!;
  const rows = indices(plan).map(i => ({ target: "t" + i, brief: "执行步骤" }));
  const read = (value: unknown) => decodeModel(JSON.stringify(value), plan, batch, "entry", false);

  it("keeps all eight explanations with C++ templates and blank optional fields", () => {
    const details = ["std::unordered_set<std::string>", "std::vector<int>", "std::vector<std::vector<int>>",
      "json_data: 输入", null, " ", "两个\n步骤", "std::array<uint8_t, 4>"];
    const result = read({ items: rows.map((row, i) => ({ ...row, detail: details[i] })), function: null });
    expect(result.failed).toEqual([]);
    expect(result.items.map(i => i.detail)).toEqual([...details.slice(0, 4), undefined, undefined, "两个 步骤", details[7]]);
  });

  it("accepts C++ integer casts, template calls and qualified identifiers without treating them as tags or URLs", () => {
    const details = ["将结果 static_cast<unsigned>(value)", "value.get<unsigned int>()", "std::numeric_limits<unsigned long long>::max()",
      "static_cast<signed char>(x)", "std::vector< long long >", "v.get<std::uint64_t>()", "Data::Unsigned", "File::read()"];
    const result = read({ items: rows.map((row, i) => ({ ...row, detail: details[i] })) });
    expect(result.failed).toEqual([]);
    expect(result.items.map(item => item.detail)).toEqual(details);
  });

  it.each([["<img src=x>", "markup"], ["command:bad", "link"], ["private\u202e", "control"], ["/private/name", "sensitive"]])(
    "reports the category without returning rejected content: case %#", (brief, restriction) => {
      const values = rows.map((row, i) => i ? row : { ...row, brief });
      const result = read({ items: values });
      expect(result).toMatchObject({ failed: [0], issue: "restricted", restriction });
      expect(JSON.stringify(result)).not.toContain(brief);
    },
  );

  it.each(["<script>bad</script>", "std::vector<script>", "get<unsigned><script>x</script>", "value.get<unsigned onclick=bad>()",
    "static_cast<unsigned>(x) command:unsafe", "value.get<unsigned>() https://example.invalid", "std::vector<int><img src=x>", "command:foo",
    "data:text/plain,foo", "file:/bad", "https://example.invalid", "bad\u202e", "字".repeat(321), ["bad"]])(
    "drops only the invalid row without echoing its content, case %#", detail => {
      const input = { items: rows.map((row, i) => i === 3 ? { ...row, detail } : row) };
      const result = read(input);
      const issue = Array.isArray(detail) ? "field" : detail.length > 320 ? "length" : "restricted";
      expect(result).toMatchObject({ failed: [3], issue });
      expect(result.items).toHaveLength(7);
      expect(result.items.some(item => item.nodeId === "internal-3")).toBe(false);
      expect(() => decode(JSON.stringify(input), plan, batch, "entry", false)).toThrow(invalid);
    },
  );

  it("refuses both duplicate values, unrelated IDs, extra fields and missing targets", () => {
    const result = read({ items: [rows[7], rows[0], { ...rows[0], brief: "替代值" }, { ...rows[3], nodeId: "entry" },
      { target: "t99", brief: "越界" }, rows[5]] });
    expect(result.items.map(i => i.nodeId)).toEqual(["internal-5", "internal-7"]);
    expect(result).toMatchObject({ issue: "target", failed: [0, 1, 2, 3, 4, 6] });
    expect(read({ items: rows.slice(1) })).toMatchObject({ issue: "omitted", failed: [0] });
  });

  it("keeps verified rows independent of a fragment-only or invalid function guide", () => {
    const fn = { brief: "调用函数", returns: null, usage: "" };
    const raw = { items: rows, function: fn };
    expect(read(raw)).toMatchObject({ issue: "guide", failed: [] });
    expect(read(raw).items).toHaveLength(8);
    const whole = { ...batch, whole: true };
    const full = { ...plan, complete: true };
    const parse = (guide: unknown) => decodeModel(JSON.stringify({ items: rows, function: guide }), full, whole, "entry", false);
    expect(parse(fn).items.at(-1)).toMatchObject({ nodeId: "entry", brief: "调用函数" });
    const unsafe = parse({ ...fn, usage: "command:bad" });
    expect(unsafe.items).toHaveLength(9);
    expect(unsafe.guideProblem?.fields).toContain("usage");
    expect(JSON.stringify(unsafe)).not.toContain("command:bad");
  });

  it("normalizes bounded arrays and common aliases without trusting extra metadata or guessed IDs", () => {
    const results = rows.map(r => ({ id: r.target, summary: r.brief, explanation: "补充" }));
    for (const raw of [results, { results }, { summaries: results }, { items: results, extra: "command:bad" }]) {
      const result = read(raw);
      expect(result.failed).toEqual([]);
      expect(result.items[4]).toMatchObject({ nodeId: "internal-4", detail: "补充" });
      expect(JSON.stringify(result)).not.toContain("command:bad");
      expect(() => decode(JSON.stringify(raw), plan, batch, "entry", false)).toThrow(invalid);
    }
    expect(read([{ ...results[0], target: "t1" }, ...results.slice(1)]).failed).toEqual([0]);
    expect(read([{ brief: "猜位置" }, ...results.slice(1)]).failed).toEqual([0]);
  });

  it("accepts guide variants but drops extra rows, unknown keys and potentially executable fields", () => {
    const full = { ...plan, complete: true };
    const task = overviewBatch(full, full.targets.map(t => ({ nodeId: t.nodeId, brief: "说明" })));
    const fn = { purpose: "用途", usage: "调用", flow: "主要流程", params: "参数", sideEffects: "副作用", other: "command:bad" };
    for (const raw of [fn, { guide: fn }, { functionGuide: fn, items: rows }, { function: fn, info: "ignore", items: null }]) {
      const result = decodeModel(JSON.stringify(raw), full, task, "entry", false);
      expect(result.items).toHaveLength(1);
      expect(result.guideProblem).toBeUndefined();
      expect(result.items[0]).toMatchObject({ nodeId: "entry", brief: "用途" });
      expect(result.items[0]?.detail).toContain("参数 · 参数");
      expect(JSON.stringify(result)).not.toContain("command:bad");
    }
    expect(prompt(task, false)).not.toContain('"items"');
    expect(() => decodeModel(JSON.stringify(fn), plan, task, "entry", false)).toThrow(invalid);
  });

  it("accepts one fenced answer, refuses ambiguous, malformed or unbounded envelopes", () => {
    const json = JSON.stringify({ items: rows });
    const block = "```json\n" + json + "\n```";
    const parse = (raw: string) => decodeModel(raw, plan, batch, "entry", false);
    expect(parse("以下是结果\n" + block).items).toHaveLength(8);
    for (const raw of [json + json, json.slice(0, -1), block + block, json + block, "  "]) {
      expect(() => parse(raw)).toThrow(invalid);
    }
    for (const value of [{ items: [...rows, ...rows, rows[0]] }, { items: rows, results: rows }, null, []]) {
      expect(() => read(value)).toThrow(expect.objectContaining({ issue: "schema" }));
    }
  });
});

describe("Copilot payload from real C/C++ source ranges", () => {
  let engine: Engine;
  beforeAll(async () => { engine = await Engine.create(nodeWasm); });

  it("keeps the update of a cross-page for, comments and a nested lambda out of the first page", async () => {
    const body = Array.from({ length: 128 }, (_, i) => "visit(" + i + ");").join("\n");
    const code = [
      "void scan(int count) {",
      "  for (int i = 0; i /* COMMENT_MARKER */ < count; i = NEXT_PAGE(i)) {",
      "    schedule([] { NESTED_MARKER(); });", body, "  }", "}",
      "void other() { OTHER_FUNCTION_MARKER(); }",
    ].join("\n");
    const doc = await createReadingDocument(engine, "FILE_MARKER.cpp", code, "cpp");
    try {
      const flow = doc.build(doc.functionAt(code.indexOf("scan"))!.key);
      expect(flow.pages?.count).toBe(2);
      // The visible header really does contain the page-2 update.
      expect(flow.pages!.get(0).sources.some(s => s.spans.some(row => row.text.includes("NEXT_PAGE")))).toBe(true);
      const messages = [0, 1].map(page => {
        const plan = flow.summaryPlan!(page);
        expect(plan.complete).toBe(false);
        screenPlan(plan);
        const messages: string[] = [];
        for (let pending = indices(plan); pending.length;) {
          const group = batches(plan, pending);
          const used = group.flatMap(b => b.indices);
          expect(used.length).toBeGreaterThan(0);
          expect(used).toEqual(pending.slice(0, used.length));
          pending = pending.slice(used.length);
          for (const batch of group) messages.push(prompt(batch, false));
        }
        return messages.join("\n");
      });
      expect(messages[0]).toMatch(/i\s*< count/);
      expect(messages[0]).toContain("visit(0);");
      expect(messages[0]).not.toContain("NEXT_PAGE");
      expect(messages[0]).not.toContain("visit(127);");
      expect(messages[1]).toContain("NEXT_PAGE(i)");
      expect(messages[1]).toContain("visit(127);");
      expect(messages[1]).not.toContain("visit(0);");
      expect(messages.join("")).not.toMatch(/COMMENT_MARKER|NESTED_MARKER|OTHER_FUNCTION_MARKER|FILE_MARKER/);
    } finally {
      doc.dispose();
    }
  });

  it("addresses a merged C block and its two same-line statements separately", async () => {
    const doc = await createReadingDocument(engine, "test.c", "void f(void) { int a = 1; int b = 2; }", "c");
    try {
      const plan = doc.build(doc.functions[0]!.key).summaryPlan!(0);
      expect(plan.complete).toBe(true);
      expect(plan.targets.map(t => t.spanIndex)).toEqual([undefined, 0, 1]);
      const batch = batches(plan, indices(plan))[0]!;
      const items = [{ target: "t2", brief: "第二行" }, { target: "t0", brief: "整块" }];
      const result = decode(JSON.stringify({ items }), plan, batch, "entry", false);
      expect(result[0]).toMatchObject({ nodeId: plan.targets[0]!.nodeId, spanIndex: 1 });
      expect(result[1]?.spanIndex).toBeUndefined();
    } finally {
      doc.dispose();
    }
  });
});
