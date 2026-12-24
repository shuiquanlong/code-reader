import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef } from "react";
import type { Node, NodeProps, NodeTypes } from "@xyflow/react";
import type { DiagramNode, NodeSourceSpan, ReadingFocus } from "@tracer/core";
import { Handles } from "../canvas/nodes";
import { paletteOf } from "../canvas/toFlow";
import { Icon } from "../ui/Icon";
import { caption, groupedInitializers, Labels } from "./labels";
import { callSegments } from "./calls";
import { SummaryExpand } from "./ReadingSummary";
import { UsageButton } from "./ReadingUsage";
import { DefinitionButton } from "./ProjectDefinition";
import { NO_SUMMARIES, SUMMARY_HEIGHT, summaryHint, type NodeSummaries, type Summaries } from "./summary";

export type ReaderNode = Node<{ node: DiagramNode; source?: NodeSourceSpan; pageIndex?: number }>;
type Span = NodeSourceSpan["spans"][number];
type Actions = {
  cursor: ReadingFocus | null;
  walk: ReadingFocus | null;
  followWalk: boolean;
  changePage?: (index: number) => void;
  selected: string | null;
  summaries: Summaries;
  reveal?: (target: ReadingFocus) => void;
};

export const ReadingActions = createContext<Actions>({
  cursor: null, selected: null, walk: null, followWalk: false, summaries: NO_SUMMARIES,
});

function SourceText({ span, focus, source }: { span: Span; focus: ReadingFocus | null; source: NodeSourceSpan }) {
  const pieces = useMemo(() => callSegments(span, source.calls), [source, span]);
  const active = focus?.callId && source.calls.find(c => c.callId === focus.callId && c.spanIndex === span.spanIndex);
  return <>{pieces.map(({ text, start, end, call }) => {
    if (!call) return text;
    const selected = active && active.start <= start && end <= active.end;
    return <span key={start} data-call={call.callId}>
      {selected ? <mark>{text}</mark> : text}
    </span>;
  })}</>;
}

type CardProps = ReaderNode["data"] & Omit<Actions, "selected" | "summaries"> & {
  selected: boolean;
  summary?: NodeSummaries;
};

