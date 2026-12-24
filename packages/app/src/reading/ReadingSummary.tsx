import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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

/** Separate focusable target. Clicking the summary text itself still reveals the source. */
export function SummaryExpand({ item }: { item: AiItem }) {
  const t = useContext(Labels).ai;
  const [opened, setOpened] = useState<AiItem>();
  return (
    <>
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
    </>
  );
}
