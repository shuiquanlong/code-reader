import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeWasm } from "../../core/test/wasm";
import { buildProjectIndex, Engine, parseProjectFile, type ProjectFile } from "@tracer/core/engine";
import { AiCache } from "../src/reading/aiCache";
import { diagramError } from "../src/reading/architectureIssues";
import { flowTask, updateCatalog } from "../src/reading/flowCatalog";
import { sectionTask, flowMarkdown, architectureMarkdown, architectureTask, readArchitecture, restoreArchitecture } from "../src/reading/architecture";
import { sourceDigest } from "../src/reading/indexFiles";
import { prompt } from "../src/reading/summary";

const files = Array.from({ length: 40 }, (_, i): ProjectFile => ({
  path: (i < 37 ? "storage" : "server") + "/file" + i + ".ts", language: "typescript",
  calls: [], includes: [], partial: false, symbols: [],
}));
const digests = Object.fromEntries(files.map(f => [f.path, sourceDigest(f.path)]));
const task = architectureTask(buildProjectIndex(files), digests, 0, 700);
const graph = {
  title: "写入请求", summary: "处理请求", nodes: [
    { id: "a", title: "解析", detail: "读取输入", target: "t0" },
    { id: "b", title: "写入", detail: "保存结果", target: "t1" },
  ], edges: [{ from: "a", to: "b", label: "通过" }],
};
const main = {
  title: "全局处理", summary: "从入口到响应", nodes: [
    { id: "entry", title: "接收请求", detail: "读取外部请求", target: "t1" },
    { id: "check", title: "校验参数", detail: "检查请求参数", target: "t0" },
    { id: "commit", title: "写入", detail: "保存结果", target: "t2" },
    { id: "fail", title: "拒绝请求", detail: "返回错误", target: "t3" },
  ], edges: [{ from: "entry", to: "check" }, { from: "check", to: "commit", label: "有效" },
    { from: "check", to: "fail", label: "无效" }],
};
const run = (flow: unknown = graph, n = 1) => readArchitecture(JSON.stringify({
  architecture: graph, mainFlow: main, flows: Array.from({ length: n }, () => flow),
}), task, "fixture");

