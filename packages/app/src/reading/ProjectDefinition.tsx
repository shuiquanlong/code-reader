import { createContext, useContext, useState } from "react";
import type { NodeSourceSpan, ProjectState } from "@tracer/core";
import { Icon } from "../ui/Icon";
import { Labels } from "./labels";
import { DetailDialog } from "./ReadingSummary";

type Choice = { id: string; text: string; line: number };
type Definitions = { go: (callId: string) => void; hints: Map<string, string>; disabled: boolean;
  initializers?: Map<string, Choice[]> };
export const ProjectDefinitions = createContext<Definitions | undefined>(undefined);

export function initializerChoices(hints: ProjectState["hints"]) {
  const map = new Map<string, Choice[]>();
  for (const { callId, initializer } of hints ?? []) {
    if (!initializer) continue;
    const choices = map.get(initializer.nodeId) ?? [];
    choices.push({ id: callId, text: initializer.label, line: initializer.line });
    map.set(initializer.nodeId, choices);
  }
  return map;
}

export function callChoices(source: NodeSourceSpan) {
  return source.calls.flatMap(call => {
    const span = source.spans.find(s => s.spanIndex === call.spanIndex);
    if (!span || call.start < span.start || call.end > span.end || call.start >= call.end) return [];
    return [{ id: call.callId, text: span.text.slice(call.start - span.start, call.end - span.start),
      line: span.line }];
  });
}

/** An explicit action alongside the caption. Source clicks and statement tooltips stay unchanged. */
export function DefinitionButton({ source }: { source: NodeSourceSpan }) {
  const t = useContext(Labels).project;
  const definitions = useContext(ProjectDefinitions);
  const [open, setOpen] = useState(false);
  if (!definitions) return null;
  const initializers = definitions.initializers?.get(source.nodeId) ?? [];
  const count = source.calls.length + initializers.length;
  if (!count) return null;
  const only = count === 1 ? initializers[0]?.id ?? source.calls[0]?.callId : undefined;
  const hint = only && definitions.hints.get(only);
  return <>
    <button type="button" className="reader-definition nodrag nopan" data-action="definition"
      disabled={definitions.disabled} title={hint ? undefined : t.definition} aria-label={t.definition} aria-haspopup={only ? undefined : "dialog"}
      aria-description={hint} data-summary={hint} onClick={() => only ? definitions.go(only) : setOpen(true)}>
      <Icon name="go-to-file" />
    </button>
    {open && <DetailDialog title={t.pick} label={t.definition} icon="go-to-file" close={() => setOpen(false)}>
      <div className="reader-project-links">
        {[...initializers, ...callChoices(source)].sort((a, b) => a.line - b.line).map((choice, index) =>
          <button key={choice.id} type="button" disabled={definitions.disabled} data-action="definition"
          onClick={() => { setOpen(false); definitions.go(choice.id); }}>
          <code>{index + 1} · L{choice.line} · {choice.text}</code>
          {definitions.hints.has(choice.id) && <span>{definitions.hints.get(choice.id)}</span>}
        </button>)}
      </div>
    </DetailDialog>}
  </>;
}
