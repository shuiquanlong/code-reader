import type { Diagram, DiagramEdge } from "../schema/diagram";

export type BusinessStage = { id: string; members: string[] };

/** Contract only linear, unconditional chains on one displayed page. Every
 * boundary edge keeps its original id, guard and direction. Never accept
 * graph structure, coordinates or source offsets from a model. */
export function businessStages(diagram: Diagram) {
  const order = new Map(diagram.nodes.map((n, i) => [n.id, i]));
  const outgoing = new Map<string, DiagramEdge[]>(), incoming = new Map<string, number>();
  for (const edge of diagram.edges) {
    if (!order.has(edge.fromNode) || !order.has(edge.toNode)) throw new Error("Dangling flow edge");
    const list = outgoing.get(edge.fromNode) ?? [];
    list.push(edge);
    outgoing.set(edge.fromNode, list);
    incoming.set(edge.toNode, (incoming.get(edge.toNode) ?? 0) + 1);
  }
  const stages: BusinessStage[] = [];
  const owner = new Map<string, string>();
  const interior = new Set<string>();
  const simple = (id: string) => {
    const node = diagram.nodes[order.get(id) ?? -1];
    return node && !id.startsWith("page-") && (node.kind === "layer" || node.kind === "note") && !node.subtitle;
  };
  for (const n of diagram.nodes) {
    if (owner.has(n.id)) continue;
    const stage = { id: n.id, members: [n.id] };
    stages.push(stage);
    owner.set(n.id, n.id);
    let at = n.id;
    while (simple(at) && stage.members.length < 6) {
      const queue = outgoing.get(at);
      const edge = queue?.[0];
      if (!edge || queue?.length !== 1 || edge.label || edge.style === "dashed" || !simple(edge.toNode) ||
          incoming.get(edge.toNode) !== 1 || owner.has(edge.toNode) ||
          order.get(edge.toNode) !== (order.get(at) ?? -2) + 1) break;
      at = edge.toNode;
      interior.add(edge.id);
      owner.set(at, n.id);
      stage.members.push(at);
    }
  }
  const edges = diagram.edges.filter(e => !interior.has(e.id)).map(e =>
    ({ ...e, fromNode: owner.get(e.fromNode) ?? e.fromNode, toNode: owner.get(e.toNode) ?? e.toNode }));
  return { stages, edges, owner, interior };
}
