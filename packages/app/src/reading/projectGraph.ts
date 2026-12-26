import { layoutFlow, type DiagramNode, type ProjectGraph, type ProjectEdge, type ProjectNode } from "@tracer/core";
import { MarkerType, type Edge, type Node, type Viewport } from "@xyflow/react";

export type GraphNode = Node<{ item: ProjectNode; current: boolean }>;
export type GraphEdge = Edge<{ item: ProjectEdge }>;

/** Keep project IDs opaque. Use only the graph sent for this root, never infer new relationships by name. */
export function projectLayout(graph: ProjectGraph, vertical = false, annotated = false, compact = false) {
  const boxes = graph.nodes.map<DiagramNode & { item: ProjectNode }>(item => ({
    id: item.id, type: "text", x: 0, y: 0, width: item.stage ? compact ? 188 : 224 : vertical ? 184 : 212,
    height: item.stage && Array.from(item.label).length > (compact ? 11 : 13) ? 98 : annotated ? 116 : 76, item,
  }));
  const byId = new Map(boxes.map(box => [box.id, box]));
  const connected = graph.edges.flatMap(item => {
    const from = byId.get(item.from), to = byId.get(item.to);
    return from && to ? [{ item, from, to }] : [];
  });
  // Back edges are drawn but don't push a recursive function onto an extra rank.
  const ranks = connected.filter(e => !e.item.recursive)
    .map(({ item }) => ({ id: item.id, fromNode: item.from, toNode: item.to }));
  layoutFlow(boxes, ranks, { direction: vertical ? "TB" : "LR", nodeGap: vertical ? 16 : 46,
    rankGap: compact ? 68 : annotated ? vertical ? 106 : 160 : vertical ? 86 : 124 });
  const nodes = boxes.map<GraphNode>(({ x, y, width, height, item }) => ({
    id: item.id, position: { x, y }, width, height, type: "project",
    data: { item, current: graph.current === item.id },
  }));
  const edges = connected.map<GraphEdge>(({ item, from, to }) => {
    const loop = from.id === to.id;
    const reverse = vertical ? from.y > to.y : from.x > to.x;
    const parallel = vertical ? from.y === to.y : from.x === to.x;
    const back = vertical ? "right" : "top";
    const forward = vertical ? "bottom" : "right";
    const arrival = vertical ? "top" : "left";
    return {
      id: item.id, type: "project", data: { item }, source: item.from, target: item.to,
      sourceHandle: "s-" + (loop ? "right" : reverse ? back : forward),
      targetHandle: "t-" + (loop ? "top" : reverse ? back : parallel ? forward : arrival),
      markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15, color: "var(--muted)" },
    };
  });
  return { boxes, byId, nodes, edges };
}

type Layout = ReturnType<typeof projectLayout>;

/** Keep the selected card at the same screen position through expand/collapse, even when Dagre reorders ranks. */
export function anchorProject(before: Layout, after: Layout, viewport: Viewport, selected?: string, current?: string) {
  for (const id of [selected, current]) {
    if (!id) continue;
    const old = before.byId.get(id), next = after.byId.get(id);
    if (!old || !next) continue;
    if (old.x === next.x && old.y === next.y) break;
    return {
      x: viewport.x + (old.x - next.x) * viewport.zoom,
      y: viewport.y + (old.y - next.y) * viewport.zoom, zoom: viewport.zoom,
    };
  }
  return viewport;
}

export function projectSelection(graph: ProjectGraph, selected: string | null) {
  const node = graph.nodes.find(item => "node/" + item.id === selected);
  const edge = graph.edges.find(item => "edge/" + item.id === selected);
  return { node, edge };
}
