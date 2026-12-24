import { describe, expect, it } from "vitest";
import { businessStages } from "../src/graph/businessStages";
import type { Diagram, DiagramEdge, DiagramNode } from "../src/schema/diagram";

function node(id: string, kind: DiagramNode["kind"] = "layer", subtitle?: string): DiagramNode {
  return { id, kind, subtitle, type: "text", x: 0, y: 0, width: 180, height: 64 };
}
function edge(fromNode: string, toNode: string, label?: string): DiagramEdge {
  return { id: fromNode + "-" + toNode, fromNode, toNode, label };
}
const graph = (nodes: DiagramNode[], edges: DiagramEdge[]): Diagram => ({ version: 1, title: "dispatch", nodes, edges });

describe("business stage boundaries", () => {
  it("contracts linear runs in source order and preserves a guarded loop with a shared exit", () => {
    const original = graph([
      node("test", "decision"), node("load"), node("check", "note"), node("keep", "decision"),
      node("use"), node("advance"), node("done"), node("end", "end"),
    ], [
      edge("test", "load", "available"), edge("test", "done", "empty"),
      edge("load", "check"), edge("check", "keep"), edge("keep", "use", "yes"),
      edge("keep", "done", "no"), edge("use", "advance"), edge("advance", "test", "again"), edge("done", "end"),
    ]);
    const before = structuredClone(original);
    const { owner, interior, stages, edges } = businessStages(original);
    expect(stages.map(s => s.members)).toEqual([["test"], ["load", "check"], ["keep"], ["use", "advance"], ["done"], ["end"]]);
    expect([...owner.keys()]).toEqual(original.nodes.map(n => n.id));
    expect(interior).toEqual(new Set(["load-check", "use-advance"]));
    expect(edges).toEqual([
      edge("test", "load", "available"), edge("test", "done", "empty"),
      { ...edge("check", "keep"), fromNode: "load" }, edge("keep", "use", "yes"),
      edge("keep", "done", "no"), { ...edge("advance", "test", "again"), fromNode: "use" }, edge("done", "end"),
    ]);
    expect(original).toEqual(before);
  });

  it("keeps the jump to the next page even when the last statement and the page card are adjacent", () => {
    const graphNodes = [node("prepare"), node("send"), node("page-1", "note")];
    const jump = { ...edge("send", "page-1"), style: "dashed" as const };
    const result = businessStages(graph(graphNodes, [edge("prepare", "send"), jump]));
    expect(result.stages.map(s => s.id)).toEqual(["prepare", "page-1"]);
    expect(result.edges).toEqual([{ ...jump, fromNode: "prepare" }]);
    expect(result.owner.get("page-1")).toBe("page-1");
  });

  it("honors each independent boundary, including unlabelled forks and joins", () => {
    const original = graph([
      node("start", "start"), node("a"), node("b"), node("c"), node("d", "note", "loop update"),
      node("fork"), node("first"), node("join"), node("page-2", "note"),
    ], [
      edge("start", "a"), { ...edge("a", "b"), style: "dashed" }, edge("b", "c", "valid"),
      edge("c", "d"), edge("d", "fork"), edge("fork", "first"), edge("fork", "join"),
      edge("first", "join"), edge("join", "page-2"),
    ]);
    const { stages, edges } = businessStages(original);
    expect(stages.map(s => s.members)).toEqual(original.nodes.map(n => [n.id]));
    expect(edges).toEqual(original.edges);
  });

  it("limits a run to six nodes without dropping the connector or a backward edge", () => {
    const nodes = Array.from({ length: 8 }, (_, i) => node(String(i)));
    const result = businessStages(graph(nodes, nodes.map((n, i) => edge(n.id, String((i + 1) % nodes.length)))));
    expect(result.stages.map(s => s.members.length)).toEqual([6, 2]);
    expect(result.edges).toEqual([
      { ...edge("5", "6"), fromNode: "0" }, { ...edge("7", "0"), fromNode: "6" },
    ]);
  });

  it("rejects dangling endpoints before creating an overview", () => {
    expect(() => businessStages(graph([node("a")], [edge("a", "missing")]))).toThrow(/dangling/i);
    expect(() => businessStages(graph([node("a")], [edge("missing", "a")]))).toThrow(/dangling/i);
  });
});
