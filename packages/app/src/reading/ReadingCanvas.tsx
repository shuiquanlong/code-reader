import { createContext, memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Background, ReactFlow, type EdgeProps, type EdgeTypes, type ReactFlowInstance, type Viewport } from "@xyflow/react";
import type { AiItem, Diagram, ReadingFocus, ReadingSnapshot, WalkState } from "@tracer/core";
import { EdgeMarkers, DiagramEdgeView } from "../canvas/DiagramEdge";
import { toFlowEdges, type FlowEdge } from "../canvas/toFlow";
import type { VSCodeHost } from "../host/VSCodeHost";
import { IconButton } from "../ui/Icon";
import { ReadingActions, readerNodes, type ReaderNode } from "./ReadingCard";
import { edgeLabel, Labels } from "./labels";
import { anchorViewport, indexSummaries, NO_SUMMARIES, summaryLayout } from "./summary";
import { canvasArea, initialViewport, onResize, panIntoView, stampOf, type ViewHistory } from "./state";

type Instance = ReactFlowInstance<ReaderNode, FlowEdge>;
type FlowNode = Diagram["nodes"][number];

// A node with long explanations can exceed the viewport. In that case
// follow the source row and its explanation instead of centering the node.
function focusViewport(area: HTMLElement, node: FlowNode, view: Viewport, followWalk: boolean) {
  const size = { width: area.clientWidth, height: area.clientHeight };
  const available = canvasArea(size);
  if (!area.hasAttribute("data-inline")) return followWalk ? onResize(node, view, available) : panIntoView(node, view, size);
  if (node.height * view.zoom + 24 <= available.height) return onResize(node, view, available);
  const row = area.querySelector<HTMLElement>(
    `.reader-card[data-annotated][data-node-id="${CSS.escape(node.id)}"] .reader-row:has([data-current=true])`,
  );
  const offset = row ? row.offsetTop + (row.parentElement?.offsetTop ?? 0) : 0;
  const height = Math.min(row?.offsetHeight ?? node.height, Math.max(1, available.height - 24) / view.zoom);
  return onResize({ ...node, y: node.y + offset, height }, view, available);
}

type GraphProps = {
  diagram: Diagram;
  sources: ReadingSnapshot["sources"];
  page: ReadingSnapshot["page"];
  language: ReadingSnapshot["language"];
  viewport: Viewport;
  ready: (flow: Instance) => void;
  moved: (view: Viewport) => void;
  hold: (diagram: Diagram) => void;
  clearSelection: () => void;
};

const Incoming = createContext<string | undefined>(undefined);

function ReadingEdge(props: EdgeProps<FlowEdge>) {
  const active = useContext(Incoming) === props.id;
  const data = active && props.data ? { edge: props.data.edge, state: "active" as const } : props.data;
  return <DiagramEdgeView {...props} data={data} />;
}

const edgeTypes: EdgeTypes = { diagram: ReadingEdge };

// No focus, selection, playback or AI progress in the graph inputs.
const Graph = memo(function Graph({ diagram, sources, page, language, viewport, ready, moved, hold, clearSelection }: GraphProps) {
  const nodes = useMemo<ReaderNode[]>(() => {
    const byId = new Map(sources.map(s => [s.nodeId, s]));
    const links = new Map(page?.links.map(link => [link.nodeId, link.index]));
    return diagram.nodes.map(node => ({
      id: node.id, type: "reading", position: { x: node.x, y: node.y },
      width: node.width, height: node.height, data: { node, source: byId.get(node.id), pageIndex: links.get(node.id) },
    }));
  }, [diagram, sources, page]);
  const edges = useMemo(() => toFlowEdges({
    ...diagram,
    edges: diagram.meta?.aiOutline ? diagram.edges : diagram.edges.map(edge => edge.label ? { ...edge, label: edgeLabel(edge.label, language) } : edge),
  }, null), [diagram, language]);
  return (
    <ReactFlow<ReaderNode, FlowEdge>
      nodes={nodes} edges={edges} nodeTypes={readerNodes} edgeTypes={edgeTypes}
      nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
      nodesFocusable={false} edgesFocusable={false} autoPanOnNodeFocus={false}
      deleteKeyCode={null} zoomOnDoubleClick={false} minZoom={0.1} maxZoom={2.5}
      defaultViewport={viewport} onInit={ready} onPaneClick={clearSelection}
      onMoveStart={event => { if (event) hold(diagram); }}
      onMoveEnd={(_, view) => moved(view)}
    >
      <EdgeMarkers />
      <Background gap={22} size={1.2} />
    </ReactFlow>
  );
});

