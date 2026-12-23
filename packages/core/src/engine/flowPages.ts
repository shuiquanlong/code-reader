import { layoutFlow } from "../layout/flowLayout";
import type { ReadingSnapshot } from "../protocol/reading";
import type { SemanticFlow } from "./control";

type Projection = Pick<ReadingSnapshot, "sources" | "page"> & { diagram: SemanticFlow["diagram"] };

/** Split by semantic order, not line number. Only outgoing edges get a continuation card.
 * Crossing back to an earlier page is handled exactly like a forward jump. */
export function flowPages(flow: SemanticFlow, onLayout: () => void, english: boolean) {
  const total = flow.diagram.nodes.length;
  const size = total <= 120 ? 120 : 100;
  const count = Math.ceil(total / size);
  const byId = new Map(flow.diagram.nodes.map((n, i) => [n.id, Math.floor(i / size)]));
  const cache = new Map<number, Projection>();

  function get(index: number): Projection {
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new RangeError("Invalid page");
    const hit = cache.get(index);
    if (hit) {
      cache.delete(index);
      cache.set(index, hit);
      return hit;
    }
    const first = index * size;
    const last = Math.min(total, first + size);
    const nodes = flow.diagram.nodes.slice(first, last).map(n => ({ ...n }));
    const links = new Map<number, string>();
    const edges: SemanticFlow["diagram"]["edges"] = [];
    const cross = new Set<string>();
    for (const edge of flow.diagram.edges) {
      if (byId.get(edge.fromNode) !== index) continue;
      const target = byId.get(edge.toNode);
      if (target === undefined) continue;
      if (target === index) {
        edges.push({ ...edge });
        continue;
      }
      // A very wide switch may reach more than 20 other pages. The selector and
      // the player's choices still reach every destination directly.
      let link = links.get(target);
      if (!link && nodes.length === 120) continue;
      if (!link) {
        link = "page-" + target;
        links.set(target, link);
        const title = english ? "Go to section " + (target + 1) : "转到第 " + (target + 1) + " 段";
        nodes.push({ id: link, type: "text", kind: "note", title, x: 0, y: 0, width: 216, height: 64 });
      }
      const pair = edge.fromNode + "/" + link;
      if (cross.has(pair)) continue;
      cross.add(pair);
      edges.push({ ...edge, toNode: link, style: "dashed" });
    }
    layoutFlow(nodes, edges);
    onLayout();
    const result: Projection = {
      diagram: { ...flow.diagram, nodes, edges },
      sources: flow.sources.filter(s => byId.get(s.nodeId) === index),
      page: { index, count, total, start: first + 1, end: last, truncated: flow.truncated,
        links: Array.from(links, ([index, nodeId]) => ({ nodeId, index })) },
    };
    cache.set(index, result);
    const oldest = cache.keys().next().value;
    if (cache.size > 6 && oldest !== undefined) cache.delete(oldest);
    return result;
  }
  return { get, count, pageFor: (id: string) => byId.get(id) };
}
