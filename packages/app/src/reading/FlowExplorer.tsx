import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AiAction, ReadingAi } from "@tracer/core";
import { Icon, IconButton } from "../ui/Icon";
import { ProjectCanvas } from "./ProjectCanvas";
import type { ViewHistory } from "./state";

type State = NonNullable<ReadingAi["architecture"]>;
type Catalog = NonNullable<NonNullable<State["report"]>["catalog"]>;
type Item = Catalog["items"][number];
type Scene = NonNullable<Item["detail"]>;
type Actor = Scene["events"][number]["to"];
type Mode = "sequence" | "chart" | "steps";
type Navigate = (id: string, tab?: "flow" | "calls") => void;
type Props = {
  history: ViewHistory; state: State; catalog: Catalog; auto: boolean; enabled: boolean; running: boolean;
  send: (action: AiAction, id?: string) => void; navigate: Navigate; en: boolean; memory: FlowMemory;
};
export class FlowMemory {
  set<K extends keyof FlowMemory>(key: K, value: FlowMemory[K]) {
    Object.assign(this, { [key]: value });
    return value;
  }
  view?: "main" | "business" | "architecture"; item?: string; drill?: string; mode?: Mode;
  scroll?: { key: string; left: number; top: number; zoom: number; expanded: boolean; selected?: number };
};

const number = (i: number) => String(i + 1).padStart(2, "0");
const shortName = (s: string) => s.split(/\.|::/).at(-1) || s;

export function retryLabel(state: Props["state"], en: boolean, id?: string) {
  const entry = state.retries?.find(r => r.id === id);
  if (!entry) return "";
  const stage = entry.links ? en ? "Repairing links" : "自动补连线" : "";
  const attempt = entry.attempt ? (en ? "Retry " : "自动重试 ") + entry.attempt + "/" + entry.limit : "";
  return [stage, attempt].filter(Boolean).join(" · ");
}