type Props = {
  host: VSCodeHost;
  snapshot: ReadingSnapshot;
  diagram: Diagram;
  items: readonly AiItem[];
  cursor: ReadingFocus | null;
  walk: WalkState | null;
  followWalk: boolean;
  changePage?: (index: number) => void;
  reveal?: (target: ReadingFocus) => void;
  history: ViewHistory;
};

/** Mounted per document version and function. Only off-screen cursor targets change the viewport. */
export function ReadingCanvas({ host, snapshot, diagram: base, items, cursor, reveal, history, walk, followWalk, changePage }: Props) {
  const { viewKey, documentVersion } = snapshot;
  const t = useContext(Labels);
  const summaries = useMemo(() => indexSummaries(items, snapshot.sources), [items, snapshot.sources]);
  const [measured, setMeasured] = useState<{ base: Diagram; graph: Diagram }>();
  const projected = summaries.size && measured?.base === base ? measured.graph : base;
  // Defer geometry changes during a gesture. Hidden or revoked text disappears immediately.
  const [held, setHeld] = useState<Diagram>();
  const diagram = held ?? projected;
  const previous = useRef(diagram);
  const targetId = followWalk && walk ? walk.nodeId : cursor?.nodeId;
  const [prior] = useState(() => history.get(viewKey, documentVersion));
  const [selected, setSelected] = useState(() =>
    prior && diagram.nodes.some(n => n.id === prior.selected) ? prior.selected : null);
  const [flow, setFlow] = useState<Instance>();
  const [zoom, setZoom] = useState(prior?.viewport.zoom);
  const [viewport, setViewport] = useState(prior?.viewport);
  const area = useRef<HTMLDivElement>(null);
  const focused = useRef<Diagram["nodes"][number] | undefined>(undefined);

  // Measure the actual wrapped text in layout pixels, independent of the
  // canvas zoom. Batch all card changes into one layout, including font loads.
  useLayoutEffect(() => {
    if (!flow || held || !summaries.size || !area.current) return;
    const cards = area.current.querySelectorAll<HTMLElement>(".reader-card[data-annotated]");
    const heights = new Map<string, number>();
    const measure = () => {
      for (const card of cards) {
        const id = card.dataset.nodeId;
        if (id && card.offsetHeight) heights.set(id, card.offsetHeight);
      }
      const graph = summaryLayout(base, heights);
      setMeasured(previous => previous?.graph === graph ? previous : { base, graph });
    };
    const observer = new ResizeObserver(measure);
    for (const card of cards) observer.observe(card);
    measure();
    return () => observer.disconnect();
  }, [base, flow, held, summaries]);

  // Set the initial zoom once. Later changes keep the user's zoom level.
  useLayoutEffect(() => {
    if (viewport || !area.current) return;
    const observer = new ResizeObserver(entries => {
      const size = entries[0]?.contentRect;
      if (!size?.width || !size.height) return;
      observer.disconnect();
      history.recordFit();
      const player = area.current?.parentElement?.querySelector(".reader-player");
      const available = canvasArea(size, player?.clientHeight);
      const initial = initialViewport(diagram.nodes, available);
      const node = diagram.nodes.find(n => n.id === targetId);
      setViewport(node ? onResize(node, initial, available) : initial);
    });
    observer.observe(area.current);
    return () => observer.disconnect();
  }, [diagram, viewport, history, targetId]);

  const remember = useCallback((view: Viewport) => {
    setHeld(undefined);
    setZoom(view.zoom);
    history.save(viewKey, documentVersion, view, selected);
  }, [viewKey, documentVersion, history, selected]);

  const ready = useCallback((instance: Instance) => {
    setFlow(instance);
    remember(instance.getViewport());
  }, [remember]);
  const clearSelection = useCallback(() => setSelected(null), []);
  const select = useCallback((target: ReadingFocus) => {
    setSelected(target.nodeId);
    reveal?.(target);
  }, [reveal]);

  useLayoutEffect(() => {
    if (flow) history.save(viewKey, documentVersion, flow.getViewport(), selected);
  }, [flow, history, selected, viewKey, documentVersion]);

  useLayoutEffect(() => {
    const element = area.current;
    if (!element || !flow) return;
    let width = element.clientWidth, height = element.clientHeight;
    const observer = new ResizeObserver(() => {
      const node = focused.current;
      if (node && (element.clientWidth < width || element.clientHeight < height)) {
        const view = flow.getViewport();
        const next = focusViewport(element, node, view, true);
        if (next !== view) void flow.setViewport(next);
      }
      width = element.clientWidth;
      height = element.clientHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [flow]);

  useLayoutEffect(() => {
    const before = previous.current;
    if (before === diagram) return;
    previous.current = diagram;
    focused.current = diagram.nodes.find(n => n.id === targetId);
    if (!flow) return;
    const view = flow.getViewport();
    const anchor = anchorViewport(before, diagram, view, targetId ?? selected ?? undefined);
    const next = focused.current && area.current && summaries.size
      ? focusViewport(area.current, focused.current, anchor, followWalk) : anchor;
    if (next !== view) {
      void flow.setViewport(next);
      history.save(viewKey, documentVersion, next, selected);
    }
  }, [diagram, flow, targetId, selected, history, viewKey, documentVersion, summaries, followWalk]);

  useLayoutEffect(() => {
    if (!flow || !area.current) return;
    const view = flow.getViewport();
    const target = previous.current.nodes.find(n => n.id === targetId);
    focused.current = target;
    if (target) {
      const next = focusViewport(area.current, target, view, followWalk);
      if (next !== view) void flow.setViewport(next);
    }
    if (!snapshot.measure) return;
    const frame = requestAnimationFrame(() => {
      void host.call("readingFrame", {
        ...stampOf(snapshot), viewKey, focus: cursor, zoom: flow.getZoom(), fitCount: history.fitCount,
      }).catch(() => undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [cursor, flow, history, host, snapshot, viewKey, targetId, followWalk, walk?.spanIndex]);

  return (
    <div className="reader-canvas" ref={area} data-inline={summaries.size ? true : undefined}>
      {viewport && (
        <ReadingActions.Provider value={{ cursor, selected, walk, followWalk, changePage, reveal: reveal ? select : undefined,
          summaries: diagram === projected ? summaries : NO_SUMMARIES }}>
          <Incoming.Provider value={walk?.viaEdgeId}>
            <Graph diagram={diagram} sources={snapshot.sources} page={snapshot.page} language={snapshot.language}
              viewport={viewport} moved={remember} hold={setHeld} ready={ready} clearSelection={clearSelection} />
          </Incoming.Provider>
        </ReadingActions.Provider>
      )}
      <div className="reader-controls" role="group" aria-label={t.zoom}>
        <IconButton icon="remove" label={t.smaller} disabled={!flow} onClick={() => void flow?.zoomOut()} />
        <span>{zoom ? Math.round(zoom * 100) + "%" : "—"}</span>
        <IconButton icon="add" label={t.larger} disabled={!flow} onClick={() => void flow?.zoomIn()} />
        <IconButton icon="screen-full" label={t.fit} disabled={!flow} onClick={() => {
          if (!flow) return;
          history.recordFit();
          void flow.fitView({ padding: { x: 0.12, top: 0.12, bottom: "56px" }, maxZoom: 1.3 });
        }} />
      </div>
    </div>
  );
}
