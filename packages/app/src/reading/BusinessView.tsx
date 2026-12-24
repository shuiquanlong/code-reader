import { useMemo, useState, type ComponentProps } from "react";
import { layoutFlow, type AiItem, type AiOutline, type Diagram, type ReadingAi } from "@tracer/core";
import { ReadingCanvas } from "./ReadingCanvas";
import { DetailDialog } from "./ReadingSummary";
import { Icon } from "../ui/Icon";

const empty: AiItem[] = [];
export function visibleOutline(ai?: ReadingAi) {
  return ai?.visible && ai.mode !== "off" ? ai.outline : undefined;
}

// Never splice in local flow nodes, labels, start/end points or default links.
export function outlineDiagram(graph: AiOutline): Diagram {
  const nodes: Diagram["nodes"] = graph.nodes.map((node, index) => {
    const lines = (value = "") => Math.ceil(Array.from(value).length / 16);
    return {
      type: "text", id: node.id, title: node.title, subtitle: node.detail, aiStage: index + 1, aiLine: node.line,
      kind: node.kind === "decision" ? "decision" : node.kind === "outcome" ? "end" : "layer",
      x: 0, y: 0, width: 278, height: 46 + 21 * lines(node.title) + 18 * lines(node.detail),
    };
  });
  const edges = graph.edges.map((e, i) => ({ id: "link-" + i, fromNode: e.from, toNode: e.to, label: e.label }));
  layoutFlow(nodes, edges, { nodeGap: 28, rankGap: 38 });
  return { version: 1, title: "AI", nodes, edges, meta: { aiOutline: true } };
}

type Props = Omit<ComponentProps<typeof ReadingCanvas>, "items" | "walk" | "followWalk" | "changePage" | "diagram"> & {
  outline: AiOutline;
};

export function BusinessCanvas({ snapshot, cursor, reveal, outline, ...rest }: Props) {
  const diagram = useMemo(() => outlineDiagram(outline), [outline]);
  const projected = useMemo(() => ({ ...snapshot, diagram, sources: [], page: undefined,
    measure: false, viewKey: snapshot.viewKey + "/ai/" + outline.key }), [snapshot, diagram, outline.key]);
  const active = cursor && (outline.nodes.find(n => n.nodeId === cursor.nodeId && n.spanIndex === cursor.spanIndex) ??
    outline.nodes.find(n => n.members.includes(cursor.nodeId)));
  return <ReadingCanvas {...rest} diagram={diagram} snapshot={projected} items={empty}
    cursor={active ? { nodeId: active.id } : null} walk={null} followWalk={false}
    reveal={reveal ? focus => {
      const node = outline.nodes.find(n => n.id === focus.nodeId);
      if (node) reveal({ nodeId: node.nodeId, spanIndex: node.spanIndex });
    } : undefined} />;
}

export function ContextGuide({ ai, en }: { ai: ReadingAi; en: boolean }) {
  const [open, setOpen] = useState(false);
  if (ai.mode === "off" || !ai.visible || !ai.insights?.length) return null;
  const title = en ? "AI · Collaboration" : "AI · 协作讲解";
  return <>
    <button type="button" className="reader-guide" onClick={() => setOpen(true)} aria-haspopup="dialog">
      <Icon name="references" />{en ? "Collaboration" : "协作讲解"}</button>
    {open && <DetailDialog title={title} label={title} close={() => setOpen(false)}>
      <p>{en ? "Based on selected excerpts. Check the implementation." : "仅依据已授权的代码片段推断，请对照实现核实。"}</p>
      {ai.insights.map(row => <section key={row.nodeId} className="reader-insight">
        <small>{row.origin}</small><strong>{row.brief}</strong><p>{row.detail}</p>
      </section>)}
    </DetailDialog>}
  </>;
}
