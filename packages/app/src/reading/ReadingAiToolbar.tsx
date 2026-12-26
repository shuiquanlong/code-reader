import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AiAction, AiModule, ProjectState, ReadingAi, ReadingSnapshot } from "@tracer/core";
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
  if (ai.phase === "idle" && !ai.total) return "generate";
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
      if (paged && !ai.allPages && ai.mode !== "off") actions.push("whole");
      if (ai.enhanced) actions.push("context", "automation");
      actions.push("local", "model", "copy");
      if (ai.enhanced) actions.push("remote", "forgetRemote", "cacheSettings", "cache");
      if (ai.failed) actions.push("copyFailed");
      actions.push("paste", "file");
      if (ai.items.length || ai.insights?.length || ai.outline) actions.push(ai.visible ? "hide" : "show");
      if (!ai.transfer && ai.mode !== "off") {
        if (ai.pending && (ai.phase !== "idle" || ai.items.length)) actions.push("continue");
        if (ai.failed || ai.phase === "error") actions.push("retry");
        if (ai.items.length || ai.phase === "done") actions.push("regenerate");
      }
      if (ai.items.length || ai.outline || ai.insights?.length || ai.phase === "done" || ai.failed || ai.waiting) actions.push("clear");
      actions.push("confirmation");
    }
  }
  if (ai.authorized) actions.push("revoke");
  return actions;
}

const icons: Record<AiAction, string> = {
  analyze: "sparkle", refreshAnalysis: "sync", visit: "eye", stopAnalysis: "stop-circle", moduleAuto: "zap",
  generate: "sparkle", cancel: "stop-circle", continue: "play", retry: "refresh", regenerate: "sync",
  hide: "eye-closed", show: "eye", clear: "trash", revoke: "shield", model: "versions",
  local: "server", copy: "copy", copyFailed: "files", paste: "clippy", file: "folder-opened",
  confirmation: "settings-gear", whole: "book",
  automation: "settings-gear", context: "references", outline: "type-hierarchy", hover: "eye",
  classes: "symbol-class", clearClasses: "trash",
  architecture: "organization", architectureBusiness: "list-tree", architectureFill: "run-all", architectureMain: "git-merge", architectureFlow: "run", architectureBatch: "run-all", architectureRefresh: "refresh",
  architectureDrill: "inspect", architectureVisit: "eye", architectureCancel: "stop-circle", architectureSetup: "folder-opened", architectureDoc: "markdown",
  architectureSource: "go-to-file", cacheSettings: "folder-opened",
  leave: "close", remote: "cloud", forgetRemote: "trash", cache: "clear-all",
};

type Props = {
  host: VSCodeHost;
  snapshot: ReadingSnapshot;
  ai?: ReadingAi;
  enabled: boolean;
  tab?: AiModule;
  project?: ProjectState;
};

