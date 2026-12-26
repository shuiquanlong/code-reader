import { createContext, useContext } from "react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type EdgeProps, type NodeProps } from "@xyflow/react";
import type { ProjectEdge, ProjectGraph, ProjectNode } from "@tracer/core";
import { Handles } from "../canvas/nodes";
import { Icon, IconButton } from "../ui/Icon";
import { Labels } from "./labels";
import { ClassExplanation, ClassGuide, MemberList } from "./ClassGuide";
import type { ProjectCommand, ProjectView } from "./ReadingProject";
import type { GraphEdge, GraphNode } from "./projectGraph";

type Actions = {
  view: ProjectView;
  command?: ProjectCommand;
  selected: string | null;
  select: (selection: string | null) => void;
  locate: (id: string) => void;
};

export const ProjectActions = createContext<Actions>({
  view: "calls", selected: null, select: () => {}, locate: () => {},
});

const stageIcons = { entry: "play", step: "symbol-method", branch: "git-branch", outcome: "check" };
const icons = {
  function: "symbol-method", type: "symbol-class", file: "file-code", folder: "folder",
  root: "root-folder", unresolved: "question", module: "package", step: "arrow-right",
};

function NodeActions({ item }: { item: ProjectNode }) {
  const { command, select, view } = useContext(ProjectActions);
  const t = useContext(Labels).project;
  const action = item.expanded ? "collapse" : "expand";
  return <span className="reader-project-actions nodrag nopan">
    {item.openable && <IconButton icon="go-to-file" label={t.open} disabled={!command} data-action="open"
      onClick={() => command?.({ action: "open", view, id: item.id })} />}
    {item.definition && <IconButton icon="symbol-method-arrow" label={t.definition} disabled={!command} data-action="definition"
      onClick={() => command?.({ action: "definition", view, id: item.id })} />}
    {(item.expandable || item.expanded) && <IconButton icon={item.expanded ? "remove" : "add"} label={t[action]}
      data-action={action} aria-expanded={!!item.expanded} disabled={!command} onClick={() => {
        select("node/" + item.id);
        command?.({ action, view, id: item.id });
      }} />}
  </span>;
}

function ProjectCard({ data: { item, current } }: NodeProps<GraphNode>) {
  const t = useContext(Labels).project;
  const ai = useContext(ClassGuide).rows.get(item.id);
  const { selected, select } = useContext(ProjectActions);
  const id = "node/" + item.id;
  const hint = [ai?.brief, ai?.detail, item.hint ?? [item.label, item.detail, item.badge].filter(Boolean).join("\n")].filter(Boolean).join("\n");
  return <div className="reader-project-node" data-id={item.id} data-kind={item.kind} data-stage={item.stage}
    data-current={current} data-selected={selected === id}>
    <Handles />
    <button type="button" className="reader-project-item nodrag nopan" data-summary={hint}
      aria-description={hint} aria-expanded={selected === id} onClick={() => select(selected === id ? null : id)}>
      <span className="reader-project-kind">
        <Icon name={item.stage ? stageIcons[item.stage] : icons[item.kind]} />
        {item.stage ? t.stage[item.stage] : item.classKind ? t.classKind[item.classKind] : t.kind[item.kind]}
        {current && <b>{t.current}</b>}
      </span>
      <code>{item.label}</code>
      {ai && <span className="reader-class-brief">AI · {ai.brief}</span>}
      <span className="reader-project-line">
        {item.badge && <strong>{item.badge}</strong>}
        {item.detail && <span>{item.detail}</span>}
        {!!item.links?.length && <b><Icon name="references" /> {item.links.length}</b>}
      </span>
    </button>
    <NodeActions item={item} />
  </div>;
}

