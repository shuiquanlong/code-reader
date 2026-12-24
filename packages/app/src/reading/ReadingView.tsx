import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { ReadingFocus, ThemeName, WalkAction } from "@tracer/core";
import type { VSCodeHost } from "../host/VSCodeHost";
import { Icon } from "../ui/Icon";
import { ReadingCanvas } from "./ReadingCanvas";
import { ReadingAiToolbar } from "./ReadingAiToolbar";
import { GuideButton } from "./ReadingUsage";
import { ReadingHint } from "./ReadingHint";
import { ReadingPlayer, ReaderPager, type WalkSpeed } from "./ReadingPlayer";
import { Labels, labels } from "./labels";
import { visibleItems } from "./summary";
import { canNavigate, initialState, receive, stampOf, ViewHistory } from "./state";
import "./reading.css";

function applyTheme(theme: ThemeName, native: boolean) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.native = String(native);
}

type Props = { host: VSCodeHost; theme: ThemeName; native?: boolean };

export function ReadingView({ host, theme, native = false }: Props) {
  const [state, dispatch] = useReducer(receive, initialState);
  const [history] = useState(() => new ViewHistory());
  const [failure, setFailure] = useState("");
  const { snapshot, pinned, busy, cursor, notice, stamp, walk, speed, followWalk, ai, hintRevision } = state;
  const root = useRef<HTMLElement>(null);
  const t = labels(snapshot?.language);
  const page = snapshot?.page;
  const showPager = page && (page.count > 1 || page.truncated);
  const enabled = canNavigate(state);
  const diagram = snapshot?.diagram;

  useLayoutEffect(() => {
    applyTheme(theme, native);
    return host.onThemeChanged(applyTheme);
  }, [host, theme, native]);
  useEffect(() => {
    const off = host.on(event => {
      if (event.type === "readingSnapshot") setFailure("");
      dispatch(event);
    });
    void host.call("readingReady", {}).catch(() => setFailure("无法连接编辑器，请重新开启跟随。"));
    return off;
  }, [host]);

  const reveal = useCallback((target: ReadingFocus) => {
    if (!enabled || !snapshot) return;
    void host.call("revealNode", { ...stampOf(snapshot), ...target }).catch(() => setFailure(t.revealFailure));
  }, [host, enabled, snapshot, t]);

  const changePage = useCallback((index: number) => {
    if (!enabled || !snapshot) return;
    void host.call("readingPage", { ...stampOf(snapshot), index }).catch(() => setFailure(t.actionFailure));
  }, [host, enabled, snapshot, t]);
  const act = useCallback((action: WalkAction) => {
    if (!enabled || !snapshot?.canWalk) return;
    void host.call("walk", { ...stampOf(snapshot), action }).catch(() => setFailure(t.actionFailure));
  }, [host, enabled, snapshot, t]);
  function changeSpeed(value: WalkSpeed) {
    if (!enabled || !snapshot?.canWalk) return;
    void host.call("walkSpeed", { ...stampOf(snapshot), speed: value }).catch(() => setFailure(t.actionFailure));
  }

  useEffect(() => {
    if (!snapshot?.measure || snapshot.diagram || !enabled) return;
    const frame = requestAnimationFrame(() => {
      void host.call("readingFrame", {
        ...stampOf(snapshot), viewKey: snapshot.viewKey, focus: cursor, zoom: 1, fitCount: history.fitCount,
      }).catch(() => undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [snapshot, cursor, host, enabled, history]);

  function pin() {
    if (!stamp) return;
    void host.call("pinReading", { ...stamp, pinned: !pinned }).catch(() => setFailure(t.pinFailure));
  }

  function sourceLine(position: ReadingFocus | null) {
    if (!position) return;
    return snapshot?.sources.find(s => s.nodeId === position.nodeId)?.spans
      .find(s => s.spanIndex === (position.spanIndex ?? 0))?.line;
  }
  const line = sourceLine(cursor);
  const entry = snapshot?.sources.find(source => source.usage);
  const guide = enabled && ai?.visible && (ai.guide ?? visibleItems(ai).find(item => item.nodeId === entry?.nodeId));
  const view = JSON.stringify([snapshot?.viewKey, snapshot?.documentVersion]);
  return (
    <Labels.Provider value={t}>
    <main ref={root} className="reader" aria-busy={busy} lang={snapshot?.language ?? "zh-CN"}
      data-reduced={snapshot?.reducedMotion}>
      <header className="reader-header">
        <div className="reader-breadcrumb">
          <Icon name={diagram ? "symbol-method" : "file-code"} />
          <strong title={snapshot?.title}>{snapshot?.title || t.reader}</strong>
        </div>
        {snapshot && <ReadingAiToolbar key={snapshot.revision} host={host} snapshot={snapshot} ai={ai} enabled={enabled} />}
        <button type="button" className="reader-pin" aria-pressed={pinned} disabled={!enabled && !pinned}
          title={pinned ? t.unlock : t.lock} onClick={pin}>
          <Icon name={pinned ? "lock" : "target"} />{pinned ? t.locked : t.following}
        </button>
      </header>
      {snapshot && (
        <div className="reader-meta">
          <span title={snapshot.fileName}>{snapshot.fileName}</span>
          <span>{line ? t.line(line) : diagram ? t.startLine + snapshot.line : t.file}</span>
          {diagram && !showPager && <span>{t.nodes(page?.total ?? diagram.nodes.length)}</span>}
          {diagram && !snapshot.canWalk && <strong className="reader-static">{t.static}</strong>}
          {guide && <GuideButton key={view} item={guide} usage={entry?.usage} title={snapshot.title} />}
        </div>
      )}
      {showPager && <ReaderPager page={page} changePage={enabled ? changePage : undefined} />}
      {diagram && snapshot ? (
        <>
          <ReadingCanvas key={view} host={host} snapshot={snapshot} diagram={diagram} cursor={cursor}
            history={history} walk={walk} followWalk={followWalk} items={visibleItems(ai)}
            reveal={enabled ? reveal : undefined} changePage={enabled ? changePage : undefined} />
          {snapshot.canWalk && <ReadingPlayer walk={walk} speed={speed} enabled={enabled} cursor={cursor}
            act={act} changeSpeed={changeSpeed} line={sourceLine(walk)} />}
        </>
      ) : snapshot?.symbols.length ? (
        <section className="reader-symbols">
          <h2>{t.symbols}</h2>
          {snapshot.symbols.map(symbol => (
            <button key={symbol.nodeId} type="button" disabled={!enabled} data-summary={symbol.summary}
              aria-description={symbol.summary} onClick={() => reveal({ nodeId: symbol.nodeId })}>
              <Icon name={symbol.kind === "Type" || symbol.kind === "类型" ? "symbol-class" : "symbol-method"} />
              <code title={symbol.summary ? undefined : symbol.name}>{symbol.name}</code>
              <span>{symbol.kind && symbol.kind + " · "}{t.line(symbol.line)}</span>
            </button>
          ))}
        </section>
      ) : (
        <div className="empty"><Icon name="symbol-method" />
          {failure || notice || (busy ? t.busy : t.empty)}
        </div>
      )}
      {(diagram || !!snapshot?.symbols.length) && (failure || notice || busy) && (
        <div className="reader-notice" role="status">
          <Icon name={busy ? "sync" : "info"} />{failure || notice || t.updating}
        </div>
      )}
      {enabled && snapshot?.panelHover !== false && <ReadingHint key={hintRevision} root={root} />}
    </main>
    </Labels.Provider>
  );
}
