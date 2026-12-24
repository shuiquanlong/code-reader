import { createContext, useContext } from "react";
import type { AiItem, ProjectNode, ReadingAi } from "@tracer/core";
import { Icon } from "../ui/Icon";
import { Labels, labels } from "./labels";
import { Elapsed } from "./Elapsed";

export type ClassAction = (action: "classes" | "cancel" | "clearClasses", nodeId?: string) => void;
export const ClassGuide = createContext<{
  rows: ReadonlyMap<string, AiItem>; send?: ClassAction; busy?: boolean;
}>({ rows: new Map() });

export function ClassControls({ ai }: { ai: ReadingAi }) {
  const { rows } = useContext(ClassGuide);
  const t = useContext(Labels);
  const overview = rows.get("overview");
  const running = !!ai.classJob;
  const progress = ai.classProgress;
  const en = t === labels("en");
  return <>
    {running && progress && <Elapsed key={progress.startedAt} start={progress.startedAt} limit={progress.timeoutMinutes}
      label={progress.members ? en ? "Member notes" : "后台讲解成员" : en ? "Class diagram" : "后台归纳类图"} en={en} />}
    {ai.classNotice && <p role="status" className="reader-class-notice">{ai.classNotice}</p>}
    {overview && <p className="reader-class-overview"><b>{t.project.collaboration}</b> {overview.detail ?? overview.brief}</p>}
  </>;
}

export function ClassExplanation({ id }: { id: string }) {
  const row = useContext(ClassGuide).rows.get(id);
  if (!row) return null;
  return <div className="reader-class-summary" title={row.origin}>
    <b>AI · {row.brief}</b>
    {row.detail && <p>{row.detail}</p>}
  </div>;
}

export function MemberList({ node, jump }: { node: ProjectNode; jump?: (id: string) => void }) {
  const { rows, send, busy } = useContext(ClassGuide);
  const t = useContext(Labels).project;
  const members = node.members ?? [];
  const covered = members.filter(m => rows.has(m.id)).length;
  return <>
    <div className="reader-class-bar">
      <span>{node.detail}</span>
      {send && members.length > 0 && <button type="button" data-action="explainMembers" disabled={busy}
        onClick={() => send("classes", node.id)}>
        <Icon name="sparkle" />{covered === members.length ? t.updateMembers :
          covered ? t.completeMembers + " " + covered + "/" + members.length : t.explainMembers}
      </button>}
    </div>
    {node.truncated && <p className="reader-class-notice">{t.truncated}</p>}
    {!members.length && !node.truncated && <p>{t.noMembers}</p>}
    {(["field", "method"] as const).map(kind => {
      const group = members.filter(m => m.kind === kind);
      if (!group.length) return null;
      return <details key={kind} className="reader-members" open>
        <summary>{t[kind]} · {group.length}</summary>
        {group.map(m => {
          const ai = rows.get(m.id);
          return <section key={m.id}>
            <button type="button" data-action="open" disabled={!jump} title={t.open} onClick={() => jump?.(m.id)}>
              <code>{m.access && !m.signature.startsWith(m.access + " ") && <em>{m.access} </em>}{m.signature}</code>
              <small>L{m.line} <Icon name="go-to-file" /></small>
            </button>
            {m.comment && <p>{m.comment}</p>}
            {ai && <p title={ai.origin}><b>AI · {ai.brief}</b>{ai.detail && " " + ai.detail}</p>}
          </section>;
        })}
      </details>;
    })}
  </>;
}
