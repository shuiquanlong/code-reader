import { useContext, useState } from "react";
import type { AiItem, NodeSourceSpan } from "@tracer/core";
import { Labels } from "./labels";
import { DetailDialog } from "./ReadingSummary";
import { Icon } from "../ui/Icon";

type Usage = NonNullable<NodeSourceSpan["usage"]>;

function GuideText({ item }: { item: AiItem }) {
  const t = useContext(Labels).usage;
  return <section className="usage-ai">
    <h3><Icon name="sparkle" /> {t.ai}{item.origin && " · " + item.origin}</h3>
    <strong>{item.brief}</strong>
    {item.detail?.split("\n").map((line, i) => {
      const split = line.indexOf(" · ");
      return split > 0 ? <p key={i}><b>{line.slice(0, split)}</b>{line.slice(split + 3)}</p> : <p key={i}>{line}</p>;
    })}
  </section>;
}

export function GuideButton({ item, usage, title }: { item: AiItem; usage?: Usage; title: string }) {
  const t = useContext(Labels);
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="reader-guide" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="book" />{t.ai.guide}
    </button>
    {open && <DetailDialog usage title={t.ai.guide + " · " + title} label={t.ai.guide} close={() => setOpen(false)}>
      {usage ? <UsageContent usage={usage} item={item} /> : <GuideText item={item} />}
    </DetailDialog>}
  </>;
}

export function UsageContent({ usage, item }: { usage: Usage; item?: AiItem }) {
  const t = useContext(Labels).usage;
  return (
    <>
      <code className="usage-signature">{usage.signature}</code>
      {item && <GuideText item={item} />}
      {usage.description && <section><h3>{t.source}</h3><p>{usage.description}</p></section>}
      {!usage.description && !item && <p className="usage-note">{t.unknown}</p>}
      {usage.pattern && <section>
        <h3>{t.pattern}</h3>
        <code className="usage-pattern">{usage.pattern}</code>
        <p className="usage-note">{t.patternHint}</p>
      </section>}
      {!!usage.notes.length && <section><h3>{t.notes}</h3>{usage.notes.map((note, i) => <p key={i}>{note}</p>)}</section>}
      <section>
        <h3>{t.params}{usage.parameters.length ? " · " + usage.parameters.length : ""}</h3>
        {!usage.parameters.length && <p className="usage-note">{t.empty}</p>}
        {usage.parameters.map((param, i) => (
          <div className="usage-param" key={i}>
            <code>{param.declaration}</code>
            {param.doc && <div>{param.doc}</div>}
            {param.hint && <div>{param.hint}</div>}
            {param.example && <div className="usage-note">{t.occurrence} · <code>{param.example}</code></div>}
          </div>
        ))}
      </section>
      {(usage.returnType || !!usage.returns.length || !!usage.exits.length) && <section>
        <h3>{t.returns} {usage.returnType && <code>{usage.returnType}</code>}</h3>
        {usage.returns.map((info, i) => <p key={i}>{info}</p>)}
        {usage.exits.map((line, i) => <code className="usage-exit" key={i}>{line}</code>)}
      </section>}
      {!!usage.calls.length && <section>
        <h3>{t.calls}</h3>
        <div className="usage-calls">{usage.calls.map(call => <code key={call}>{call}</code>)}</div>
      </section>}
      {usage.partial && <p className="usage-note">{t.partial}</p>}
    </>
  );
}

export function UsageButton({ usage, line, item }: { usage: Usage; line?: number; item?: AiItem }) {
  const t = useContext(Labels).usage;
  const [open, setOpen] = useState<Usage>();
  return (
    <>
      <button type="button" className="reader-usage-button nodrag nopan" aria-label={t.title} aria-haspopup="dialog"
        onClick={event => { event.stopPropagation(); setOpen(usage); }}>
        <Icon name="book" />{t.button}
      </button>
      {open === usage && <DetailDialog usage title={t.title + " · " + t.local + (line ? " L" + line : "")}
        label={t.title} close={() => setOpen(undefined)}>
        <UsageContent usage={usage} item={item} />
      </DetailDialog>}
    </>
  );
}
