import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ReadingFocus, ThemeName, WalkAction } from "@tracer/core";
import type { VSCodeHost } from "../host/VSCodeHost";
import { Icon, IconButton } from "../ui/Icon";
import { FileGuide } from "./FileGuide";
import { ReadingCanvas } from "./ReadingCanvas";
import { BusinessCanvas, ContextGuide, FunctionModes, visibleOutline } from "./BusinessView";
import { ReadingMacros } from "./ReadingMacros";
import { ReadingAiToolbar } from "./ReadingAiToolbar";
import { FlowMemory } from "./FlowExplorer";
import { ReadingArchitecture } from "./ReadingArchitecture";
import { Elapsed } from "./Elapsed";
import { GuideButton } from "./ReadingUsage";
import { ReadingHint } from "./ReadingHint";
import { ReadingPlayer, ReaderPager, type WalkSpeed } from "./ReadingPlayer";
import { initializerChoices, ProjectDefinitions } from "./ProjectDefinition";
import { ReadingProject, ReadingTabs, type ProjectCommand, type ReadingTab } from "./ReadingProject";
import { Labels, labels } from "./labels";
import { visibleItems } from "./summary";
import { canNavigate, initialState, receive, stampOf, ViewHistory } from "./state";
import "./reading.css";
import "./project.css";
import "./flowExplorer.css";

function applyTheme(theme: ThemeName, native: boolean) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.native = String(native);
}

type Props = { host: VSCodeHost; theme: ThemeName; native?: boolean };

