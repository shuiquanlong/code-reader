import { useMemo, useState, type ComponentProps } from "react";
import { layoutFlow, type AiItem, type AiOutline, type Diagram, type ReadingAi } from "@tracer/core";
import { ReadingCanvas } from "./ReadingCanvas";
import { DetailDialog } from "./ReadingSummary";
import { Icon, IconButton } from "../ui/Icon";
import { labels } from "./labels";

const empty: AiItem[] = [];
export function visibleOutline(ai?: ReadingAi) {
  return ai?.visible && ai.mode !== "off" ? ai.outline : undefined;
}

type ModesProps = {
  ai: ReadingAi; en: boolean; enabled: boolean; paged: boolean; overview: boolean;
  setDetailKey(key?: string): void;
  request(action: "outline" | "show" | "retry"): void;
};

export function FunctionModes({ ai, en, enabled, paged, overview, setDetailKey, request }: ModesProps) {
  const [dismissed, dismiss] = useState<string>();
  const t = labels(en ? "en" : "zh-CN").ai;
  const outline = visibleOutline(ai);
  const running = ai.phase === "running";
  const hint = outline ? overview
    ? outline.partial ? en ? "AI · Partial source" : "AI 推断 · 源码覆盖不完整"
      : en ? "AI flow · Select a step for source" : "AI 推断 · 点击步骤查看源码"
    : paged ? en ? "All function sections" : "归纳整个函数的所有分段" : ""
    : running ? ai.functionJob?.kind === "outline" || ai.functionJob?.kind === "combined"
      ? en ? "Generating overview…" : "正在生成概要…" : en ? "Analysis in progress" : "分析进行中"
    : ai.outline ? en ? "Show saved overview" : "可查看已保存的概要"
    : ai.mode === "off" ? en ? "Enable AI to generate an overview" : "启用 AI 后可生成概要"
    : en ? "Select Overview to generate it" : "点击「概要」单独生成";
  const failed = ai.phase === "error" && ai.failed > 0 && ai.message;
  function openOverview() {
    setDetailKey(undefined);
    if (!outline) request(ai.outline && ai.mode !== "off" ? "show" : "outline");
  }
  return <>
    <div className="reader-mode">
      <div role="group" aria-label={en ? "Detail level" : "图的详细程度"}>
        <button type="button" aria-pressed={!overview} disabled={!enabled || !outline}
          onClick={() => setDetailKey(outline?.key)}>{en ? "Detail" : "详细"}</button>
        <button type="button" aria-pressed={overview} disabled={!enabled || (!outline && running)}
          title={outline ? outline.origin : hint} onClick={openOverview}>{en ? "Overview" : "概要"}</button>
      </div>
      <span title={outline?.origin ?? hint}>{hint}</span>
    </div>
    {failed && failed !== dismissed && <div className="reader-row-failure" role="status">
      <Icon name="warning" /><span>{failed}</span>
      <button type="button" disabled={!enabled} className="reader-retry" onClick={() => request("retry")}>
        {t.retryCount(ai.failed)}
      </button>
      <IconButton icon="close" label={t.close} onClick={() => dismiss(failed)} />
    </div>}
  </>;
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