export function FlowExplorer({ catalog, auto, state, enabled, running, send, navigate, en, history, memory }: Props) {
  const [selected, select] = useState(memory.item);
  const [drill, setDrill] = useState(memory.drill);
  const [mode, setMode] = useState<Mode>(memory.mode ?? "sequence");
  const [filter, setFilter] = useState("");
  const [wide, setWide] = useState(false);
  const { items } = catalog;
  const done = items.filter(i => i.detail && !i.detail.linksPending).length;
  const current = items.findIndex(i => i.id === selected);
  const item = items[current];
  const child = item?.drills.find(d => d.node === drill);
  const scene = child?.scene ?? item?.detail;
  const locked = !enabled || running;
  const active = items.find(i => i.id === state.activeFlow);
  const live = (i: Item) => state.activeFlows?.includes(i.id) || active?.id === i.id;
  const ready = (i: Item) => live(i) ? retryLabel(state, en, i.id) || (en ? "Generating" : "生成中") : i.detail?.linksPending ? en ? "Links pending" : "待补连线" :
    state.failedFlows?.includes(i.id) ? en ? "Retry" : "待重试" : i.detail ? en ? "Saved" : "已生成" : en ? "Pending" : "待生成";
  function open(i?: Item, generate = false) {
    select(memory.set("item", i?.id));
    setDrill(memory.set("drill", undefined));
    if (!i || i.detail || !enabled) return;
    if (running) {
      if ((state.queueTotal ?? 0) > 1) send("architectureVisit", i.id);
      return;
    }
    if (generate) send("architectureFlow", i.id);
    else if (auto && state.phase === "idle") send("architectureVisit", i.id);
  }
  function expand(node: string) {
    setDrill(memory.set("drill", node));
    if (!item?.drills.some(d => d.node === node) && !locked) send("architectureDrill", node);
  }
  useEffect(() => {
    if (!wide) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") setWide(false); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [wide]);
  const batch = <button className="tier-primary" type="button" disabled={locked} data-action="architectureBatch"
    onClick={() => send("architectureBatch", item && !item.detail ? item.id : undefined)}>
    <Icon name="run-all" />{en ? "Fill missing" : "连续补齐"} {items.length - done}</button>;
  const visible = items.filter(i => [i.title, i.summary, i.entry].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  return <section className="tier" data-wide={wide}>
    {!item ? <div className="tier-list">
      <header className="tier-line">
        <strong>{en ? "Main flows" : "主流程目录"}</strong>
        <span>{done} / {items.length} {en ? "saved" : "已生成"}{state.failedFlows?.length ? " · " + state.failedFlows.length + (en ? " failed" : " 条待重试") : ""}</span>
        <div className="tier-spacer" />
        <button type="button" disabled={locked} data-action="architectureMain" onClick={() => send("architectureMain")}>
          <Icon name="refresh" />{en ? "Discover again" : "重新识别"}</button>
        {done < items.length && batch}
      </header>
      <div className="tier-hint">{auto ? en ? "Select a flow to analyze it. Code excerpts require separate approval." :
        "自动模式下选中一条即可生成，深入步骤发送源码片段前会另行确认。" :
        en ? "Select a flow to generate its sequence, chart and steps. Then explore any step." :
          "按需生成时序图、流程图和详细步骤，再选择感兴趣的步骤深入分析。"}</div>
      <div className="tier-line tier-summary">
        <span>{catalog.model} · {en ? "Files" : "文件"} {catalog.sampled}/{catalog.files}
          {catalog.partial ? en ? " · Partial evidence" : " · 部分线索" : ""}</span>
        <div className="tier-spacer" />
        <label><Icon name="search" /><input aria-label={en ? "Filter flows" : "筛选流程"} placeholder={en ? "Flow or entry" : "搜索流程或入口"}
          value={filter} onChange={e => setFilter(e.currentTarget.value)} /></label>
      </div>
      {items.map((i, index) => !visible.includes(i) ? null :
        <div className="tier-entry" key={i.id} data-ready={!!i.detail} data-live={live(i)} data-failed={i.detail?.linksPending || state.failedFlows?.includes(i.id)}>
          <button className="tier-entry-title" type="button" onClick={() => open(i)}>
            <b>{number(index)}</b><strong>{i.title}</strong>
            <span><Icon name={state.failedFlows?.includes(i.id) ? "warning" : live(i) ? "loading" : i.detail ? "pass" : "circle-outline"} />{ready(i)}</span>
          </button>
          <p>{i.summary}</p>
          <footer className="tier-line">
            <code title={i.entry}><Icon name="symbol-method" /> {i.entry}</code>
            <div className="tier-spacer" />
            {i.detail?.linksPending && !live(i) && <button type="button" disabled={locked} data-action="repairLinks" onClick={() => send("architectureFlow", i.id)}>
              {en ? "Repair links" : "补连线"}</button>}
            {i.detail && !i.detail.linksPending && <span>{i.detail.events.length} {en ? "steps" : "步"}</span>}
            <button type="button" disabled={!i.detail && locked} data-action={i.detail ? "viewFlow" : "architectureFlow"}
              onClick={() => open(i, true)}>
              {i.detail ? en ? "View" : "查看流程" : en ? "Generate" : "AI 生成"}<Icon name="arrow-right" /></button>
          </footer>
        </div>)}
      {!visible.length && <p>{en ? "No matching flows." : "没有匹配的主流程。"}</p>}
    </div> : <>
      <div className="tier-head">
        <div className="tier-line">
          <button type="button" onClick={() => { setWide(false); open(); }}><Icon name="list-ordered" />{en ? "List" : "目录"}</button>
          <select aria-label={en ? "Main flow" : "切换主流程"} value={item.id} onChange={e => open(items.find(i => i.id === e.currentTarget.value))}>
            {items.map((i, index) => <option key={i.id} value={i.id}>{number(index)} · {i.title} · {ready(i)}</option>)}
          </select>
          <IconButton icon="chevron-left" disabled={!current} label={en ? "Previous flow" : "上一条流程"} onClick={() => open(items[current - 1])} />
          <IconButton icon="chevron-right" disabled={current + 1 === items.length} label={en ? "Next flow" : "下一条流程"} onClick={() => open(items[current + 1])} />
          <IconButton icon={wide ? "screen-normal" : "screen-full"} label={wide ? en ? "Restore" : "退出全屏" : en ? "Full screen" : "全屏查看"}
            onClick={() => setWide(!wide)} />
        </div>
        {child && <div className="tier-line tier-back">
          <button type="button" onClick={() => setDrill(memory.set("drill", undefined))}><Icon name="arrow-left" />{en ? "Parent" : "返回主流程"}</button>
          <strong>{child.scene.title}</strong></div>}
        {scene && <>
          <div className="tier-line tier-modes">
            {(["sequence", "chart", "steps"] as const).map((v, i) =>
              <button type="button" key={v} data-mode={v} aria-pressed={mode === v} onClick={() => setMode(memory.set("mode", v) ?? v)}>
                {(en ? ["Sequence", "Flowchart", "Steps"] : ["时序图", "流程图", "详细步骤"])[i]}</button>)}
            <div className="tier-spacer" />
            <IconButton icon="markdown" label={en ? "Flow Markdown" : "本流程 Markdown"} disabled={!enabled} onClick={() => send("architectureDoc", item.id)} />
            <IconButton icon="refresh" disabled={locked} label={child ? en ? "Refresh step" : "重新分析此步骤" : en ? "Refresh flow" : "重新生成此流程"}
              onClick={() => send("architectureRefresh", child?.node ?? item.id)} />
          </div>
          <div className="tier-caption">{scene.graph.caption}</div>
          {scene.linksPending && <div className="tier-line">
            <span>{live(item) ? ready(item) : en ? "Steps saved. Flowchart links need repair." : "时序图与步骤已保存，流程图待补连线。"}</span>
            {!live(item) && <button className="tier-primary" type="button" disabled={locked}
              onClick={() => child ? send("architectureDrill", child.node) : send("architectureFlow", item.id)}>
              {en ? "Repair links" : "补连线"}</button>}
          </div>}
          <div className="tier-meta" title={scene.model + " · " + new Date(scene.time).toLocaleString()}>
            {new Set(scene.events.flatMap(e => [e.from.module, e.to.module])).size} {en ? "modules" : "个模块"} · {scene.events.length} {en ? "steps" : "步"}
            {scene.graph.partial ? en ? " · Partial" : " · 部分线索" : ""} · {en ? "AI inference" : "AI 推断"}
            {wide && running && <span> · {en ? "Generating" : "生成中"}</span>}
          </div>
        </>}
      </div>
      {!scene ? <div className="reader-architecture-start">
        <Icon name="git-merge" /><strong>{item.title}</strong><p>{item.summary}</p><code>{item.entry}</code>
        {live(item) ? <p>{retryLabel(state, en, item.id) || (en ? "Generating in the background…" : "正在后台生成…")}</p> :
          <button type="button" data-action="architectureFlow" disabled={locked} onClick={() => open(item, true)}>
            <Icon name="sparkle" />{en ? "Generate this flow" : "生成此流程"}</button>}
        {items.length - done > 1 && batch}
      </div> : mode === "chart" && scene.linksPending ?
        <div className="reader-architecture-start"><Icon name="git-merge" />
          <p>{live(item) ? en ? "You can view saved steps while links are being repaired." : "正在补连线，可先查看时序图和详细步骤。" :
            en ? "Repair the links above or view the saved steps." : "连线未通过校验。可先查看时序图和详细步骤，或点击上方「补连线」。"}</p>
        </div> : mode === "chart" ? <ProjectCanvas key={scene.key} cacheKey={scene.key} history={history} graph={scene.graph} view="map"
        command={enabled ? req => { if (req.action === "open" && req.id) navigate(req.id); } : undefined} /> :
        <Sequence key={scene.key} {...{ scene, en, enabled, running, navigate, memory }} list={mode === "steps"}
          drills={item.drills} expand={child ? undefined : expand} />}
    </>}
  </section>;
}

type Details = Pick<Props, "en" | "enabled" | "running" | "navigate" | "memory"> & {
  scene: Scene; list: boolean; drills: Item["drills"]; expand?: (node: string) => void;
};
function Sequence({ scene, list, drills, expand, navigate, memory, en, enabled, running }: Details) {
  const { events, graph } = scene;
  const view = useRef<HTMLDivElement>(null);
  const [saved] = useState(() => memory.scroll?.key === scene.key ? memory.scroll : undefined);
  const [zoom, scale] = useState(saved?.zoom ?? 1);
  const [expanded, split] = useState(saved?.expanded ?? false);
  const [width, measure] = useState(0);
  const [selected, select] = useState(saved?.selected);
  const [playing, play] = useState(false);
  const [actor, pick] = useState<string>();
  const drag = useRef<{ x: number; y: number; left: number; top: number } | undefined>(undefined);
  const key = (p: Actor) => expanded ? p.name : p.module;
  const actors = [...new Set(events.flatMap(e => [key(e.from), key(e.to)]))];
  const compact = width > 0 && width < 580 && actors.length <= 4;
  const lane = Math.max(compact ? 84 : 144, Math.min(250, (width - 24) / actors.length));
  const center = (p: Actor) => lane * (actors.indexOf(key(p)) + .5);
  const remember = useCallback(() => {
    const area = view.current;
    if (area) memory.set("scroll", { key: scene.key, zoom, expanded, selected, left: area.scrollLeft, top: area.scrollTop });
  }, [memory, scene.key, zoom, expanded, selected]);
  useLayoutEffect(() => {
    const area = view.current;
    if (!area || list) return;
    const observer = new ResizeObserver(() => measure(area.clientWidth));
    observer.observe(area);
    measure(area.clientWidth);
    if (saved) area.scrollTo(saved.left, saved.top);
    return () => observer.disconnect();
  }, [list, saved]);
  useLayoutEffect(() => { remember(); }, [remember, list]);
  useEffect(() => {
    if (!playing || list) return;
    const timer = window.setTimeout(() => {
      if (selected === events.length - 1) play(false);
      else select((selected ?? -1) + 1);
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [playing, selected, list, events.length]);
  useLayoutEffect(() => {
    if (selected === undefined || list) return;
    const area = view.current;
    const message = area?.querySelector<HTMLElement>('[data-event="' + selected + '"]');
    if (!message || !area) return;
    const b = message.getBoundingClientRect(), a = area.getBoundingClientRect();
    if (b.top < a.top + 62 || b.bottom > a.bottom - 10) area.scrollTop += b.top - a.top - 76;
    if (b.left < a.left || b.right > a.right) area.scrollLeft += (b.left + b.right - a.left - a.right) / 2;
  }, [selected, list, expanded]);
  function choose(index?: number) {
    pick(undefined);
    play(false);
    select(index);
  }
  function detail(i: number) {
    const event = events[i], n = graph.nodes[i];
    if (!event || !n) return null;
    const ready = drills.some(d => d.node === event.node);
    return <div className="tier-detail" key={event.node}>
      <div className="tier-line">
        <b>{number(i)}</b><strong>{n.label}</strong><div className="tier-spacer" />
        {!list && <IconButton icon="close" label={en ? "Close" : "关闭"} onClick={() => choose()} />}
      </div>
      <code>{event.from.name}{event.from.name !== event.to.name ? " → " + event.to.name : ""}</code>
      <p>{n.hint}</p>
      {event.control && <p>{event.control}</p>}
      {event.input && <p><b>{en ? "Input" : "输入"}</b> {event.input}</p>}
      {event.output && <p><b>{en ? "Output" : "输出"}</b> {event.output}</p>}
      <div className="tier-meta">{event.source ? en ? "Static call" : "静态调用" : en ? "Inferred" : "AI 推断"} · {n.detail}</div>
      <div className="tier-line">
        {event.source && <button type="button" disabled={!enabled} onClick={() => event.source && navigate(event.source)}>{en ? "Call site" : "调用位置"}</button>}
        <button type="button" disabled={!enabled} onClick={() => navigate(n.id)}>{en ? "Definition" : "源码"}</button>
        <button type="button" disabled={!enabled} onClick={() => navigate(n.id, "flow")}>{en ? "Guide" : "代码导读"}</button>
        <button type="button" disabled={!enabled} onClick={() => navigate(n.id, "calls")}>{en ? "Calls" : "调用关系"}</button>
        {expand && <button type="button" data-action="architectureDrill" disabled={!enabled || (running && !ready)}
          onClick={() => { play(false); expand(n.id); }}><Icon name={ready ? "list-tree" : "sparkle"} />
          {ready ? en ? "View substeps" : "查看子步骤" : en ? "Explore step" : "深入此步骤"}</button>}
      </div>
    </div>;
  }
  if (list) return <div className="tier-steps">{events.map((_,i) => detail(i))}</div>;
  return <>
    <div className="tier-tools tier-line">
      <IconButton icon={playing ? "debug-pause" : "play"} label={playing ? en ? "Pause" : "暂停" : en ? "Play steps" : "逐步播放"}
        onClick={() => { pick(undefined); if (!playing && (selected === undefined || selected === events.length - 1)) select(0); play(!playing); }} />
      <IconButton icon="chevron-left" disabled={!selected} label={en ? "Previous step" : "上一步"} onClick={() => choose((selected ?? 1) - 1)} />
      <span>{selected === undefined ? "–" : selected + 1} / {events.length}</span>
      <IconButton icon="chevron-right" disabled={selected === events.length - 1} label={en ? "Next step" : "下一步"} onClick={() => choose((selected ?? -1) + 1)} />
      <button type="button" onClick={() => { split(!expanded); pick(undefined); }}><Icon name={expanded ? "symbol-method" : "package"} />
        {expanded ? en ? "Functions" : "函数" : en ? "Modules" : "模块"}</button>
      <div className="tier-spacer" />
      <IconButton icon="remove" label={en ? "Zoom out" : "缩小"} onClick={() => scale(Math.max(.4, zoom - .1))} />
      <button type="button" title={en ? "Reset zoom" : "重置缩放"} onClick={() => scale(1)}>{Math.round(zoom * 100)}%</button>
      <IconButton icon="add" label={en ? "Zoom in" : "放大"} onClick={() => scale(Math.min(2, zoom + .1))} />
      <IconButton icon="screen-normal" label={en ? "Fit width" : "适应宽度"} onClick={() => scale(Math.max(.25, Math.min(1, width / (lane * actors.length + 26))))} />
    </div>
    <div className="tier-scroll" ref={view} onScroll={remember} onPointerDown={e => {
      if (e.pointerType !== "mouse" || e.button || (e.target as HTMLElement).closest("button")) return;
      const area = e.currentTarget;
      area.setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX, y: e.clientY, left: area.scrollLeft, top: area.scrollTop };
    }} onPointerMove={e => {
      const d = drag.current;
      if (d) e.currentTarget.scrollTo(d.left + d.x - e.clientX, d.top + d.y - e.clientY);
    }} onLostPointerCapture={() => { drag.current = undefined; }}>
      <div className="tier-sequence" data-compact={lane < 120} style={{ width: actors.length * lane, zoom }}>
        <div className="tier-actors">
          {actors.map((name,i) => <button type="button" key={name} title={name} data-tone={i % 4} aria-pressed={name === actor}
            onClick={() => { choose(); pick(actor === name ? undefined : name); }}>
            <Icon name={expanded ? "symbol-method" : "package"} /><strong>{shortName(name)}</strong>
          </button>)}
        </div>
        <div className="tier-lanes">
          {actors.map((name,i) => <span key={name} style={{ left: (i + .5) * lane }} data-tone={i % 4} />)}
          {events.map((event, i) => {
            const a = center(event.from), b = center(event.to);
            const local = a === b;
            const w = local ? Math.min(140, lane - 2) : Math.abs(b - a);
            const x = local ? a - w / 2 : Math.min(a,b);
            const label = graph.nodes[i]?.label;
            const outgoing = graph.edges.filter(e => e.from === event.node);
            const condition = event.control ?? (outgoing.length > 1 ? outgoing.map(e => e.label).filter(Boolean).join(" / ") : "");
            const connected = !actor || key(event.from) === actor || key(event.to) === actor;
            return <div key={event.node} className="tier-row" data-selected={selected === i} data-muted={!connected}>
              {condition && <div className="tier-control" title={condition} style={{ left: x + w / 2, maxWidth: Math.min(140, w) }}>{condition}</div>}
              <button type="button" className="tier-msg" data-event={i} data-kind={event.kind} data-back={a > b} data-local={local}
                style={{ left: x, width: w }} title={event.from.name + " → " + event.to.name + "\n" + label}
                onClick={() => choose(i === selected ? undefined : i)} onDoubleClick={() => { if (enabled) navigate(event.node, "flow"); }}>
                <span><b>{number(i)}</b>{label}</span>
                <code>{event.kind === "return" ? en ? "return" : "返回" : shortName(event.to.name)}</code>
                <i />
              </button>
            </div>;
          })}
        </div>
      </div>
    </div>
    {selected !== undefined ? detail(selected) : actor ?
      <div className="tier-detail"><div className="tier-line"><strong>{actor}</strong><div className="tier-spacer" />
        <IconButton icon="close" label={en ? "Close" : "关闭"} onClick={() => pick(undefined)} /></div>
        {events.map((e, i) => (key(e.from) === actor || key(e.to) === actor) &&
          <button type="button" key={e.node} onClick={() => choose(i)}>{number(i)} · {graph.nodes[i]?.label}</button>)}</div> :
      <footer className="tier-foot">{en ? "Select an arrow for details · double-click for code" : "单击箭头查看说明与子步骤 · 双击进入代码导读"}</footer>}
  </>;
}