function ProjectConnection(props: EdgeProps<GraphEdge>) {
  const { rows } = useContext(ClassGuide);
  const { data, sourceX: x, sourceY: y, targetX: tx, targetY: ty } = props;
  const { selected, select } = useContext(ProjectActions);
  const t = useContext(Labels).project;
  if (!data) return null;
  const { item } = data;
  const ai = rows.get(item.id);
  const self = item.to === item.from;
  const [path, mx, my] = self
    ? [`M${x},${y} C${x + 78},${y} ${tx},${ty - 76} ${tx},${ty}`, tx + 35, ty - 23] as const
    : getBezierPath(props);
  const id = "edge/" + item.id;
  const label = [item.recursive && t.recursive, item.kind === "include" && !item.label?.includes("#include") && "#include",
    item.label || (item.kind !== "contains" && item.kind !== "include" && t.edge[item.kind])]
    .filter(Boolean).join(" · ");
  return <>
    <g className="reader-project-edge" data-kind={item.kind} data-selected={selected === id} data-recursive={!!item.recursive}>
      <BaseEdge path={path} markerEnd={props.markerEnd} />
    </g>
    {label && <EdgeLabelRenderer>
      <button type="button" className="reader-project-edge-label nodrag nopan" data-kind={item.kind}
        data-selected={selected === id} title={[label, ai?.brief, ai?.detail].filter(Boolean).join("\n")} aria-expanded={selected === id}
        style={{ transform: `translate(-50%, -50%) translate(${mx}px,${my}px)` }}
        onClick={() => select(selected === id ? null : id)}>
        {item.recursive && <Icon name="sync" />}{label}
        {ai && <span className="reader-relation-brief">AI · {ai.brief}</span>}
      </button>
    </EdgeLabelRenderer>}
  </>;
}

export const projectNodes = { project: ProjectCard };
export const projectEdges = { project: ProjectConnection };

export function ProjectDetails({ graph, node, edge }: {
  graph: ProjectGraph; node?: ProjectNode; edge?: ProjectEdge;
}) {
  const t = useContext(Labels).project;
  const { command, view, select, locate } = useContext(ProjectActions);
  const { rows } = useContext(ClassGuide);
  const byId = new Map(graph.nodes.map(item => [item.id, item]));
  const links = node?.links ?? edge?.links;
  const related = node && graph.edges.filter(item => item.from === node.id || item.to === node.id);
  return <aside className="reader-project-details">
    <header>
      <Icon name={node ? icons[node.kind] : "references"} />
      <strong>{node ? node.label : edge && (view === "classes" && edge.label ? edge.label :
        [t.edge[edge.kind], edge.label].filter(Boolean).join(" · "))}</strong>
      <IconButton icon="close" label={t.close} onClick={() => select(null)} />
    </header>
    {node?.classKind && <>
      <ClassExplanation id={node.id} />
      {node.declaration && <p><code>{node.declaration}</code></p>}
      {node.classComment && <p>{node.classComment}</p>}
      <MemberList node={node} jump={command && (id => command({ action: "open", view, id }))} />
    </>}
    {node && !node.classKind && <p>{[node.hint, node.badge, node.detail && !node.hint?.includes(node.detail) && node.detail]
      .filter(Boolean).join("\n")}</p>}
    {edge && <div className="reader-project-route">
      <button type="button" onClick={() => locate(edge.from)}>{byId.get(edge.from)?.label}</button>
      <Icon name={edge.recursive ? "sync" : "arrow-right"} />
      <button type="button" onClick={() => locate(edge.to)}>{byId.get(edge.to)?.label}</button>
    </div>}
    {edge && <ClassExplanation id={edge.id} />}
    {!!links?.length && <div className="reader-project-links" role="group" aria-label={t.openLinks}>
      {links.map(link => <button type="button" key={link.id} data-action="open" disabled={!command}
        onClick={() => command?.({ action: "open", view, id: link.id })}>
        <code>{link.label}</code>
        {link.detail && <span>{link.detail}</span>}
      </button>)}
    </div>}
    {node?.classKind && !!related?.length && <strong>{t.more}</strong>}
    {node && !!related?.length && <div className="reader-project-links" role="group" aria-label={t.more}>
      {related.map(item => {
        const upstream = item.to === node.id;
        const other = byId.get(upstream ? item.from : item.to);
        return <button type="button" key={item.id} onClick={() => select("edge/" + item.id)}>
          <code><Icon name={item.recursive ? "sync" : upstream ? "arrow-left" : "arrow-right"} /> {other?.label}</code>
          <span>{[item.recursive && t.recursive, item.label || t.edge[item.kind], rows.get(item.id)?.brief].filter(Boolean).join(" · ")}</span>
        </button>;
      })}
    </div>}
  </aside>;
}
