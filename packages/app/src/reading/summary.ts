import { layoutFlow, type AiItem, type Diagram, type NodeSourceSpan, type ReadingAi } from "@tracer/core";
import type { Viewport } from "@xyflow/react";

export const SUMMARY_HEIGHT = 24;
export const NO_ITEMS: readonly AiItem[] = [];

export function visibleItems(ai?: ReadingAi): readonly AiItem[] {
  return ai && (ai.mode === "manual" || ai.transfer) && ai.visible && ai.phase !== "unavailable" && ai.items.length ? ai.items : NO_ITEMS;
}

/** Progress events are independent of the diagram, including during retries. */
export function sameItems(a: readonly AiItem[], b: readonly AiItem[]) {
  return a === b || a.length === b.length && a.every((item, i) => {
    const next = b[i];
    return next?.nodeId === item.nodeId && next.spanIndex === item.spanIndex &&
      next.brief === item.brief && next.detail === item.detail && next.origin === item.origin;
  });
}

export type NodeSummaries = { card?: AiItem; rows: Map<number, AiItem> };
export type Summaries = ReadonlyMap<string, NodeSummaries>;
export const NO_SUMMARIES: Summaries = new Map();

export function indexSummaries(items: readonly AiItem[], sources: readonly NodeSourceSpan[]): Summaries {
  if (!items.length) return NO_SUMMARIES;
  const sourcesById = new Map(sources.map(s => [s.nodeId, s]));
  const result = new Map<string, NodeSummaries>();
  for (const item of items) {
    const source = sourcesById.get(item.nodeId);
    if (!source?.spans.length || !item.brief.trim()) continue;
    if (item.spanIndex !== undefined && (source.spans.length < 2 || !source.spans.some(s => s.spanIndex === item.spanIndex))) continue;
    const entry: NodeSummaries = result.get(item.nodeId) ?? { rows: new Map() };
    if (item.spanIndex === undefined) entry.card = item;
    else entry.rows.set(item.spanIndex, item);
    result.set(item.nodeId, entry);
  }
  return result;
}

export function summaryHint(item?: AiItem, definition?: string) {
  const text = item && ["AI · " + item.brief, item.detail].filter(Boolean).join("\n");
  return [definition, text].filter(Boolean).join("\n\n") || undefined;
}

// Keep one expanded geometry alongside each immutable host graph. No AI text is cached here.
const layouts = new WeakMap<Diagram, { key: string; graph: Diagram }>();

export function summaryLayout(base: Diagram, summaries: Summaries): Diagram {
  if (!summaries.size) return base;
  const key = base.nodes.map(n => summaries.get(n.id)?.card ? "1" : "0").join("");
  if (!key.includes("1")) return base; // row-only explanations never resize a card
  const cached = layouts.get(base);
  if (cached?.key === key) return cached.graph;
  const nodes = base.nodes.map((node, i) => ({
    ...node, height: node.height + (key[i] === "1" ? SUMMARY_HEIGHT : 0),
  }));
  layoutFlow(nodes, base.edges);
  const graph = { ...base, nodes };
  layouts.set(base, { key, graph });
  return graph;
}

/** The source rows stay at the top of their card. Preserve their screen coordinates, even at fractional zoom. */
export function anchorViewport(previous: Diagram, next: Diagram, view: Viewport, nodeId?: string): Viewport {
  if (previous === next) return view;
  const before = previous.nodes.find(n => n.id === nodeId);
  const after = next.nodes.find(n => n.id === nodeId);
  if (!before || !after || (before.x === after.x && before.y === after.y)) return view;
  return {
    x: view.x + (before.x - after.x) * view.zoom,
    y: view.y + (before.y - after.y) * view.zoom,
    zoom: view.zoom,
  };
}
