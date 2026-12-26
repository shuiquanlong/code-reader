import { useContext, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AiItem } from "@tracer/core";
import { Icon, IconButton } from "../ui/Icon";
import { Labels } from "./labels";

export function DetailDialog({ title, label, close, children, usage, icon }: {
  title: string; label: string; close: () => void; children: ReactNode; usage?: boolean; icon?: string;
}) {
  const t = useContext(Labels).ai;
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return createPortal(
    <dialog className={usage ? "reader-ai-detail reader-usage" : "reader-ai-detail"} ref={ref}
      onCancel={close} aria-label={label} onClick={event => event.stopPropagation()}>
      <header>
        <span><Icon name={icon ?? (usage ? "book" : "sparkle")} /> {title}</span>
        <IconButton icon="close" label={t.close} onClick={close} />
      </header>
      {children}
    </dialog>,
    document.body,
  );
}

/** Keep source navigation and the separate, unscaled reading dialog available. */
export function InlineSummary({ item, onReveal, guide }: {
  item: AiItem; onReveal?: MouseEventHandler<HTMLButtonElement>; guide?: boolean;
}) {
  const t = useContext(Labels).ai;
  const [opened, setOpened] = useState<AiItem>();
  return (
    <div className="reader-ai-cell nodrag nopan">
      <button type="button" className="reader-ai-brief" disabled={!onReveal} onClick={onReveal}>
        <span className="reader-ai-title"><span className="reader-ai-tag">AI</span><strong>{item.brief}</strong></span>
        {item.detail && item.detail !== item.brief && item.detail.split("\n").map((line, i) => {
          const split = guide ? line.indexOf(" · ") : -1;
          return <span key={i} className="reader-ai-line">
            {split > 0 ? <><b>{line.slice(0, split)}</b>{line.slice(split)}</> : line}
          </span>;
        })}
      </button>
      <button className="reader-ai-expand" type="button" aria-label={t.details + " · " + item.brief}
        aria-haspopup="dialog" onClick={() => setOpened(item)}>
        <Icon name="open-preview" />
      </button>
      {opened === item && (
        <DetailDialog title={item.origin ? "AI · " + item.origin : "AI"} label={t.details} close={() => setOpened(undefined)}>
          <strong>{item.brief}</strong>
          {item.detail && <p>{item.detail}</p>}
        </DetailDialog>
      )}
    </div>
  );
}
