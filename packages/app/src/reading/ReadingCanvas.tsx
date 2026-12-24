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
import { canvasArea, initialViewport, onResize, panIntoView, stampOf, type Size, type ViewHistory } from "./state";

type Instance = ReactFlowInstance<ReaderNode, FlowEdge>;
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
  const projected = useMemo(() => summaryLayout(base, summaries), [base, summaries]);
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

  // Measure once, never refit a user's viewport because the editor split changed.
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
        const next = onResize(node, view, canvasArea({ width: element.clientWidth, height: element.clientHeight }));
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
    const next = anchorViewport(before, diagram, view, targetId ?? selected ?? undefined);
    if (next !== view) {
      void flow.setViewport(next);
      history.save(viewKey, documentVersion, next, selected);
    }
  }, [diagram, flow, targetId, selected, history, viewKey, documentVersion]);

  useLayoutEffect(() => {
    if (!flow || !area.current) return;
    const view = flow.getViewport();
    const target = previous.current.nodes.find(n => n.id === targetId);
    focused.current = target;
    if (target) {
      const size: Size = { width: area.current.clientWidth, height: area.current.clientHeight };
      const next = followWalk ? onResize(target, view, canvasArea(size)) : panIntoView(target, view, size);
      if (next !== view) void flow.setViewport(next);
    }
    if (!snapshot.measure) return;
    const frame = requestAnimationFrame(() => {
      void host.call("readingFrame", {
        ...stampOf(snapshot), viewKey, focus: cursor, zoom: flow.getZoom(), fitCount: history.fitCount,
      }).catch(() => undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [cursor, flow, history, host, snapshot, viewKey, targetId, followWalk]);

  return (
    <div className="reader-canvas" ref={area}>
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
