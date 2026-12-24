import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, type ProjectFile } from "@tracer/core/engine";
import { AiCache } from "../src/reading/aiCache";
import { architectureMarkdown, architectureTask, readArchitecture, restoreArchitecture } from "../src/reading/architecture";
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
const run = (flow: unknown = graph, n = 1) => readArchitecture(JSON.stringify({
  architecture: graph, flows: Array.from({ length: n }, () => flow),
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
    expect(destinations.size).toBe(4);
    expect(restoreArchitecture(JSON.parse(JSON.stringify(data))).report).toEqual(report);
    expect(() => restoreArchitecture({ ...data, anchors: {} })).toThrow();
  });

  it("escapes model labels and keeps independently readable Mermaid blocks", () => {
    const { report } = run({ ...graph, nodes: [{ ...graph.nodes[0], title: 'X"] --> Z' }, graph.nodes[1]] });
    const md = architectureMarkdown(report, false);
    expect(md.match(/flowchart TD/g)).toHaveLength(2);
    expect(md).not.toContain('X"] --> Z');
    expect(md).toContain("读取输入");
    expect(md).toContain("业务流程 1");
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
