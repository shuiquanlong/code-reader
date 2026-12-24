import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AiAction, ReadingAi, ReadingSnapshot } from "@tracer/core";
import type { VSCodeHost } from "../host/VSCodeHost";
import { Icon, IconButton } from "../ui/Icon";
import { Labels } from "./labels";
import { stampOf } from "./state";
import { visibleItems } from "./summary";

export function primaryAction(ai?: ReadingAi): AiAction {
  if (!ai || ai.phase === "unavailable") return "generate";
  if (ai.phase === "running") return "cancel";
  if (ai.waiting) return "paste";
  if (ai.transfer && ai.items.length && !ai.visible) return "show";
  if (ai.transfer && (ai.pending || ai.failed)) return "copy";
  if (ai.transfer && ai.items.length) return "hide";
  if (ai.mode === "off") return "generate";
  if (ai.items.length && !ai.visible) return "show";
  if (ai.phase === "error" || ai.failed) return "retry";
  if (ai.pending && (ai.phase === "done" || ai.items.length)) return "continue";
  if (ai.items.length) return "hide";
  return ai.phase === "done" ? "regenerate" : "generate";
}

export function menuActions(ai?: ReadingAi, paged = false): AiAction[] {
  if (!ai) return [];
  const actions: AiAction[] = [];
  if (ai.phase !== "unavailable") {
    if (ai.phase === "running") actions.push("cancel");
    else {
      if (paged && !ai.allPages && ai.mode === "manual") actions.push("whole");
      actions.push("local", "model", "copy");
      if (ai.failed) actions.push("copyFailed");
      actions.push("paste", "file");
      if (ai.items.length) actions.push(ai.visible ? "hide" : "show");
      if (!ai.transfer && ai.mode === "manual") {
        if (ai.pending && (ai.phase !== "idle" || ai.items.length)) actions.push("continue");
        if (ai.failed || ai.phase === "error") actions.push("retry");
        if (ai.items.length || ai.phase === "done") actions.push("regenerate");
      }
      if (ai.items.length || ai.phase === "done" || ai.failed || ai.waiting) actions.push("clear");
      actions.push("confirmation");
    }
  }
  if (ai.authorized) actions.push("revoke");
  return actions;
}

const icons: Record<AiAction, string> = {
  generate: "sparkle", cancel: "stop-circle", continue: "play", retry: "refresh", regenerate: "sync",
  hide: "eye-closed", show: "eye", clear: "trash", revoke: "shield", model: "versions",
  local: "server", copy: "copy", copyFailed: "files", paste: "clippy", file: "folder-opened",
  confirmation: "settings-gear", whole: "book",
};

type Props = {
  host: VSCodeHost;
  snapshot: ReadingSnapshot;
  ai?: ReadingAi;
  enabled: boolean;
};

export function ReadingAiToolbar({ host, snapshot, ai, enabled }: Props) {
  const t = useContext(Labels).ai;
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [failure, setFailure] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const action = primaryAction(ai);
  const scoped = !!snapshot.page && snapshot.page.count > 1;
  const actions = menuActions(ai, scoped);
  const expanded = open && enabled && actions.length > 0;
  const unavailable = !ai || ai.phase === "unavailable";
  const running = ai?.phase === "running";
  const progress = ai?.batches ? " " + ai.batch + "/" + ai.batches : "";
  const label = action === "generate" && scoped ? t.page
    : action === "retry" && ai?.overview === "retry" ? t.retryGuide
    : action === "cancel" && ai?.overview === "running" ? t.synthesizing + " · " + t.cancel
    : action === "retry" && ai?.failed ? t.retryCount(ai.failed)
    : action === "cancel" ? t.busy + progress + " · " + t.cancel : t[action];
  const generated = ai ? Math.max(0, ai.total - ai.pending - ai.failed) : 0;
  const coverage = ai && ai.total > 0 ? t.coverage(generated, ai.total, ai.failed) : "";
  const direct = ai?.skipConfirmation === true;
  const title = unavailable ? ai?.message || t.unavailable
    : [label, ai.model, ai.phase !== "idle" && coverage,
      direct && ai.mode === "manual" && ["generate", "regenerate", "retry", "continue"].includes(action) && t.direct].filter(Boolean).join("\n");
  const notice = failure ? t.failure : unavailable ? undefined : ai?.message;

  useLayoutEffect(() => {
    if (!expanded) return;
    menu.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [expanded]);

  function send(request: AiAction) {
    if (!enabled || !ai || (unavailable && request !== "revoke")) return;
    setOpen(false);
    setDismissed(undefined);
    setFailure(false);
    void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action: request })
      .then(ok => { if (!ok) setFailure(true); }, () => setFailure(true));
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape" && expanded) {
      setOpen(false);
      toggle.current?.focus();
    } else if (event.key === "ArrowDown" && !expanded && actions.length) {
      setOpen(true);
    } else if (expanded && menu.current && ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      const buttons = [...menu.current.querySelectorAll("button")];
      const index = buttons.findIndex(b => b === event.target);
      const delta = event.key === "ArrowUp" ? -1 : 1;
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + delta + buttons.length) % buttons.length;
      buttons[next]?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div ref={container} className="reader-ai" data-phase={ai?.phase} data-visible={!!visibleItems(ai).length}
      onKeyDown={onKey}>
      <button type="button" className="reader-ai-primary" disabled={!enabled || unavailable}
        aria-label={label} title={title} aria-description={title} data-action={action} onClick={() => send(action)}>
        <Icon name={icons[action]} />
        <span>{label}</span>
        {!running && action !== "retry" && ai && ai.total > 0 && <span>{generated}/{ai.total}</span>}
        {running && <small>{progress}</small>}
      </button>
      {actions.length > 0 && (
        <button className="reader-ai-toggle" type="button" ref={toggle} disabled={!enabled}
          aria-haspopup="menu" aria-label={t.menu} title={t.menu} aria-expanded={expanded}
          onClick={() => setOpen(!open)}>
          <Icon name="chevron-down" />
        </button>
      )}
      <span role="status" className="reader-ai-live">{running ? label : coverage}</span>
      {expanded && (
        <div ref={menu} className="reader-ai-menu" role="menu" aria-label={t.menu}>
          <div className="reader-ai-info">
            <strong>{ai?.transfer ? t.external : ai?.model || t.generate}</strong>
            {coverage && <span>{coverage}</span>}
          </div>
          {actions.map(name => (
            <button type="button" role="menuitem" data-action={name} key={name}
              onClick={() => { toggle.current?.focus(); send(name); }}>
              <Icon name={icons[name]} />{name === "retry" && ai?.overview === "retry" ? t.retryGuide : t[name]}
              {name === "confirmation" && <span className="reader-confirm-state" data-direct={direct}>{direct ? t.on : t.off}</span>}
            </button>
          ))}
        </div>
      )}
      {!expanded && enabled && notice && notice !== dismissed && (
        <div className="reader-ai-notice" role="status">
          <Icon name={ai?.phase === "error" || failure ? "warning" : "info"} />
          <span>{notice}</span>
          <IconButton icon="close" label={t.close} onClick={() => setDismissed(notice)} />
        </div>
      )}
    </div>
  );
}
