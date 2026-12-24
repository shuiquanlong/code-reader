import { memo, useContext } from "react";
import type { Params, ProjectState, ReadingAi } from "@tracer/core";
import { ClassControls, ClassGuide, type ClassAction } from "./ClassGuide";
import { Elapsed } from "./Elapsed";
import { Icon } from "../ui/Icon";
import { Labels, labels } from "./labels";
import { ProjectCanvas } from "./ProjectCanvas";
import type { ViewHistory } from "./state";

export type ProjectView = "calls" | "map" | "classes";
export type ReadingTab = "flow" | "architecture" | ProjectView;
export type ProjectCommand = (request: Pick<Params<"readingProject">, "action" | "view" | "id" | "callId">) => void;

const tabs = [["flow", "type-hierarchy"], ["calls", "call-outgoing"], ["classes", "symbol-class"], ["map", "folder-opened"],
  ["architecture", "organization"]] as const;

export function ReadingTabs({ tab, change, enabled }: {
  tab: ReadingTab; change: (next: ReadingTab) => void; enabled: boolean;
}) {
  const t = useContext(Labels).project;
  return <nav className="reader-tabs" aria-label={t.views}>
    {tabs.map(([id, icon]) => <button type="button" key={id} data-tab={id}
      aria-pressed={id === tab} disabled={!enabled} onClick={() => change(id)}>
      <Icon name={icon} />{t[id]}
    </button>)}
  </nav>;
}

type Props = {
  view: ProjectView; project: ProjectState; session: string; history: ViewHistory; command?: ProjectCommand;
  ai?: ReadingAi; explain?: ClassAction;
};

/** Only an explicit tab switch (or the retry button) starts an index. Progress never triggers requests. */
export const ReadingProject = memo(function ReadingProject({ view, project, session, command, history, ai, explain }: Props) {
  const lang = useContext(Labels);
  const t = lang.project;
  const en = lang === labels("en");
  const analysis = view === "map" ? ai?.mapAnalysis : view === "calls" ? ai?.callsAnalysis : undefined;
  const { phase, done, total, skipped, root, message } = project;
  const graph = project[view];
  const indexing = phase === "indexing";
  const available = phase !== "unavailable";
  const action = indexing ? "cancel" : phase === "ready" ? "refresh" : "start";
  const name = phase === "cancelled" || phase === "error" ? t.restart : t[action];
  const populated = graph && graph.nodes.length > 0;
  const classes = view === "classes" && populated && phase === "ready" && !!graph.classKey;
  const guide = classes && ai?.classGuide?.key === graph.classKey ? ai?.classGuide : undefined;
  const rows = new Map(guide?.rows.map(r => [r.nodeId, r]));
  const key = JSON.stringify([session, root, view, graph?.current ??
    (view === "classes" ? graph?.nodes[0]?.id : undefined)]);
  return (
    <ClassGuide.Provider value={{ rows, send: classes ? explain : undefined, busy: !!ai?.classJob || ai?.phase === "running" && !ai.functionJob }}>
    <section className="reader-scene reader-project" data-view={view} data-phase={phase} aria-label={t[view]}>
      <div className="reader-project-status">
        <div className="reader-project-bar">
          <Icon name="root-folder" /><strong title={root}>{root || t[view]}</strong>
          {view === "classes" && populated && phase === "ready" &&
            <button type="button" data-action="findClass" disabled={!command} onClick={() => command?.({ action: "findClass", view })}>
              <Icon name="search" />{t.findClass}
            </button>}
          {available && <button type="button" data-action={action} disabled={!command}
            onClick={() => command?.({ action, view })}>
            <Icon name={indexing ? "debug-stop" : action === "start" ? "play" : "refresh"} />{name}
          </button>}
        </div>
        <div className="reader-project-counts" role="status">
          <span>{t[phase]}{(indexing || total > 0 || done > 0) && " " + done + (total ? "/" + total : "") + " " + t.files}</span>
          {skipped > 0 && <span>{t.skipped} {skipped}</span>}
          {populated && phase !== "ready" && <strong>{t.previous}</strong>}
          {graph?.partial && <strong>{t.partial}</strong>}
        </div>
        {indexing && <progress aria-label={t.indexing} max={total || 1} value={total ? done : undefined} />}
        {graph?.caption && <p className="reader-project-caption">{graph.caption}</p>}
        {phase === "ready" && analysis && <>
          {analysis.startedAt && <Elapsed start={analysis.startedAt} limit={analysis.timeoutMinutes} en={en} label={t[view]} />}
          {analysis.message && <p role="status" className="reader-project-message">{analysis.message}</p>}
          {analysis.text && <details open className="reader-graph-analysis">
            <summary title={analysis.model}>{en ? "AI analysis" : "AI 分析"} · {t[view]}</summary>
            {analysis.text.split("\n").map((line, i) => <p key={i}>{line}</p>)}
          </details>}
        </>}
        {classes && ai && explain && <ClassControls ai={ai} />}
        {message && <p className="reader-project-message">{message}</p>}
      </div>
      {populated ? (
        <ProjectCanvas key={key} graph={graph} cacheKey={key} history={history} view={view}
          command={phase === "ready" ? command : undefined} />
      ) : (
        <div className="empty">
          <Icon name={indexing ? "sync" : view === "map" ? "folder-opened" : view === "classes" ? "symbol-class" : "call-outgoing"} />
          {phase === "ready" ? (view === "map" ? t.noMap : view === "classes" ? t.noClasses : t.noCalls) : t[phase]}
        </div>
      )}
    </section>
    </ClassGuide.Provider>
  );
});