export function ReadingView({ host, theme, native = false }: Props) {
  const [state, dispatch] = useReducer(receive, initialState);
  const [history] = useState(() => new ViewHistory());
  const [flowMemory] = useState(() => new FlowMemory());
  const [projectHistory] = useState(() => new ViewHistory());
  const [selectedTab, setSelectedTab] = useState<ReadingTab>("flow");
  const [detailKey, setDetailKey] = useState<string>();
  const [failure, setFailure] = useState("");
  const { snapshot, pinned, busy, cursor, stamp, walk, speed, followWalk, ai, hintRevision } = state;
  const root = useRef<HTMLElement>(null);
  const t = labels(snapshot?.language);
  const page = snapshot?.page;
  const showPager = page && (page.count > 1 || page.truncated);
  const enabled = canNavigate(state);
  const diagram = snapshot?.diagram;
  const { project } = state;
  const tab = project ? selectedTab : "flow";
  const notice = tab === "architecture" ? undefined : state.notice;
  const inFlow = tab === "flow";
  const en = snapshot?.language === "en";
  const mode = ai?.mode;
  const items = visibleItems(ai);
  const outline = visibleOutline(ai);
  const overview = !!outline && detailKey !== outline.key;
  const narration = walk ? items.find(item => item.nodeId === walk.nodeId && item.spanIndex === walk.spanIndex)
    ?? items.find(item => item.nodeId === walk.nodeId && item.spanIndex === undefined) : undefined;

  useEffect(() => {
    const area = root.current;
    if (!area || !enabled || !inFlow || !snapshot || snapshot.panelHover === false || overview || !mode || !["auto", "hover"].includes(mode)) return;
    let active: string | undefined;
    const notify = (action: "hover" | "leave", nodeId: string) => {
      void host.call("readingAi", { ...stampOf(snapshot), action, nodeId, viewKey: snapshot.viewKey }).catch(() => undefined);
    };
    const update = (next?: string) => {
      if (active === next) return;
      if (active) notify("leave", active);
      if (next) notify("hover", next);
      active = next;
    };
    const over = (event: PointerEvent) => update(event.target instanceof Element
      ? event.target.closest<HTMLElement>(".reader-card[data-node-id]")?.dataset.nodeId : undefined);
    const leave = () => update();
    area.addEventListener("pointerover", over);
    area.addEventListener("pointerleave", leave);
    return () => { leave(); area.removeEventListener("pointerover", over); area.removeEventListener("pointerleave", leave); };
  }, [mode, enabled, inFlow, snapshot, host, overview]);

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

  function openGuide(typeId?: string) {
    if (!enabled || !snapshot) return;
    void host.call("readingGuide", { ...stampOf(snapshot), typeId }).then(ok => {
      if (!ok) setFailure(t.actionFailure);
    }).catch(() => setFailure(t.actionFailure));
  }
  const changePage = useCallback((index: number) => {
    if (!enabled || !snapshot) return;
    void host.call("readingPage", { ...stampOf(snapshot), index }).catch(() => setFailure(t.actionFailure));
  }, [host, enabled, snapshot, t]);
  const act = useCallback((action: WalkAction) => {
    if (!enabled || !snapshot?.canWalk) return;
    void host.call("walk", { ...stampOf(snapshot), action }).catch(() => setFailure(t.actionFailure));
  }, [host, enabled, snapshot, t]);
  useEffect(() => {
    if (overview && walk?.status === "playing") act({ type: "pause" });
  }, [overview, walk?.status, act]);
  const projectAction = useCallback<ProjectCommand>(request => {
    if (!enabled || !snapshot) return;
    setFailure("");
    void host.call("readingProject", {
      ...stampOf(snapshot), viewKey: snapshot.viewKey, ...request,
      generation: request.action === "start" ? undefined : project?.generation,
    }).catch(() => setFailure(t.actionFailure));
  }, [enabled, host, project?.generation, snapshot, t]);
  const definitions = useMemo(() => !project || !enabled || project.phase === "unavailable" ? undefined : ({
    go: (callId: string) => projectAction({ action: "definition", callId }),
    disabled: project.phase === "indexing",
    hints: new Map(project.hints?.map(hint => [hint.callId, hint.text])),
    initializers: initializerChoices(project.hints),
  }), [enabled, project, projectAction]);
  // React to both toolbar navigation and editor jumps. Ignore focus changes
  // inside a function, progress events and changes to the elapsed timer.
  const auto = !!ai?.moduleAuto;
  const graphGeneration = inFlow || tab === "architecture" ? undefined : project?.generation;
  const projectPhase = graphGeneration === undefined ? undefined : project?.phase;
  const classKey = tab === "classes" ? project?.classes?.classKey : undefined;
  const architectureLoading = tab === "architecture" && ai?.architecture?.phase === "loading";
  const hasGraph = tab === "flow" || tab === "architecture" || !!project?.[tab]?.nodes.length;
  useEffect(() => {
    if (!enabled || !snapshot || !project || tab === "flow" || tab === "architecture") return;
    if (project.phase === "idle") {
      void host.call("readingProject", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action: "start", view: tab })
        .catch(() => setFailure(t.actionFailure));
    }
  }, [enabled, project, host, snapshot, tab, t.actionFailure]);
  useEffect(() => {
    if (!snapshot || !enabled || architectureLoading || (projectPhase && projectPhase !== "ready") ||
        !hasGraph || (!auto && tab !== "calls" && tab !== "map") ||
        (tab === "flow" && !snapshot.diagram && !snapshot.fileGuide) || (projectPhase && snapshot.macros?.active)) return;
    const handle = window.setTimeout(() => {
      void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action: "visit",
        module: tab, generation: graphGeneration, classKey }).catch(() => undefined);
    }, auto ? 550 : 0);
    return () => window.clearTimeout(handle);
  }, [auto, enabled, snapshot, host, tab, classKey, graphGeneration, hasGraph, projectPhase, architectureLoading]);

  function switchTab(next: ReadingTab) {
    if (!enabled || !project || tab === next) return;
    if (next !== "flow") {
      if (walk?.status === "playing") act({ type: "pause" });
    }
    setSelectedTab(next);
  }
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
      <header className="reader-header" data-project={!inFlow}>
        {project?.back && <IconButton data-action="back" icon="arrow-left" label={t.project.back}
          disabled={!enabled || project.phase !== "ready"} onClick={() => projectAction({ action: "back" })} />}
        <div className="reader-breadcrumb">
          <Icon name={diagram ? "symbol-method" : snapshot?.fileGuide?.typeId ? "symbol-class" : "file-code"} />
          <strong title={snapshot?.title}>{snapshot?.title || t.reader}</strong>
        </div>
        {snapshot && inFlow && <ReadingMacros snapshot={snapshot} host={host} enabled={enabled} onFailure={() => setFailure(t.actionFailure)} />}
        {snapshot && <ReadingAiToolbar key={snapshot.revision + tab} host={host} snapshot={snapshot} ai={ai} enabled={enabled} tab={tab} project={project} />}
        <button type="button" className="reader-pin" aria-pressed={pinned} disabled={!enabled && !pinned}
          title={pinned ? t.unlock : t.lock} onClick={pin}>
          <Icon name={pinned ? "lock" : "target"} />{pinned ? t.locked : t.following}
        </button>
      </header>
      {project && <ReadingTabs tab={tab} change={switchTab} enabled={enabled} />}
      {inFlow && project?.phase === "indexing" && <div className="reader-index-note" role="status">
        {t.project.indexing} {project.done}{!!project.total && "/" + project.total}
        <IconButton icon="debug-stop" data-action="cancel" label={t.project.cancel} disabled={!enabled}
          onClick={() => projectAction({ action: "cancel", view: "calls" })} />
      </div>}
      <div className="reader-scenes">
        <div id="reader-flow" className="reader-scene" aria-hidden={!inFlow}>
          {snapshot && (
            <div className="reader-meta">
              {diagram || snapshot.fileGuide?.typeId
                ? <button type="button" className="code-back" disabled={!enabled} onClick={() => openGuide()}
                    title={en ? "Back to file overview" : "返回文件概览"}><Icon name="arrow-left" />{snapshot.fileName}</button>
                : <span title={snapshot.fileName}>{snapshot.fileName}</span>}
              {snapshot.parentType && <button type="button" className="code-back" disabled={!enabled}
                title={en ? "Return to type members" : "返回类型成员"} onClick={() => openGuide(snapshot.parentType?.nodeId)}>
                <Icon name="symbol-class" />{snapshot.parentType.name}</button>}
              <span>{line ? t.line(line) : diagram ? t.startLine + snapshot.line : snapshot.fileGuide?.typeId ? (en ? "Type members" : "类型成员") : t.file}</span>
              {diagram && (overview || !showPager) && <span>{t.nodes(overview ? outline.nodes.length : page?.total ?? diagram.nodes.length)}</span>}
              {diagram && !snapshot.canWalk && <strong className="reader-static">{t.static}</strong>}
              {guide && <GuideButton key={view + "/guide"} item={guide} usage={entry?.usage} title={snapshot.title} />}
              {ai && <ContextGuide key={view + "/context"} ai={ai} en={en} />}
              {!diagram && !snapshot.fileGuide && project?.phase === "ready" && project.currentType &&
                <button type="button" className="reader-guide" disabled={!enabled || ai?.phase === "running"}
                  title={project.currentType}
                  onClick={() => { void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action: "context" })
                    .catch(() => setFailure(t.actionFailure)); }}>
                  <Icon name="symbol-class" />{en ? "Explain current type" : "讲解当前类型"}</button>}
            </div>
          )}
          {(diagram || snapshot?.fileGuide) && ai?.functionJob && <div className="reader-function-progress">
            <Elapsed key={ai.functionJob.startedAt} start={ai.functionJob.startedAt} limit={ai.functionJob.timeoutMinutes}
              label={ai.functionJob.kind === "guide" ? en ? "Code guide" : "批量讲解" : ai.functionJob.kind === "combined" ? en ? "Summary + overview" : "摘要 + 概要" : ai.functionJob.kind === "outline" ? en ? "AI flow" : "后台归纳" : en ? "AI summary" : "后台摘要"} en={en} />
          </div>}
          {diagram && snapshot && ai && ai.phase !== "unavailable" && <FunctionModes
            key={snapshot.revision + "/" + (ai.functionJob?.startedAt ?? "")} ai={ai} en={en} enabled={enabled}
            paged={!!showPager} overview={overview} setDetailKey={setDetailKey} request={action => {
              setFailure("");
              void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action })
                .then(ok => { if (!ok) setFailure(t.actionFailure); }, () => setFailure(t.actionFailure));
            }} />}
          {showPager && !overview && <ReaderPager page={page} changePage={enabled ? changePage : undefined} />}
          {diagram && snapshot ? (
            <>
              {overview ? <BusinessCanvas key={outline.key} host={host} snapshot={snapshot} outline={outline}
                cursor={cursor} history={history}
                reveal={enabled ? target => { setDetailKey(outline.key); reveal(target); } : undefined} />
              : <ProjectDefinitions.Provider value={definitions}>
                <ReadingCanvas key={view} host={host} snapshot={snapshot} diagram={diagram} cursor={cursor}
                  history={history} walk={walk} followWalk={followWalk} items={visibleItems(ai)}
                  reveal={enabled ? reveal : undefined} changePage={enabled ? changePage : undefined} />
              </ProjectDefinitions.Provider>}
              {!overview && snapshot.canWalk && <ReadingPlayer walk={walk} speed={speed} enabled={enabled && inFlow} cursor={cursor}
                act={act} changeSpeed={changeSpeed} line={sourceLine(walk)} narration={narration} />}
            </>
          ) : snapshot?.fileGuide ? (
            <FileGuide key={view} snapshot={snapshot} notes={ai?.fileNotes} enabled={enabled}
              open={openGuide} reveal={nodeId => reveal({ nodeId })} />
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
        </div>
        {tab === "architecture" && project && snapshot && <ReadingArchitecture
          history={projectHistory} ai={ai} enabled={enabled} en={en} memory={flowMemory}
          navigate={(nodeId, next) => {
            void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action: "architectureSource", nodeId })
              .then(ok => { if (!ok) setFailure(t.actionFailure); else if (next) switchTab(next); }, () => setFailure(t.actionFailure));
          }}
          send={(action, nodeId) => {
            setFailure("");
            void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action, nodeId })
              .then(ok => { if (!ok) setFailure(t.actionFailure); }, () => setFailure(t.actionFailure));
          }} />}
        {!inFlow && tab !== "architecture" && project && snapshot && <ReadingProject view={tab} project={project} history={projectHistory}
          session={snapshot.sessionId} command={enabled ? projectAction : undefined} ai={ai}
          explain={enabled && tab === "classes" && !snapshot.macros?.active ? (action, nodeId) => {
            setFailure("");
            void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action, nodeId,
              classKey: project.classes?.classKey })
              .then(ok => { if (!ok) setFailure(t.actionFailure); }, () => setFailure(t.actionFailure));
          } : undefined} />}
      </div>
      {(!inFlow || diagram || !!snapshot?.symbols.length) && (failure || notice || busy) && (
        <div className="reader-notice" role="status">
          <Icon name={busy ? "sync" : "info"} />{failure || notice || t.updating}
        </div>
      )}
      {enabled && snapshot?.panelHover !== false && <ReadingHint key={tab + hintRevision} root={root} />}
    </main>
    </Labels.Provider>
  );
}
