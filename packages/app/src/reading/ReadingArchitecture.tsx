import { useContext, useState } from "react";
import { Elapsed } from "./Elapsed";
import type { AiAction, ReadingAi } from "@tracer/core";
import { Icon, IconButton } from "../ui/Icon";
import { Labels } from "./labels";
import { FlowExplorer, FlowMemory, retryLabel } from "./FlowExplorer";
import { ProjectCanvas } from "./ProjectCanvas";
import type { ViewHistory } from "./state";

type Props = {
  history: ViewHistory; ai?: ReadingAi; en: boolean; enabled: boolean;
  memory?: FlowMemory; navigate?: (id: string, tab?: "flow" | "calls") => void;
  send: (action: AiAction, id?: string) => void;
};

export function ReadingArchitecture({ history, ai, en, enabled, send, memory = new FlowMemory(), navigate }: Props) {
  const t = useContext(Labels);
  const [view, setView] = useState<"architecture" | "main" | "business">(memory.view ?? "architecture");
  const [choice, choose] = useState<{ key: string; index: number }>();
  const state = ai?.architecture;
  const root = state?.root;
  const blocked = state?.blocked;
  const reason = blocked === "workspace" ? en ? "Open a project folder in VS Code to scan it." : "请先在 VS Code 中打开项目文件夹。" :
    blocked === "choose" ? en ? "This workspace has multiple folders. Choose the one to scan." : "此工作区有多个文件夹，请选择要扫描的项目。" :
    blocked === "trust" ? en ? "Restricted Mode blocks scanning. Review workspace trust before continuing." :
      "受限模式已阻止扫描。请先核实项目来源，再管理工作区信任。" :
    blocked === "remote" ? en ? "Scanning requires a local folder in a local window." : "全局扫描仅支持本地项目，请在本地窗口打开文件夹。" :
    !root ? !enabled ? en ? "Loading workspace…" : "正在读取工作区…" :
      en ? "Local report storage is unavailable. Reload the window and try again." : "本地报告存储不可用，请重新加载窗口后重试。" : undefined;
  const setup = blocked === "workspace" ? en ? "Open project folder" : "打开项目文件夹" :
    blocked === "trust" ? en ? "Manage workspace trust" : "管理工作区信任" :
    blocked === "choose" ? t.ai.architectureSetup : undefined;
  const report = state?.report;
  const hasArchitecture = !!report && report.hasArchitecture !== false;
  const offset = hasArchitecture ? 1 : 0;
  const business = report?.diagrams.slice(offset) ?? [];
  const businessKey = report?.business?.key ?? report?.key;
  const businessIndex = choice && choice.key === businessKey ? choice.index : 0;
  const main = view === "main";
  const index = view === "business" ? businessIndex : 0;
  const catalog = main ? report?.catalog : undefined;
  const diagram = main ? catalog ? undefined : report?.mainFlow : view === "business" ? business[index] :
    hasArchitecture ? report?.diagrams[0] : undefined;
  const info = main ? report?.mainFlow : view === "business" ? report?.business ?? report : report;
  const views = [
    { id: "architecture", label: en ? "Architecture" : "架构图", icon: "organization" },
    { id: "main", label: en ? "Main flow" : "全局主流程", icon: "git-merge" },
    { id: "business", label: en ? "Business flows" : "业务流程", icon: "list-tree" },
  ] as const;
  const phase = state?.phase;
  const running = phase === "selecting" || phase === "scanning" || phase === "confirming" || phase === "generating";
  const status = phase === "selecting" ? en ? "Waiting for model selection…" : "正在准备模型…" :
    phase === "scanning" ? (en ? "Scanning saved files" : "正在扫描已保存的源码") +
    (state?.total ? " · " + state.done + "/" + state.total : "") :
    phase === "confirming" ? en ? "Awaiting confirmation" : "等待确认发送范围" :
    phase === "generating" ? en ? "Generating in the background. You can close this panel." : "AI 正在后台生成，可以关闭阅读面板。" :
    phase === "loading" ? en ? "Loading saved diagrams…" : "读取本地架构图…" :
    phase === "error" ? state?.message : undefined;
  const key = info?.key + "/" + view + "/" + index;
  const generate = main ? "architectureMain" : view === "business" ? "architectureBusiness" : "architecture";
  const section = state?.section === "mainFlow" ? en ? "Main flow directory" : "主流程目录" :
    state?.section === "business" ? en ? "Business flows" : "业务流程图" : state?.section === "architecture" ? en ? "Architecture" : "架构图" : "";
  const missing = !hasArchitecture || !report?.catalog || !business.length;
  const active = report?.catalog?.items.filter(i => state?.activeFlows?.includes(i.id) || state?.activeFlow === i.id) ?? [];
  return <section className="reader-scene reader-project reader-architecture" data-phase={phase} aria-label={t.project.architecture}>
    <div className="reader-project-status">
      <div className="reader-project-bar">
        <Icon name="root-folder" /><strong title={root}>{root || t.project.architecture}</strong>
        {report && <button type="button" disabled={!enabled} onClick={() => send("architectureDoc")}>
          <Icon name="markdown" />{t.ai.architectureDoc}
        </button>}
        <IconButton icon="folder-opened" label={t.ai.cacheSettings} disabled={!enabled} onClick={() => send("cacheSettings")} />
      </div>
      {!reason && <div className="reader-report-views" role="group" aria-label={en ? "Diagram type" : "图表类型"}>
        {views.map(item => <button type="button" key={item.id} data-view={item.id} aria-pressed={item.id === view}
          disabled={!enabled} onClick={() => setView(memory.set("view", item.id) ?? item.id)}>
          <Icon name={item.icon} />{item.label}
          {report?.catalog && item.id === "main" && <b>{report.catalog.items.length}</b>}
          {business.length > 0 && item.id === "business" && <b>{business.length}</b>}
        </button>)}
      </div>}
      {status && <p className="reader-project-message" role="status">{status}</p>}
      {running && section && <p>{(state?.queueDone ?? 0) + 1}/{state?.queueTotal} · {[section, state && retryLabel(state, en)].filter(Boolean).join(" · ")}</p>}
      {running && active.length > 0 && <p>{en ? "Processed " : "已处理 "}{state?.queueDone ?? 0}/{state?.queueTotal} · {active.map(i => [i.title, state && retryLabel(state, en, i.id)].filter(Boolean).join(" · ")).join(" / ")}</p>}
      {phase === "generating" && state?.startedAt !== undefined &&
        <Elapsed key={state.startedAt} start={state.startedAt} limit={state.timeoutMinutes} en={en} />}
      {running && <progress aria-label={status} max={state?.total || state?.queueTotal || 1}
        value={state?.total ? state.done : (state?.queueTotal ?? 0) > 1 ? state?.queueDone : undefined} />}
      {report && diagram && info && <>
        {view === "business" ? <select aria-label={en ? "Switch business flow" : "切换业务流程图"} value={index}
          onChange={e => choose({ key: businessKey ?? report.key, index: Number(e.currentTarget.value) })}>
          {business.map((d,i) => <option value={i} key={i}>
            {(en ? "Flow " : "业务流程 ") + (i + 1)} · {d.title}
          </option>)}
        </select> : <div className="reader-diagram-title">
          <strong>{diagram.title}</strong>
          <button type="button" data-action={generate} disabled={!enabled || running}
            onClick={() => send(generate)}><Icon name="refresh" />{main ? en ? "Identify all flows" : "识别多条主流程" :
              en ? "Regenerate" : "重做架构图"}</button>
        </div>}
        <p>{diagram.graph.caption}</p>
        <div className="reader-project-counts">
          <span>{en ? "Saved" : "已保存"} · {new Date(info.time).toLocaleString(en ? "en" : "zh-CN")}</span>
          <span>{info.model}</span>
          <span>{en ? "Represented / indexed" : "提供线索 / 已索引"} {info.sampled}/{info.files}</span>
          {view === "business" && <button type="button" disabled={!enabled || running} onClick={() => send("architectureBusiness")}>
            {en ? "Refresh business flows" : "重做业务流程图"}</button>}
          {!!info.skipped && <span>{t.project.skipped} {info.skipped}</span>}
          {diagram.graph.partial && <strong>{t.project.partial}</strong>}
        </div>
        <p className="reader-project-message">{en ? "AI inference · Select a card for details or its arrow to open source." :
          "AI 推断 · 点卡片查看说明，点右上角图标打开源码。"}</p>
      </>}
    </div>
    {catalog && state ? <FlowExplorer key={catalog.key} {...{ catalog, state, en, enabled, history, running, send, memory }}
      navigate={navigate ?? (id => send("architectureSource", id))} auto={!!ai?.moduleAuto} /> :
      diagram ? <ProjectCanvas key={key} cacheKey={key} history={history} graph={diagram.graph} view="map"
      command={enabled && !running ? request => {
        if (request.action === "open" && request.id) send("architectureSource", request.id);
      } : undefined} /> :
      <div className="reader-architecture-start">
        <Icon name={main ? "git-merge" : "organization"} />
        <strong>{main ? en ? "Main flow directory" : "主流程目录" : view === "business" ?
          en ? "Business flows" : "主要业务流程" : en ? "Architecture" : "全局架构图"}</strong>
        <p>{running ? en ? "Generating in the background. Saved sections remain available." : "正在后台生成，可切换查看已保存的图表。" : reason ??
          (main ? en ? "Identify the entry points first. Generate the diagrams you need later." : "先识别各条流程的入口和职责，再按需生成时序图和步骤。" :
            view === "business" ? en ? "Generate 1–5 business diagrams only." : "只生成 1～5 张业务流程图，保留已保存的其他结果。" :
            en ? "Generate the module dependency graph, or fill all missing sections from the toolbar." :
              "只生成模块与依赖关系图。也可点击顶部「AI 分析」逐项补齐架构图、主流程目录和业务流程图。")}</p>
        {!reason && !running && phase !== "loading" && <>
          <button type="button" data-action={generate} disabled={!enabled} onClick={() => send(generate)}>
            <Icon name="sparkle" />{main ? en ? "Identify main flows" : "AI 识别主流程目录" :
              view === "business" ? en ? "Generate business flows" : "AI 生成业务流程图" : en ? "Generate architecture" : "AI 生成架构图"}
          </button>
          {missing && [!hasArchitecture, !report?.catalog, !business.length].filter(Boolean).length > 1 &&
            <button type="button" className="reader-fill-sections" data-action="architectureFill" disabled={!enabled}
              onClick={() => send("architectureFill")}>{t.ai.architectureFill}</button>}
        </>}
        {setup && <button type="button" data-action="architectureSetup" disabled={!enabled} onClick={() => send("architectureSetup")}>
          <Icon name={blocked === "trust" ? "shield" : "folder-opened"} />{setup}
        </button>}
        {!reason && <small>{ai?.mode === "off" ? en ? "Enable manual mode when prompted, then click again to generate." :
          "首次点击请按提示启用手动模式，再次点击即可生成。" :
          en ? "Saved locally with a Markdown / Mermaid report." : "自动保存到本地，并生成 Markdown / Mermaid 文档。"}</small>}
      </div>}
  </section>;
}
