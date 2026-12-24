import { useContext, useState } from "react";
import { Elapsed } from "./Elapsed";
import type { AiAction, ReadingAi } from "@tracer/core";
import { Icon, IconButton } from "../ui/Icon";
import { Labels } from "./labels";
import { ProjectCanvas } from "./ProjectCanvas";
import type { ViewHistory } from "./state";

type Props = {
  history: ViewHistory; ai?: ReadingAi; en: boolean; enabled: boolean;
  send: (action: AiAction, id?: string) => void;
};

export function ReadingArchitecture({ history, ai, en, enabled, send }: Props) {
  const t = useContext(Labels);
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
  const index = choice && choice.key === report?.key ? choice.index : 0;
  const diagram = report?.diagrams[index];
  const phase = state?.phase;
  const running = phase === "selecting" || phase === "scanning" || phase === "confirming" || phase === "generating";
  const status = phase === "selecting" ? en ? "Waiting for model selection…" : "正在准备模型…" :
    phase === "scanning" ? (en ? "Scanning saved files" : "正在扫描已保存的源码") +
    (state?.total ? " · " + state.done + "/" + state.total : "") :
    phase === "confirming" ? en ? "Awaiting confirmation" : "等待确认发送范围" :
    phase === "generating" ? en ? "Generating in the background. You can close this panel." : "AI 正在后台生成，可以关闭阅读面板。" :
    phase === "loading" ? en ? "Loading saved diagrams…" : "读取本地架构图…" :
    phase === "error" ? state?.message : undefined;
  const key = report?.key + "/" + index;
  return <section className="reader-scene reader-project reader-architecture" data-phase={phase} aria-label={t.project.architecture}>
    <div className="reader-project-status">
      <div className="reader-project-bar">
        <Icon name="root-folder" /><strong title={root}>{root || t.project.architecture}</strong>
        {report && <button type="button" disabled={!enabled || running} onClick={() => send("architectureDoc")}>
          <Icon name="markdown" />{t.ai.architectureDoc}
        </button>}
        <IconButton icon="folder-opened" label={t.ai.cacheSettings} disabled={!enabled} onClick={() => send("cacheSettings")} />
      </div>
      {status && <p className="reader-project-message" role="status">{status}</p>}
      {phase === "generating" && state?.startedAt !== undefined &&
        <Elapsed key={state.startedAt} start={state.startedAt} limit={state.timeoutMinutes} en={en} />}
      {running && <progress aria-label={status} max={state?.total || 1} value={state?.total ? state.done : undefined} />}
      {report && diagram && <>
        <div className="reader-project-counts">
          <span>{en ? "Saved" : "已保存"} · {new Date(report.time).toLocaleString(en ? "en" : "zh-CN")}</span>
          <span>{report.model}</span>
          <span>{en ? "Represented / indexed" : "提供线索 / 已索引"} {report.sampled}/{report.files}</span>
          {!!report.skipped && <span>{t.project.skipped} {report.skipped}</span>}
          {diagram.graph.partial && <strong>{t.project.partial}</strong>}
        </div>
        <select aria-label={en ? "Switch diagram" : "切换架构与业务流程图"} value={index}
          onChange={e => choose({ key: report.key, index: Number(e.currentTarget.value) })}>
          {report.diagrams.map((d,i) => <option value={i} key={i}>
            {i ? (en ? "Flow " : "业务流程 ") + i : en ? "Architecture" : "全局架构"} · {d.title}
          </option>)}
        </select>
        <p>{diagram.graph.caption}</p>
        <p className="reader-project-message">{en ? "AI inference · Select a card for details or its arrow to open source." :
          "AI 推断 · 点卡片查看说明，点右上角图标打开源码。"}</p>
      </>}
    </div>
    {diagram ? <ProjectCanvas key={key} cacheKey={key} history={history} graph={diagram.graph} view="map"
      command={enabled && !running ? request => {
        if (request.action === "open" && request.id) send("architectureSource", request.id);
      } : undefined} /> :
      <div className="reader-architecture-start">
        <Icon name="organization" />
        <strong>{en ? "Architecture & business flows" : "全局架构与主要业务流程"}</strong>
        <p>{phase === "generating" ? en ? "Keep working. You'll be notified when the report is saved." :
          "你可以继续阅读和编辑代码。报告保存后，VS Code 会通知你。" : reason ?? (en ?
          "Select AI analysis in the top toolbar to scan this folder and draw the architecture and 1–5 flows." :
          "点击顶部「AI 分析」扫描当前工作区文件夹中的已保存源码，生成架构图和 1～5 张业务流程图。")}</p>
        {setup && <button type="button" data-action="architectureSetup" disabled={!enabled} onClick={() => send("architectureSetup")}>
          <Icon name={blocked === "trust" ? "shield" : "folder-opened"} />{setup}
        </button>}
        {!reason && <small>{ai?.mode === "off" ? en ? "Enable manual mode when prompted, then click again to generate." :
          "首次点击请按提示启用手动模式，再次点击即可生成。" :
          en ? "Saved locally with a Markdown / Mermaid report." : "自动保存到本地，并生成 Markdown / Mermaid 文档。"}</small>}
      </div>}
  </section>;
}