export function ReadingAiToolbar({ host, snapshot, ai, enabled, tab = "flow", project }: Props) {
  const labels = useContext(Labels);
  const t = labels.ai;
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [failure, setFailure] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const en = snapshot.language === "en";
  const flow = tab === "flow", classes = tab === "classes", architecture = tab === "architecture";
  const info = tab === "calls" ? ai?.callsAnalysis : tab === "map" ? ai?.mapAnalysis : undefined;
  const graph = flow || architecture ? undefined : project?.[tab];
  const arch = ai?.architecture;
  const scoped = !!snapshot.page && snapshot.page.count > 1;
  const legacy = primaryAction(ai);
  const running = flow ? ai?.phase === "running" : classes ? !!ai?.classJob :
    architecture ? !!arch && !["idle", "loading", "error"].includes(arch.phase) : !!info?.startedAt;
  const guide = flow && !!snapshot.fileGuide;
  const advanced = !!ai?.enhanced;
  const available = flow ? ai?.phase !== "unavailable" : architecture ? !!arch?.root && !arch.blocked && arch.phase !== "loading" :
    project?.phase === "ready" && !!graph?.nodes.length && !snapshot.macros?.active;
  const unavailable = !ai || (!running && !available);
  const completed = guide ? ai?.phase === "done" && !ai.pending : flow ? !!ai?.outline && !!ai.items.length && !ai.pending && !ai.failed &&
    ai.phase === "done" && (!scoped || ai.allPages) :
    classes ? ai?.classGuide?.key === graph?.classKey && ai?.classGuide?.rows.some(row => row.nodeId === "overview") :
    architecture ? !!arch?.report?.catalog && arch.report.hasArchitecture !== false && arch.report.diagrams.length > 1 : !!info?.text;
  const action: AiAction = running ? flow ? "cancel" : "stopAnalysis" :
    flow && (!advanced || ai?.waiting) ? legacy : "analyze";
  const actions = flow && !guide ? menuActions(ai, scoped) : [] as AiAction[];
  if (advanced) {
    if (!flow || guide) {
      if (guide && !running) {
        if (!snapshot.macros?.active) actions.push("remote", "forgetRemote", "confirmation");
        actions.push("cache");
      }
      if (classes && ai.classGuide && !running) actions.push("clearClasses");
      if (architecture && arch) {
        if (!running) {
          if (arch.report?.catalog?.items.some(item => !item.detail || item.detail.linksPending)) actions.push("architectureBatch");
          if (arch.report?.catalog?.items.some(item => item.detail)) actions.push("architectureRefresh");
          actions.push("architecture", "architectureMain", "architectureBusiness");
        }
        if (arch.report) actions.push("architectureDoc");
      }
      actions.push("cacheSettings");
      if (ai.authorized && snapshot.fileName) actions.push("revoke");
    }
    if (flow && !guide && !unavailable && !running && !ai.waiting) actions.unshift("generate", "outline");
    if (!unavailable && !running) actions.unshift("refreshAnalysis");
    if (arch?.root || project?.root || !unavailable) actions.unshift("moduleAuto");
  }
  if (flow && !guide && !snapshot.diagram && ai?.enhanced && ai.phase === "unavailable" && ai.authorized)
    actions.push("remote", "forgetRemote", "cacheSettings", "cache");
  const expanded = open && enabled && actions.length > 0;
  const job = classes ? ai?.classProgress : flow ? ai : undefined;
  const progress = job?.batches ? " " + job.batch + "/" + job.batches : "";
  const label = action === "generate" && scoped ? t.page
    : action === "retry" && ai?.overview === "retry" ? t.retryGuide
    : action === "cancel" && ai?.overview === "running" ? t.synthesizing + " · " + t.cancel
    : action === "retry" && ai?.failed ? t.retryCount(ai.failed)
    : running ? t.busy + progress + " · " + t.cancel : t[action];
  const generated = ai ? Math.max(0, ai.total - ai.pending - ai.failed) : 0;
  const coverage = flow && ai && ai.total > 0 ? t.coverage(generated, ai.total, ai.failed) : "";
  const direct = ai?.skipConfirmation === true;
  const purpose = guide ? snapshot.fileGuide?.typeId
    ? en ? "Explain this type and its members" : "批量补齐当前类型及其成员的职责"
    : en ? "Explain types and functions in this file" : "批量补齐当前文件中类型、函数与字段的职责" : flow ? en ? "Summary + overview · Fill missing results" : "摘要 + 概要 · 只补缺少的内容" :
    tab === "calls" ? en ? "Upstream and downstream calls" : "归纳上下游调用链" :
    tab === "map" ? en ? "Directory roles and dependencies" : "归纳目录职责与模块关系" :
    classes ? t.classes : t.architectureFill;
  const title = unavailable ? flow ? ai?.message || t.unavailable :
    snapshot.macros?.active && !architecture ? (en ? "Disable macro filtering first." : "请先关闭宏筛选。") :
    (en ? "Waiting for the project view to be ready." : "请先准备好当前项目视图。")
    : [label, purpose, ai?.autoModel ?? ai?.model, ai?.phase !== "idle" && coverage,
      direct && ai?.mode === "manual" && ["generate", "regenerate", "retry", "continue"].includes(action) && t.direct].filter(Boolean).join("\n");
  // Statement failures have an inline retry action below the mode switch.
  const inline = snapshot.diagram && ai?.phase === "error" && ai.failed > 0;
  const notice = failure ? t.failure : flow && !inline && !(unavailable && snapshot.diagram) ? ai?.message : undefined;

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
    if (!enabled || !ai || (unavailable && !actions.includes(request))) return;
    if (request === "analyze" && completed && (!flow || ai.visible)) { setOpen(true); return; }
    setOpen(false);
    setDismissed(undefined);
    setFailure(false);
    void host.call("readingAi", { ...stampOf(snapshot), viewKey: snapshot.viewKey, action: request,
      ...["moduleAuto", "analyze", "refreshAnalysis", "stopAnalysis"].includes(request) ? {
        module: tab, generation: project?.generation, classKey: classes ? graph?.classKey : undefined,
      } : request === "clearClasses" ? { classKey: graph?.classKey } : {} })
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
    <div ref={container} className="reader-ai" data-auto={!!ai?.moduleAuto} data-module={tab} data-phase={running ? "running" : "idle"} data-visible={!!visibleItems(ai).length}
      onKeyDown={onKey}>
      <button type="button" className="reader-ai-primary" disabled={!enabled || unavailable}
        aria-label={label} title={title} aria-description={title} data-action={action} onClick={() => send(action)}>
        <Icon name={icons[action]} />
        <span className="reader-ai-label">{label}</span>
        {ai?.moduleAuto && !running && <span className="reader-auto-on" title={t.moduleAuto}>{en ? "Auto" : "自动"}</span>}
        {flow && !running && action !== "retry" && ai && ai.total > 0 && <span>{generated}/{ai.total}</span>}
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
            <strong>{labels.project[tab]} · {t.analyze}</strong>
            <span>{purpose}</span>
            {(ai?.autoModel || ai?.model) && <span>{ai.autoModel || ai.model}</span>}
            {flow && ai?.localResult && <span>{snapshot.language === "en" ? "Loaded from local storage" : "已从本地恢复"}</span>}
            {flow && ai?.enhanced && !ai.moduleAuto && <span>{ai.mode === "off" ? t.off : !guide && ai.mode === "hover" ? t.hover :
              !guide && ai.mode === "auto" ? (snapshot.language === "en" ? "Prewarm first batch" : "仅预热首批") : snapshot.language === "en" ? "Manual" : "手动生成"}</span>}
            {coverage && <span>{coverage}</span>}
          </div>
          {actions.map(name => (
            <button type="button" role={name === "moduleAuto" ? "menuitemcheckbox" : "menuitem"} aria-checked={name === "moduleAuto" ? !!ai?.moduleAuto : undefined} data-action={name} key={name}
              onClick={() => { toggle.current?.focus(); send(name); }}>
              <Icon name={icons[name]} />{name === "retry" && ai?.overview === "retry" ? t.retryGuide :
                architecture && name === "refreshAnalysis" ? en ? "Rebuild architecture and directory" : "重新生成架构与流程目录" : t[name]}
              {name === "moduleAuto" && <span className="reader-confirm-state" data-direct={!!ai?.moduleAuto}>{ai?.moduleAuto ? t.on : t.off}</span>}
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
