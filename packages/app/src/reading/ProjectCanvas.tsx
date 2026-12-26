import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Background, ReactFlow, type ReactFlowInstance, type Viewport } from "@xyflow/react";
import type { ProjectGraph } from "@tracer/core";
import { IconButton } from "../ui/Icon";
import { Labels } from "./labels";
import { ClassGuide } from "./ClassGuide";
import { ProjectActions, ProjectDetails, projectEdges, projectNodes } from "./ProjectCards";
import { anchorProject, projectLayout, projectSelection, type GraphEdge, type GraphNode } from "./projectGraph";
import type { ProjectCommand, ProjectView } from "./ReadingProject";
import { canvasArea, initialViewport, onResize, type ViewHistory } from "./state";

type Props = {
  graph: ProjectGraph; cacheKey: string; history: ViewHistory;
  view: ProjectView; command?: ProjectCommand;
};
type Instance = ReactFlowInstance<GraphNode, GraphEdge>;

export function ProjectCanvas({ graph, cacheKey, history, view, command }: Props) {
  const t = useContext(Labels);
  const area = useRef<HTMLDivElement>(null);
  // Keep the orientation for the lifetime of a remembered viewport, including across split resizes.
  const [vertical] = useState(() => !!graph.nodes[0]?.stage || !!history.get(cacheKey + "/TB", 0) ||
    (!history.get(cacheKey + "/LR", 0) && typeof window !== "undefined" && window.innerWidth < 540));
  const [compact] = useState(() => !!graph.nodes[0]?.stage && typeof window !== "undefined" && window.innerWidth < 430);
  const { rows } = useContext(ClassGuide);
  const annotated = view === "classes" && graph.nodes.some(n => rows.has(n.id));
  const layout = useMemo(() => projectLayout(graph, vertical, annotated, compact), [graph, vertical, annotated, compact]);
  const previous = useRef(layout);
  // Unlike statement IDs, project IDs are stable across index generations. Restore only visible IDs.
  const key = cacheKey + (vertical ? "/TB" : "/LR");
  const [prior] = useState(() => history.get(key, 0));
  const [start, setStart] = useState(prior?.viewport);
  const [flow, setFlow] = useState<Instance>();
  const [zoom, setZoom] = useState(start?.zoom);
  const [picked, setPicked] = useState(prior?.selected ?? null);
  const { node, edge } = projectSelection(graph, picked);
  const focused = useRef<(typeof layout.boxes)[number]>();
  const selected = node || edge ? picked : null;
  const current = graph.current ?? (graph.nodes[0]?.stage === "entry" ? graph.nodes[0].id : undefined);

  useLayoutEffect(() => {
    const element = area.current;
    if (!element || start) return;
    const measure = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      const size = canvasArea({ width: element.clientWidth, height: element.clientHeight });
      const initial = initialViewport(layout.boxes, size);
      const target = current && layout.byId.get(current);
      setStart(target ? onResize(target, initial, size) : initial);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [start, layout, current]);

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = layout;
    focused.current = node && layout.byId.get(node.id);
    if (!flow) return;
    const viewport = flow.getViewport();
    const next = anchorProject(before, layout, viewport, node?.id, current);
    if (next !== viewport) void flow.setViewport(next);
    history.save(key, 0, next, selected);
  }, [layout, key, current, history, flow, selected, node]);

  useLayoutEffect(() => {
    const element = area.current;
    if (!element || !flow) return;
    let width = element.clientWidth, height = element.clientHeight;
    const observer = new ResizeObserver(() => {
      const box = focused.current;
      const shrinking = element.clientWidth < width || element.clientHeight < height;
      width = element.clientWidth;
      height = element.clientHeight;
      if (!box || !shrinking) return;
      const viewport = flow.getViewport();
      const next = onResize(box, viewport, canvasArea({ width, height }));
      if (next !== viewport) void flow.setViewport(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [flow]);

  function remember(viewport: Viewport) {
    setZoom(viewport.zoom);
    history.save(key, 0, viewport, selected);
  }
  function locate(id: string) {
    const box = layout.byId.get(id);
    if (!box || !flow || !area.current) return;
    const { width, height } = canvasArea({ width: area.current.clientWidth, height: area.current.clientHeight });
    const scale = flow.getZoom();
    void flow.setViewport({
      x: width / 2 - (box.x + box.width / 2) * scale,
      y: height / 2 - (box.y + box.height / 2) * scale,
      zoom: scale,
    });
    setPicked("node/" + id);
  }
  return <ProjectActions.Provider value={{ view, command, selected, select: setPicked, locate }}>
    <div className="reader-project-canvas" ref={area}>
      {start && <ReactFlow<GraphNode, GraphEdge>
        id={"reader-" + view} nodes={layout.nodes} edges={layout.edges}
        nodeTypes={projectNodes} edgeTypes={projectEdges}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
        nodesFocusable={false} edgesFocusable={false} autoPanOnNodeFocus={false}
        deleteKeyCode={null} zoomOnDoubleClick={false} minZoom={0.1} maxZoom={2.5}
        defaultViewport={start} onInit={instance => { setFlow(instance); remember(instance.getViewport()); }}
        onMoveEnd={(_, viewport) => remember(viewport)}
        onPaneClick={() => setPicked(null)} onEdgeClick={(_, item) => setPicked("edge/" + item.id)}
      >
        <Background id={"reader-pattern-" + view} gap={22} size={1.2} />
      </ReactFlow>}
      <div className="reader-controls" role="group" aria-label={t.project.zoom}>
        <IconButton icon="remove" label={t.smaller} disabled={!flow} onClick={() => void flow?.zoomOut()} />
        <span>{zoom ? Math.round(zoom * 100) + "%" : "—"}</span>
        <IconButton icon="add" label={t.larger} disabled={!flow} onClick={() => void flow?.zoomIn()} />
        <IconButton icon="screen-full" label={t.fit} disabled={!flow}
          onClick={() => void flow?.fitView({ padding: 0.12, maxZoom: 1.3 })} />
        {graph.nodes[0]?.kind !== "module" && graph.nodes[0]?.kind !== "step" &&
        <IconButton icon="target" label={view === "map" ? t.project.locate : view === "classes" ? t.project.locateClass : t.project.focus}
          data-action="locate" disabled={!command || !flow} onClick={() => {
            const focus = current ?? (view === "classes" && graph.nodes[0]?.id);
            if (focus) locate(focus);
            command?.({ action: "locate", view });
          }} />}
      </div>
    </div>
    {selected && <ProjectDetails key={selected} graph={graph} node={node} edge={edge} />}
  </ProjectActions.Provider>;
}
