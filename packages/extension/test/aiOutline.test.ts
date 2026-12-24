import { describe, expect, it } from "vitest";
import { outlineTask, readOutline } from "../src/reading/aiOutline";
import { prompt } from "../src/reading/summary";

const plan = { signature: "int save(int n)", complete: true, targets: Array.from({ length: 80 }, (_, i) => ({
  nodeId: "local-" + i, kind: "plain", code: "step(" + i + ");", line: i + 1,
})) };
const task = outlineTask(plan, []);
const nodes = [
  { id: "a", title: "准备数据", detail: "读取并统一格式", target: "t0", last: "t35" },
  { id: "b", title: "验证内容", kind: "decision", target: "t36", last: "t70" },
  { id: "c", title: "写入结果", kind: "outcome", target: "t71", last: "t79" },
];
const edges = [{ from: "a", to: "b" }, { from: "b", to: "c", label: "有效" }, { from: "b", to: "a", label: "重读" }];
const read = (value: unknown) => readOutline(JSON.stringify(value), task, "model");
describe("AI function graph", () => {
  it("allows empty optional fields without inventing a range, detail or label", () => {
    const graph = read({ nodes: [{ ...nodes[0], last: null, detail: " " }, nodes[1]],
      edges: [{ ...edges[0], label: null }] });
    expect(graph.nodes[0]?.members).toEqual(["local-0"]);
    expect(graph.nodes[0]?.detail).toBeUndefined();
    expect(graph.edges[0]?.label).toBeUndefined();
    expect(() => outlineTask({ ...plan, targets: [] }, [])).toThrow("emptyOutline");
  });

  it("sends ungrouped evidence and displays only model-defined steps, decisions and cycles", () => {
    const message = prompt(task.batch, false);
    expect(message).toContain("3-5");
    expect(message).not.toMatch(/local-|fixed stage/);
    expect(JSON.parse(task.batch.input).targets).toHaveLength(80);
    const graph = read({ nodes, edges });
    expect(graph.nodes.map(n => n.title)).toEqual(nodes.map(n => n.title));
    expect(graph.nodes[0]?.members).toHaveLength(36);
    expect(graph.edges).toEqual([{ from: "ai-0", to: "ai-1" }, { from: "ai-1", to: "ai-2", label: "有效" },
      { from: "ai-1", to: "ai-0", label: "重读" }]);
    const one = read({ nodes: [{ ...nodes[0], nodeId: "untrusted", line: 123, x: 55, url: "command:ignored" }], edges: [] });
    expect(one.nodes[0]).toMatchObject({ line: 1, nodeId: "local-0", id: "ai-0" });
    expect(JSON.stringify(one)).not.toMatch(/untrusted|command:ignored/);
    expect(one.edges).toEqual([]);
  });

  it("does not repeat grouped statements, and only maps anchors to their approved rows", () => {
    const row = { nodeId: "group", kind: "plain", line: 13 };
    const partial = outlineTask({ ...plan, complete: false, targets: [
      { ...row, code: "aggregate" }, { ...row, spanIndex: 0, code: "init();" },
      { ...row, line: 14, spanIndex: 1, code: "work();" },
    ] }, []);
    expect(partial.batch.input).not.toContain("aggregate");
    const graph = readOutline('{"nodes":[{"id":"s","title":"处理","target":"t1"}],"edges":[]}', partial, "m");
    expect(graph.partial).toBe(true);
    expect(graph.nodes[0]).toMatchObject({ nodeId: "group", spanIndex: 1, line: 14 });
    expect(() => outlineTask({ ...plan, signature: 'password="private"' }, [])).toThrow("unsafe");
    expect(() => outlineTask({ ...plan, targets: [{ ...row, code: "a".repeat(48001) }] }, [])).toThrow("size");
  });

  it.each([
    { nodes, edges: [] },
    { nodes, edges: [...edges, { from: "a", to: "missing" }] },
    { nodes, edges: [...edges, edges[0]] },
    { nodes, edges: [...edges, { from: "b", to: "b" }] },
    { nodes: [nodes[0], nodes[0]], edges: [] },
    { nodes: Array.from({ length: 7 }, (_, i) => ({ ...nodes[0], id: String(i) })), edges: [] },
    { nodes: [{ ...nodes[0], target: "t80" }], edges: [] },
    { nodes: [{ ...nodes[1], last: "t0" }], edges: [] },
    { nodes: [{ ...nodes[0], title: "<script>bad</script>" }], edges: [] },
    { nodes: [{ ...nodes[0], detail: "command:bad" }], edges: [] },
    { nodes, edges: [{ from: "a", to: "b", label: "https://bad" }, edges[1]] },
    { items: [{ target: "t0", brief: "旧格式" }] },
  ])("rejects malformed or unsafe graphs without a local replacement, case %#", raw => {
    expect(() => read(raw)).toThrow(expect.objectContaining({ issue: "outline" }));
  });
});