describe("project architecture", () => {
  it("samples across directories and does not serialize paths or digests", () => {
    expect(task.meta.partial).toBe(true);
    expect(task.meta.sampled).toBeGreaterThan(2);
    expect(task.files[1]).toMatch(/^server\//);
    expect(Buffer.byteLength(task.batch.input)).toBeLessThanOrEqual(700);
    expect(prompt(task.batch, false)).not.toMatch(/storage\/|server\/|[a-f0-9]{64}/);
  });

  it("requires 1 to 5 graphs with reachable steps and real anchors on both generation and restore", () => {
    expect(run(graph, 5).report.diagrams).toHaveLength(6);
    for (const n of [0, 6]) expect(() => run(graph, n)).toThrow();
    for (const edges of [[], [...graph.edges, ...graph.edges], [{ from: "a", to: "a" }], [{ from: "a", to: "c" }]])
      expect(() => run({ ...graph, edges })).toThrow();
    expect(() => run({ ...graph, title: "<script>run()</script>" })).toThrow();
    expect(() => run({ ...graph, nodes: [{ ...graph.nodes[0], target: "t800" }], edges: [] })).toThrow();
    const { data, report, destinations } = run();
    expect(destinations.size).toBe(8);
    expect(report.mainFlow?.graph.nodes.map(n => n.stage)).toEqual(["entry", "branch", "outcome", "outcome"]);
    expect(restoreArchitecture(JSON.parse(JSON.stringify(data))).report).toEqual(report);
    expect(() => restoreArchitecture({ ...data, anchors: {} })).toThrow();
  });

  it("escapes model labels and keeps independently readable Mermaid blocks", () => {
    const { report } = run({ ...graph, nodes: [{ ...graph.nodes[0], title: 'X"] --> Z' }, graph.nodes[1]] });
    const md = architectureMarkdown(report, false);
    expect(md.match(/flowchart TD/g)).toHaveLength(3);
    expect(md).toContain("## 全局主流程 · 全局处理");
    expect(md).toContain('N1{"校验参数"}');
    expect(md).toContain('N1 -->|"无效"| N3');
    expect(md.indexOf("## 全局主流程")).toBeLessThan(md.indexOf("## 业务流程 1"));
    expect(md).not.toContain('X"] --> Z');
    expect(md).toContain("读取输入");
    expect(md).toContain("业务流程 1");
  });

  it("keeps a resolved cross-file main path in a small sample with many unrelated files", async () => {
    const engine = await Engine.create(nodeWasm);
    const entry = await parseProjectFile(engine, "entry.c", "void route(void); int main(void) { route(); return 0; }", "c");
    const service = await parseProjectFile(engine, "service.c", "void save(void) {} void route(void) { save(); }", "c");
    const sample = architectureTask(buildProjectIndex([...files, service, entry]),
      { ...digests, "entry.c": sourceDigest("entry"), "service.c": sourceDigest("service") }, 0, 700);
    const targets: [string, string, string, string, string, string[]][] = JSON.parse(sample.batch.input).targets;
    const main = targets.find(row => row[3] === "main")!;
    const route = targets.find(row => row[3] === "route")!;
    const save = targets.find(row => row[3] === "save")!;
    expect(main[5]).toContain(route[0]);
    expect(route[5]).toContain(save[0]);
    expect(sample.meta.partial).toBe(true);
    expect(prompt(sample.batch, false)).not.toContain('"catalog"');
    expect(prompt(sectionTask(sample, "mainFlow").batch, false)).toContain('"catalog"');
    expect(prompt(sectionTask(sample, "business").batch, false)).toContain('"flows"');
    expect(sample.batch.input).not.toContain("return 0");
  });

  it("reserves room for independent event, worker and shutdown entry points under sampling pressure", async () => {
    const engine = await Engine.create(nodeWasm);
    const source = "void notify(void) {} void onPacket(void) { notify(); } void Shutdown(void) { notify(); } " +
      "void CollectWorker(void) { notify(); } int main(void) { notify(); return 0; }";
    const f = await parseProjectFile(engine, "app.c", source, "c");
    const more = Array.from({ length: 120 }, (_,i) => ({ ...files[0]!, path: "other" + i + "/lib.c" }));
    const hashes = Object.fromEntries([...more, f].map(f => [f.path, sourceDigest(f.path)]));
    const work = architectureTask(buildProjectIndex([...more, f]), hashes, 0, 3200);
    expect(work.meta.partial).toBe(true);
    for (const name of ["main", "onPacket", "Shutdown", "CollectWorker"]) expect(work.batch.input).toContain(name);
  });

  it("uses actual entry and call anchors for separate timelines and rejects ungrounded or disconnected responses", async () => {
    const engine = await Engine.create(nodeWasm);
    const source = "void save(void) {} void route(void) { save(); } int main(void) { route(); return 0; }";
    const file = await parseProjectFile(engine, "run.c", source, "c");
    const index = buildProjectIndex([file]);
    const digests = { "run.c": sourceDigest(source) };
    const task = architectureTask(index, digests, 0, 4800, true);
    const catalog = Array.from({ length: 8 }, (_, i) => ({ title: "流程 " + i, summary: "从入口到保存", targets: ["t0"] }));
    const { data } = readArchitecture(JSON.stringify({ catalog }), task, "model", run().data);
    expect(data.catalog?.items).toHaveLength(8);
    const item = data.catalog!.items[0]!;
    const work = await flowTask(index, digests, 0, item, undefined, async () => { throw Error("unexpected excerpt"); });
    expect(work.batch.input).not.toContain("return 0");
    const reply = { title: "处理请求", summary: "入口分派任务", steps: [
      { target: "t0", title: "入口", detail: "开始处理" },
      { target: "t1", from: "t0", title: "处理", detail: "分派", control: "loop" },
      { target: "t2", from: "t1", title: "写入", detail: "保存", output: "完成" },
      { target: "t0", from: "t1", kind: "return", title: "响应", detail: "结束" },
    ] };
    const view = (raw: unknown) => restoreArchitecture({ ...data,
      catalog: updateCatalog(data.catalog!, item.id, undefined, JSON.stringify(raw), work, "M") });
    const report = view(reply);
    const flow = report.report.catalog!.items[0]!;
    const events = flow.detail!.events;
    expect(events[1]!.to.name).toBe("route");
    const call = report.destinations.get(events[1]!.source!)!;
    expect(source.slice(call.start, call.end)).toBe("route");
    expect(call.start).toBe(source.lastIndexOf("route"));
    expect(events[3]!.source).toBeUndefined();
    expect(flowMarkdown(flow, false)).toContain("-->>");
    expect(architectureMarkdown(report.report, false)).toContain("flow-" + flow.id + ".md");
    expect(view({ ...reply, edges: [] }).report.catalog!.items[0]!.detail!.graph.edges).toHaveLength(3);
    const compact = view({ ...reply, steps: reply.steps.map((s, i) => ({ ...s, output: "", target: s.target.slice(1),
      next: i === 1 ? [3, "4"] : i === 2 ? [] : undefined })) });
    const branch = compact.report.catalog!.items[0]!.detail!.graph;
    expect(branch.nodes[1]!.stage).toBe("branch");
    expect(branch.edges.filter(e => e.from === branch.nodes[1]!.id)).toHaveLength(2);
    expect(branch.edges.some(e => e.from === branch.nodes[2]!.id)).toBe(false);
    const diagnostic = (bad: unknown) => {
      try { view(bad); } catch (err) { return diagramError(err, false); }
    };
    expect(diagnostic({ ...reply, steps: [reply.steps[0], { ...reply.steps[1], target: "t999" }] })).toContain("第 2 项 · 源码编号");
    expect(diagnostic({ ...reply, steps: [{ ...reply.steps[0], detail: "command:fake" }] })).toContain("第 1 项 · detail · 出现受限内容");
    expect(diagnostic({ ...reply, edges: [{ from: 1, to: 3 }] })).toContain("第 2 项 · 有步骤无法从入口到达");
    expect(() => view({ ...reply, edges: [{ from: 1, to: 5 }] })).toThrow();
    expect(() => view({ ...reply, steps: [...reply.steps, { ...reply.steps[0], target: "t999" }] })).toThrow();
    expect(() => view({ ...reply, title: "command:inject" })).toThrow();
    const focused = await flowTask(index, digests, 0, report.data.catalog!.items[0]!, 1, async () => source);
    expect(focused.batch.input).toContain("save();");
    expect(focused.batch.analysis).toBe("flowStep");
    await expect(flowTask(index, digests, 0, report.data.catalog!.items[0]!, 1, async () => "changed")).rejects.toThrow("unsafe");
    const sensitive = source.replace("save();", 'password = "fixture"; save();');
    const revised = buildProjectIndex([await parseProjectFile(engine, "run.c", sensitive, "c")]);
    const fresh = { "run.c": sourceDigest(sensitive) };
    await expect(flowTask(revised, fresh, 0, report.data.catalog!.items[0]!, 1, async () => sensitive)).rejects.toThrow("unsafe");
  });

  it("requires a real, connected AI main flow for new reports and validates its saved anchors", () => {
    const read = (mainFlow: unknown) => readArchitecture(JSON.stringify({ architecture: graph, mainFlow, flows: [graph] }), task, "M");
    for (const item of [undefined, { ...main, edges: main.edges.slice(0, 2) }, { ...main, nodes: [] },
      { ...main, nodes: [...main.nodes, main.nodes[0]] }, { ...main, title: "command:unsafe" },
      { ...main, nodes: [{ ...main.nodes[0], target: "t9999" }], edges: [] }]) expect(() => read(item)).toThrow();
    const { data } = read(main);
    expect(() => restoreArchitecture({ ...data, mainFlow: { ...data.mainFlow, anchors: {} } })).toThrow();
  });

  it("adds a main flow to a legacy report without mixing targets from independent scans", () => {
    const legacy = restoreArchitecture({ ...run().data, mainFlow: undefined });
    expect(legacy.report.mainFlow).toBeUndefined();
    const next = architectureTask(buildProjectIndex(files.slice(5)), digests, 0, 700, true);
    expect(prompt(next.batch, true)).toContain('"scope": "mainFlow"');
    const refreshed = readArchitecture(JSON.stringify({ mainFlow: main, flows: [], architecture: {} }), next, "Other", legacy.data);
    expect(refreshed.report.diagrams).toEqual(legacy.report.diagrams);
    expect(refreshed.report.mainFlow?.model).toBe("Other");
    const old = refreshed.report.diagrams[0]!.graph.nodes[0]!;
    const changed = refreshed.report.mainFlow!.graph.nodes[1]!;
    expect(refreshed.destinations.get(old.id)).toEqual(task.anchors.t0);
    expect(refreshed.destinations.get(changed.id)).toEqual(next.anchors.t0);
    expect(next.anchors.t0).not.toEqual(task.anchors.t0);
    expect(restoreArchitecture(refreshed.data).report).toEqual(refreshed.report);
    expect(architectureMarkdown(refreshed.report, true)).toContain("Global main flow");
  });

  it("isolates projects and respects the configured folder, write order and scoped deletion", async () => {
    const folder = await mkdtemp(join(tmpdir(), "ai-cache-"));
    let base = folder;
    const cache = new AiCache(() => base);
    const name = "architecture-zh-CN.json";
    const root = join(folder, "a"), other = join(folder, "b");
    await Promise.all([cache.write(root, name, 1, "one"), cache.write(root, name, 2, "two"), cache.write(other, name, 3, "three")]);
    const doc = await cache.document(root, "zh-CN");
    expect(await readFile(doc, "utf8")).toBe("two");
    expect(await cache.read(root, name)).toBe(2);
    const original = join(dirname(doc), "notes.md");
    await writeFile(original, "mine");
    base = join(folder, "another");
    expect(await cache.read(root, name)).toBeUndefined();
    base = folder;
    await expect(cache.write(root, "../notes.md", 0)).rejects.toThrow();
    await cache.clear(root);
    expect(await cache.read(root, name)).toBeUndefined();
    expect(await cache.read(other, name)).toBe(3);
    expect(await readFile(original, "utf8")).toBe("mine");
    await expect(cache.document(root, "zh-CN")).rejects.toThrow();
  });
});