// The context wrapper filters out unrelated cursor changes before they reach the card or its rows.
const Card = memo(function Card({ node, source, cursor, selected, reveal, walk, followWalk, pageIndex, changePage, summary }: CardProps) {
  const t = useContext(Labels);
  const spans = source?.spans ?? [];
  const first = spans[0];
  const merged = spans.length > 1;
  const active = spans.find(s => s.spanIndex === cursor?.spanIndex);
  const step = groupedInitializers(node) ? undefined : spans.find(s => s.spanIndex === walk?.spanIndex);
  const highlighted = (followWalk ? step : active) ?? active ?? step;
  const [icon, kind] = pageIndex !== undefined ? ["arrow-swap", t.boundary] as const : caption(node, spans.length, t);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = list.current;
    const row = container?.querySelector<HTMLElement>("[data-current=true]");
    if (!container || !row) return;
    // Scroll only the fixed-height list. scrollIntoView would also scroll the containing webview.
    const bottom = row.offsetTop + row.offsetHeight;
    if (row.offsetTop < container.scrollTop) container.scrollTop = row.offsetTop;
    else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight;
  }, [highlighted]);

  function jump(target: EventTarget, span?: Span) {
    if (pageIndex !== undefined) return changePage?.(pageIndex);
    if (!reveal || !span) return;
    const callId = (target as HTMLElement).closest<HTMLElement>("[data-call]")?.dataset.call;
    reveal({ nodeId: node.id, spanIndex: span.spanIndex, callId: callId ?? (active === span ? cursor?.callId : undefined) });
  }

  if (typeof node.aiStage === "number") {
    const stageIcon = node.kind === "decision" ? "git-merge" : node.kind === "end" ? "check" : "sparkle";
    return <div className={`reader-card reader-ai-stage cat-${paletteOf(node).family}`}
      data-focus={!!cursor} data-selected={selected} data-node-id={node.id} data-kind={node.kind}>
      <Handles />
      <button className="reader-main nodrag nopan" type="button" disabled={!reveal}
        onClick={() => reveal?.({ nodeId: node.id })}>
        <span className="reader-caption"><Icon name={stageIcon} />AI · {String(node.aiStage).padStart(2, "0")}
          <span className="reader-line">L{String(node.aiLine)}</span></span>
        <strong>{node.title}</strong>
        {node.subtitle && <span className="reader-stage-detail">{node.subtitle}</span>}
      </button>
    </div>;
  }
  const line = (highlighted ?? first)?.line ?? node.source?.line;
  const label = pageIndex !== undefined ? t.jump(pageIndex + 1)
    : node.kind === "start" ? node.title : first?.text ?? node.title;
  const color = node.kind === "end" && node.subtitle === "return" ? "service" : paletteOf(node).family;
  const definition = node.kind === "start" && pageIndex === undefined ? source?.summary : undefined;
  const usage = definition ? source?.usage : undefined;
  const card = summary?.card;
  const hint = summaryHint(card, definition);
  return (
    <div className={`reader-card cat-${color}`} data-focus={!!cursor} data-selected={selected} data-kind={node.kind}
      data-walk={!!walk} data-page={pageIndex} data-node-id={node.id} data-summary={merged ? undefined : hint}>
      <Handles />
      <button className="reader-main nodrag nopan" type="button"
        disabled={pageIndex !== undefined ? !changePage : !reveal || !first}
        aria-description={hint} data-summary={merged ? hint : undefined}
        onClick={e => jump(e.target, highlighted ?? first)}>
        <span className="reader-caption" data-usage={usage ? true : undefined}>
          <Icon name={icon} />{kind}
          {line && <span className="reader-line">L{line}</span>}
        </span>
        {!merged && <code>{node.kind === "start" || !first || !source
          ? label : <SourceText span={first} focus={cursor} source={source} />}</code>}
      </button>
      {usage && <UsageButton usage={usage} line={line} item={card} />}
      {pageIndex === undefined && !usage && source && <DefinitionButton source={source} />}
      {merged && source && (
        <div className="reader-rows nowheel nodrag nopan" ref={list}>
          {spans.map(span => {
            const item = summary?.rows.get(span.spanIndex);
            const rowHint = summaryHint(item);
            return (
              <div key={span.spanIndex} className="reader-row" data-summary={rowHint}>
                <button type="button" className="reader-code-row" disabled={!reveal} aria-current={span === active}
                  data-current={span === highlighted} data-walk={span === step} aria-description={rowHint}
                  onClick={e => jump(e.target, span)}>
                  <span>{span.line}</span>
                  <code><SourceText span={span} focus={cursor} source={source} /></code>
                </button>
                {item && <SummaryExpand item={item} />}
              </div>
            );
          })}
        </div>
      )}
      {card && (
        <div className="reader-ai-cell nodrag nopan" style={{ height: SUMMARY_HEIGHT }} data-summary={merged ? hint : undefined}>
          <button type="button" className="reader-ai-brief" aria-description={hint} disabled={!reveal || !first}
            onClick={e => jump(e.target, highlighted ?? first)}>
            <strong>AI</strong><span>{card.brief}</span>
          </button>
          <SummaryExpand item={card} />
        </div>
      )}
    </div>
  );
});

function ReadingNode({ data, id }: NodeProps<ReaderNode>) {
  const { cursor, selected, reveal, walk, followWalk, changePage, summaries } = useContext(ReadingActions);
  return <Card {...data} cursor={cursor?.nodeId === id ? cursor : null} selected={selected === id} reveal={reveal}
    walk={walk?.nodeId === id ? walk : null} followWalk={followWalk && walk?.nodeId === id} changePage={changePage}
    summary={summaries.get(id)} />;
}

export const readerNodes: NodeTypes = { reading: ReadingNode };
