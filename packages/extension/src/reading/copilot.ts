import { createHash } from "node:crypto";
import { z } from "zod";
import { aiItem, aiOutline, type ProjectGraph } from "@tracer/core";
import { guidePlan, guideReply, guideScope, readNotes, scheduleGuide, type GuidePlan, type GuideWork } from "./fileGuide";
import { classFile, functionPrefix, type AiCache } from "./aiCache";
import type { ArchitectureRun, ArchitectureService, ArchitectureTarget } from "./architectureService";
import type * as vscode from "vscode";
import type { AiAction, AiItem, AiModule, HostEvent, Params, ReadingAi, ReadingSnapshot } from "@tracer/core";
import { classBriefing, type ClassSource } from "./classBriefing";
import { outlineTask, readOutline } from "./aiOutline";
import { checkedBriefing, contextBriefing, type ContextBundle } from "./briefings";
import { identity, modelLabel, type Model, type ModuleAccess } from "./moduleAccess";
import { graphBriefing, graphResult, readGraphBriefing, type GraphSource, type GraphView } from "./graphBriefing";
import { configureRemote, forgetRemote, queryRemote } from "./remoteModel";
import { focusAt, type SummaryPlan } from "@tracer/core/engine";
import { batches, decodeModel, overviewBatch, prompt, rowRepair, screenPlan, summaryAttempt, SummaryError, type Batch, type ReplyIssue, type Restriction } from "./summary";
import { guideMessage, type GuideProblem } from "./modelFormat";
import { checkProject } from "./project";
import { functionKey, type ReadingRun, type ReadingTasks } from "./readingTasks";
import { chooseLocal, localAddress, queryLocal } from "./localModel";
import { covered, importTask, mergeItems, prepareTask, readResult, type Task } from "./transfer";
import { stampOf, type ReadingSession } from "./session";

type Api = typeof vscode;
type Context = NonNullable<ReturnType<ReadingSession["summaryContext"]>>;
type Owner = { root: string; doc: vscode.TextDocument };
type GraphState = NonNullable<ReadingAi["callsAnalysis"]>;
type Services = { secrets: vscode.SecretStorage; context: () => Promise<ContextBundle>;
  modules?: ModuleAccess; graph?: (view: GraphView, generation: number) => GraphSource;
  cache?: AiCache; architecture?: ArchitectureService;
  classes?: (key: string, selected?: string) => Promise<ClassSource> };
type Extras = { outline?: ReadingAi["outline"]; insights?: AiItem[]; hover?: AiItem[]; hidden?: boolean };
export type Saved = {
  root: string; modelKey: string; functionKey: string; fingerprint: string;
  processed: Set<number>; errors: Set<number>; state: ReadingAi;
  previousComplete?: Saved;
  task?: Task; guideProblem?: GuideProblem; rowIssue?: ReplyIssue;
};
type ModelJob = { classKey?: string; architecture?: ArchitectureRun; background?: ReadingRun; validateSources?: (afterReply?: boolean) => Promise<boolean>;
  token: vscode.CancellationTokenSource; direct?: boolean; correcting?: boolean; automatic?: "hover" | "auto"; dependency?: ContextBundle };
type Job = ModelJob & { requestFailed?: boolean; approved?: Model; combined?: Batch; continuous?: boolean; context: Context; allPages: boolean; nodeId?: string };
const isTransfer = (action: AiAction) => ["copy", "copyFailed", "paste", "file"].includes(action);
const viewKey = (s: ReadingSnapshot) => JSON.stringify([s.viewKey, s.documentVersion, s.language]);
const wholeKey = (s: ReadingSnapshot) => JSON.stringify([functionKey(s), s.documentVersion, s.language, "whole"]);
const fingerprint = (p: SummaryPlan) => createHash("sha256").update(JSON.stringify(p)).digest("hex");
const cacheName = (s: ReadingSnapshot, kind: "summary" | "hover" | "outline", all = false) =>
  functionPrefix(functionKey(s)) + (s.language ?? "zh-CN") + "-" + kind +
    (kind === "outline" ? "" : "-" + (all ? "all" : s.page?.index ?? 0)) + ".json";
const classesName = (graph: ProjectGraph, language?: string) =>
  classFile(JSON.stringify([language, graph.current, graph.nodes, graph.edges]));
const rowsSchema = z.object({ fingerprint: z.string(), items: z.array(aiItem).min(1).max(1200),
  transfer: z.boolean().optional(), model: z.string().max(200).optional(), retryGuide: z.boolean().optional() });
const outlineSchema = z.object({ fingerprint: z.string(), outline: aiOutline });
const classSchema = z.object({ model: z.string().max(200), rows: z.array(aiItem).min(1).max(1650) });
const errors = {
  flowChanged: ["入口已变化或无法唯一定位，请重新识别主流程目录。", "Entry changed or ambiguous. Identify the main flows again."],
  architecture: ["当前图表未通过校验，请只重试这一项。", "Retry the affected diagram."],
  noSources: ["未找到可分析的已保存源码，请检查项目与排除规则。", "No eligible saved sources. Check project exclusions."],
  cache: ["无法读写本地缓存，请检查缓存目录和权限。", "Cannot access local results. Check the cache folder and permissions."],
  emptyOutline: ["当前函数没有可归纳的语句。", "This function has no statements to summarize."],
  emptyContext: ["请先打开调用关系建立索引，再选择有直接调用或类型声明的函数。宏筛选时不附加其他文件。", "Index the project, then select a function with direct calls or types. Disable macro filtering first."],
  remote: ["远程模型请求失败。请检查 HTTPS 接口、密钥和模型名称。", "Remote request failed. Check the HTTPS endpoint, API key and model name."],
  unsafe: ["无法确认发送范围，或代码命中敏感内容、忽略规则。已停止发送。", "Stopped. Check file ownership, exclusions and sensitive content."],
  invalid: ["返回的摘要不符合格式，请重试。", "Invalid summary format. Retry this batch."],
  size: ["片段超过模型或预览上限，请缩小范围或换用其他模型。", "Fragment exceeds the model or preview budget. Reduce scope or switch models."],
  missing: ["未找到所选模型，请更换模型或复制 AI 任务。", "Model unavailable. Change models or copy a task."],
  denied: ["模型未授权，请检查访问权限。", "Model access was denied."],
  blocked: ["请求受限，请检查额度或组织策略。", "Request blocked. Check quota and policies."],
  network: ["模型请求未完成，请检查服务后重试。", "Model request interrupted. Check the service."],
  timeout: ["模型响应超时，可稍后重试。", "Model timed out. Retry later."],
  serviceTimeout: ["模型服务或网关返回超时，请检查服务端等待上限或更换模型。", "The provider or gateway timed out. Check its timeout or try another model."],
  discoveryTimeout: ["查询本机模型列表超时，请检查本地服务和端口。", "Local model discovery timed out. Check the server and port."],
  local: ["无法访问本机模型服务。请启动 Ollama 或 LM Studio 的本地服务器并检查端口。也可复制 AI 任务。", "Start Ollama or LM Studio, check its port or copy an AI task."],
  empty: ["本机服务未列出可用模型，请先下载或加载聊天模型。", "No local chat models. Download or load a model first."],
  task: ["请先在本函数、本段复制 AI 任务。修改源码、关闭面板或清除后需要重新复制。", "Copy a task for this section first. Copy again after edits, closing the panel or clearing results."],
  mismatch: ["任务编号不匹配，请保留最新任务的 taskId，并回到原函数和分段。", "Task ID mismatch. Preserve the latest taskId and use the original section."],
  transfer: ["无法读写剪贴板或本地 JSON 文件。文件上限为 512 KiB。", "Cannot access clipboard or local JSON file (512 KiB maximum)."],
} as const;
const restrictions: Record<Restriction, [string, string]> = {
  control: ["不可见控制字符", "control characters"],
  link: ["链接或命令", "link or command"],
  sensitive: ["路径、地址或凭据", "path, address or credential"],
  markup: ["疑似 HTML 标签", "possible HTML tag"],
};
const replyIssues: Record<ReplyIssue, [string, string]> = {
  outline: ["AI 返回的概要图不完整，或节点、连线和源码编号无效。请重新归纳。", "Invalid AI overview. Check the graph and source references or try again."],
  blank: ["模型没有返回文本。", "The model returned no text."],
  large: ["模型回复过长，已停止接收。", "The model response exceeded the size limit."],
  json: ["返回的 JSON 不完整或无法解析。", "Incomplete or malformed JSON response."],
  schema: ["摘要结构不符，需要包含 items 数组的 JSON 对象。", "Expected a JSON object with an items array and supported fields."],
  target: ["摘要编号缺失、重复或与请求不符。", "Missing, duplicate or mismatched target IDs."],
  field: ["模型返回的摘要字段为空或格式错误。", "Empty or invalid summary fields."],
  length: ["摘要超长，简述限 48 字，详情限 320 字。", "Summary too long. Maximum 48 characters for a brief and 320 for details."],
  restricted: ["模型返回的这条摘要含受限内容，已跳过。可重试该项。", "This model reply contained restricted text. The summary was skipped and can be retried."],
  omitted: ["模型遗漏了部分目标。", "The model skipped requested targets."],
  guide: ["未采用函数说明，内容无效或仅提供了局部代码。", "Function guide omitted due to invalid fields or partial context."],
};
function modelError(error: unknown) {
  if (error instanceof SummaryError) return error;
  const code = (error as { code?: string } | undefined)?.code;
  return new SummaryError(code === "NotFound" ? "missing" :
    code === "NoPermissions" || code === "Canceled" || /\b(?:401|403|cancelled|canceled)\b/i.test(String(error)) ? "denied" :
    code === "Blocked" || /quota|rate.?limit|429/i.test(String(error)) ? "blocked" :
    code === "ETIMEDOUT" || code === "Timeout" || /timed?\s*out|\b(?:408|504)\b/i.test(String(error)) ? "serviceTimeout" : "network");
}
function failure(error: unknown, en: boolean) {
  const { reason, issue } = modelError(error);
  return (issue ? replyIssues[issue] : errors[reason])[en ? 1 : 0];
}

/** Hover/prewarm grants expire with the panel. Navigation grants are explicitly
 * approved per project and model and can be revoked across panel lifetimes. */
export class CopilotSummaries {
  private readonly grants = new Map<string, Model>();
  private readonly saved = new Map<string, Saved>();
  private restored?: Saved;
  private readonly warmed = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly verified = new Map<string, string>();
  private job?: Job;
  private ai?: ReadingAi;
  private graphs: Partial<Record<GraphView, GraphState>> = {};
  private loading?: Promise<void>;
  private loadingClass?: Promise<void>;
  private classGuide?: ReadingAi["classGuide"];
  private classNotice?: string;
  private classCache?: { key: string; name: string; label?: string };
  private observedClass?: ReadingRun;
  private generation = 0;
  private readonly automatic = new Map<string, { mode: "hover" | "auto"; modelKey: string }>();
  private readonly briefCache = new Map<string, { root: string; fn: string; fingerprint: string; modelKey: string; extras: Extras }>();
  private extras: Extras = {};
  private timer?: ReturnType<typeof setTimeout>;
  private hovering?: string;
  private pendingAuto?: string;
  private observed?: ReadingRun;
  private filePlan?: GuidePlan;
  private fileNotes = new Map<string, AiItem>();

  constructor(private readonly api: Api, private readonly session: ReadingSession, private readonly send: (event: HostEvent) => void,
    private readonly tasks: ReadingTasks, private readonly services?: Services) {}

  private get mode(): ReadingAi["mode"] {
    const mode = this.api.workspace.getConfiguration("codeReader").get<string>("ai.mode");
    if (!["manual", "hover", "auto"].includes(mode ?? "")) return "off";
    const owner = this.owner();
    const grant = owner && this.automatic.get(owner.root);
    const model = owner && this.grants.get(owner.root);
    return grant && model && identity(model) === grant.modelKey ? grant.mode : "manual";
  }

  private currentKey(s: ReadingSnapshot) {
    const key = wholeKey(s);
    return this.saved.has(key) ? key : viewKey(s);
  }

  // A matching URI/version alone cannot restore a result after a file is reopened.
  private active(s: ReadingSnapshot) {
    const saved = this.saved.get(this.currentKey(s));
    return saved === this.restored ? saved : undefined;
  }

  // Only an explicit global user value can suppress the native send preview.
  private get skipConfirmation() {
    return this.api.workspace.getConfiguration("codeReader").inspect<boolean>("ai.skipConfirmation")?.globalValue === true;
  }

  private get autoRepair() {
    return this.api.workspace.getConfiguration("codeReader").inspect<boolean>("ai.autoRepair")?.globalValue !== false;
  }

  confirmationChanged() {
    if (this.observed?.direct && !this.skipConfirmation) this.tasks.cancel(this.observed);
    const s = this.session.status().snapshot;
    if (!s || !this.ai) return;
    if (this.job?.direct && !this.skipConfirmation) {
      this.interrupt();
      this.emit(this.active(s)?.state ?? this.base(s));
    } else if (this.ai.skipConfirmation !== this.skipConfirmation) {
      this.emit(this.ai);
    }
  }

  private async configureConfirmation(job: Job, en: boolean) {
    const enable = !this.skipConfirmation;
    const label = enable ? en ? "Enable globally" : "开启免确认生成" : en ? "Ask every time" : "关闭免确认生成";
    const question = enable ? en ? "Skip confirmation in all trusted local projects?" : "为所有受信任的本地项目开启免确认生成？"
      : en ? "Ask for approval before each generation?" : "关闭免确认生成，恢复每次发送前确认？";
    const detail = enable
      ? en ? "Generating, continuing, retrying or choosing a model will send code directly. Unsaved edits may leave this device and use quota. Clipboard prompts remain enabled."
        : "开启后不再弹出「同意并生成」。手动生成、继续、重试或选择模型生成时，代码将直接交给所选服务，可能包括未保存的修改，可能离开本机并消耗额度。不会自动生成。剪贴板操作仍需确认。"
      : en ? "You will see the code preview each time." : "关闭后，每次操作都需要预览代码并点击「同意并生成」。";
    const answer = await this.api.window.showWarningMessage(question, { modal: true, detail }, label);
    if (answer !== label || !this.live(job) || enable === this.skipConfirmation) return;
    await this.api.workspace.getConfiguration("codeReader").update("ai.skipConfirmation", enable, this.api.ConfigurationTarget.Global);
  }

  private owner(): Owner | undefined {
    const source = this.session.position;
    const ws = this.api.workspace;
    if (!source || !ws.isTrusted || this.api.env.remoteName) return;
    const doc = ws.textDocuments.find(d => d.uri.toString() === source.uri && d.version === source.version && !d.isClosed);
    if (!doc || doc.uri.scheme !== "file" || doc.uri.authority || doc.languageId !== source.language) return;
    const folder = ws.getWorkspaceFolder(doc.uri);
    if (folder?.uri.scheme !== "file" || folder.uri.authority) return;
    return { root: folder.uri.fsPath, doc };
  }

  private async permitted(owner: Owner, transfer = false, run?: ReadingRun) {
    const { root, doc } = owner;
    const excluded = this.api.workspace.getConfiguration("codeReader").get<string[]>("ai.excludeGlobs", []);
    await checkProject(root, doc.uri.fsPath, excluded);
    if (run) {
      const ws = this.api.workspace;
      if (!this.tasks.live(run) || run.root !== root || run.uri.toString() !== doc.uri.toString() ||
          !ws.isTrusted || this.api.env.remoteName || ws.getWorkspaceFolder(run.uri)?.uri.fsPath !== root ||
          this.mode === "off") throw new SummaryError("unsafe");
      return;
    }
    const live = this.owner();
    if (live?.root !== root || live.doc !== doc || (!transfer && this.mode === "off")) throw new SummaryError("unsafe");
  }

  private base(s: ReadingSnapshot): ReadingAi {
    const owner = this.owner();
    const model = owner && this.grants.get(owner.root);
    const available = owner && (this.session.summaryContext() || (s.fileGuide && !s.macros?.invalid));
    const total = s.fileGuide ? guideScope(s).length : 0;
    return {
      mode: this.mode, skipConfirmation: this.skipConfirmation, phase: available ? "idle" : "unavailable",
      enhanced: !!this.services,
      architecture: this.services?.architecture?.displayState,
      message: available || !s.diagram ? undefined : s.language === "en" ? "Select a supported function in a trusted local project." :
        "请在受信任的本地项目中选择支持的函数。",
      items: [], visible: true, total, pending: total, failed: 0, batch: 0, batches: 0,
      authorized: !!model, model: model && modelLabel(model),
    };
  }

  private emit(ai: ReadingAi) {
    const s = this.session.status().snapshot;
    if (!s || !this.session.acceptsPanel(s)) return;
    // A cross-section run stays in the host. Only render rows belonging to this section.
    const ids = ai.allPages ? new Set(s.sources.map(src => src.nodeId)) : undefined;
    const entry = ids && this.session.summaryContext()?.functionEntry;
    const additions = this.mode === "off" ? {} : this.extras;
    const items = ids ? ai.items.filter(item => ids.has(item.nodeId)) : ai.items;
    this.ai = { ...ai, mode: this.mode, skipConfirmation: this.skipConfirmation,
      architecture: this.services?.architecture?.displayState,
      classGuide: this.mode !== "off" ? this.classGuide : undefined,
      classNotice: this.classNotice,
      outline: additions.outline, insights: additions.insights, visible: ai.visible && !additions.hidden,
      guide: entry && ai.visible ? ai.items.find(item => item.nodeId === entry) : undefined,
      items: additions.hover ? mergeItems(additions.hover, items) : items };
    this.send({ kind: "event", type: "readingAi", ...stampOf(s), viewKey: s.viewKey, ai: this.present(this.ai) });
  }
  private present(ai: ReadingAi): ReadingAi {
    const root = this.owner()?.root ?? this.services?.architecture?.target?.root;
    const grant = root && this.mode !== "off" ? this.services?.modules?.get(root) : undefined;
    ai = { ...ai, moduleAuto: !!grant, autoModel: grant?.label, callsAnalysis: this.graphs.calls, mapAnalysis: this.graphs.map };
    const diagram = this.observedClass;
    if (diagram) ai = { ...ai, classJob: this.classCache?.key, classProgress: { members: diagram.kind === "members",
      startedAt: diagram.startedAt, timeoutMinutes: diagram.timeoutMinutes, batch: diagram.batch ?? 0, batches: diagram.batches ?? 0 } };
    const run = this.observed;
    if (!run || run.kind === "classes" || run.kind === "members" || run.kind === "calls" || run.kind === "map") return ai;
    const { kind, startedAt, timeoutMinutes } = run;
    return { ...ai, functionJob: { kind, startedAt, timeoutMinutes }, phase: "running",
      batch: run.batch ?? 0, batches: run.batches ?? 0, overview: run.overview, message: run.message };
  }
  status() { return this.ai && this.present(this.ai); }
  // Editor hover can read a validated, visible row but never schedules work.
  editorHint(offset: number) {
    const s = this.session.status().snapshot;
    if (!s || !this.session.accepts(s) || !this.ai?.visible || !this.ai.items.length ||
        !this.owner() || this.mode === "off") return;
    const target = focusAt(s.sources, offset);
    if (!target) return;
    const span = s.sources.find(src => src.nodeId === target.nodeId)?.spans.find(p => p.start <= offset && offset < p.end);
    if (!span) return;
    const rows = this.ai.items.filter(row => row.nodeId === target.nodeId);
    const row = rows.find(item => item.spanIndex === span.spanIndex) ?? rows.find(item => item.spanIndex === undefined);
    if (row) return "AI · " + row.brief + (row.detail ? "\n" + row.detail.slice(0, 320) : "");
  }
  accessChanged(access: vscode.LanguageModelAccessInformation) {
    for (const [root, model] of this.grants) {
      if ("local" in model || "remote" in model || access.canSendRequest(model) !== false) continue;
      this.tasks.cancelRoot(root);
      this.revoke(root);
      if (this.owner()?.root !== root) continue;
      this.interrupt();
      const s = this.session.status().snapshot;
      if (s) this.emit({ ...this.base(s), phase: "error", message: failure(new SummaryError("denied"), s.language === "en") });
    }
  }

  interrupt() {
    clearTimeout(this.timer);
    this.hovering = this.pendingAuto = undefined;
    this.generation++;
    const job = this.job;
    this.job = undefined;
    job?.token.cancel();
    job?.token.dispose();
  }

  detach() {
    this.interrupt();
    this.observed = this.observedClass = undefined;
    this.filePlan = undefined;
    this.fileNotes = new Map();
    this.graphs = {};
    this.loading = this.loadingClass = undefined;
    this.restored = undefined;
    this.classGuide = this.classNotice = undefined;
    this.classCache = undefined;
    this.extras = {};
    this.ai = undefined;
  }

  dispose() {
    this.detach();
    this.tasks.observer = undefined;
    this.grants.clear();
    this.verified.clear();
    this.warmed.clear();
    this.attempts.clear();
    this.automatic.clear();
    this.briefCache.clear();
    this.saved.clear();
    this.services?.architecture?.reset();
  }

  reset() {
    this.dispose();
    const s = this.session.status().snapshot;
    if (!s) return;
    this.attach(s);
    if (this.ai) this.emit(this.ai);
  }

  attach(s: ReadingSnapshot) {
    this.detach();
    this.tasks.observer = run => run.kind === "calls" || run.kind === "map" ? this.graphUpdate(run.kind, run) :
      run.kind === "guide" ? this.guideUpdate(run) : run.resource ? this.classUpdate(run) : this.functionUpdate(run);
    const generation = this.generation;
    const owner = this.owner();
    this.services?.architecture?.attach(owner?.doc, s.language ?? "zh-CN", () => {
      if (this.ai && this.session.acceptsPanel(s)) this.emit(this.ai);
    });
    this.ai = this.base(s);
    if (s.fileGuide && owner && !s.macros?.invalid) {
      this.loading = this.restoreGuide(owner, s);
      return this.present(this.ai);
    }
    const key = this.currentKey(s);
    const saved = this.saved.get(key);
    const model = owner && this.grants.get(owner.root);
    const context = this.session.summaryContext();
    if (context && owner) this.observed = this.tasks.find(owner.root, s);
    for (const key of [viewKey(s), wholeKey(s)]) {
      const cached = this.briefCache.get(key);
      if (!cached || !context || !owner || !model || cached.root !== owner.root ||
          cached.modelKey !== identity(model) || this.mode === "off") continue;
      void this.permitted(owner).then(() => {
        if (this.generation !== generation || this.briefCache.get(key) !== cached) return;
        const plan = cached.extras.outline ? context.functionPlan?.() ?? context.plan() : context.plan();
        if (fingerprint(plan) !== cached.fingerprint) return;
        this.extras = { ...this.extras, ...cached.extras };
        if (this.ai) this.emit(this.ai);
      }).catch(() => { if (this.generation === generation) this.briefCache.delete(key); });
    }
    if (context && owner && this.services?.cache) {
      this.loading = this.restoreLocal(this.services.cache, owner, context, generation).finally(() => {
        if (generation === this.generation && model && !this.active(s)) this.scheduleWarm(s, owner, model);
      });
    } else if (context && owner && model && !saved) this.scheduleWarm(s, owner, model);
    if (context && owner && saved?.root === owner.root && (saved.state.transfer ||
        (this.mode !== "off" && model && saved.modelKey === identity(model)))) {
      void this.permitted(owner, saved.state.transfer).then(() => {
        if (this.generation !== generation || this.saved.get(key) !== saved) return;
        const plan = saved.state.allPages ? context.functionPlan?.() : context.plan();
        if (!plan || saved.fingerprint !== fingerprint(plan)) { this.saved.delete(key); return; }
        this.restored = saved;
        this.emit(saved.state);
      }).catch(() => { if (this.generation === generation) this.saved.delete(key); });
    } else if (saved) this.saved.delete(key);
    return this.present(this.ai);
  }

  private async restoreGuide(owner: Owner, s: ReadingSnapshot) {
    const plan = this.filePlan = guidePlan(s);
    this.observed = this.tasks.findGraph(owner.root, plan.key);
    if (this.observed) { this.guideUpdate(this.observed); return; }
    try {
      const data = await this.services?.cache?.read(owner.root, plan.key);
      if (!data || this.filePlan !== plan) return;
      await this.permitted(owner, true);
      const restored = readNotes(plan, data);
      if (!restored || this.filePlan !== plan || this.observed || !this.session.accepts(s)) return;
      this.fileNotes = restored.notes;
      this.showNotes(s, restored.model, true);
    } catch { if (this.filePlan === plan) this.cacheError(s.language === "en"); }
  }

  private showNotes(s: ReadingSnapshot, model?: string, local = false, message?: string) {
    const rows = guideScope(s);
    const fileNotes = rows.flatMap(row => this.fileNotes.get(row.nodeId) ?? []);
    const pending = rows.length - fileNotes.length;
    this.emit({ ...this.base(s), model, localResult: local, fileNotes, pending, total: rows.length,
      phase: message ? "error" : !pending ? "done" : "idle", message });
  }

  private guideUpdate(run: ReadingRun) {
    const s = this.session.status().snapshot;
    const work = run.guideWork;
    if (!work || !s?.fileGuide || !this.ai || this.filePlan?.key !== run.resource ||
        this.owner()?.root !== run.root || !this.session.accepts(s)) return;
    this.observed = this.tasks.live(run) ? run : undefined;
    this.fileNotes = work.notes;
    this.showNotes(s, work.model, false, run.error);
  }

  private startGuide(owner: Owner, s: ReadingSnapshot, refresh: boolean, revision?: string) {
    const plan = this.filePlan;
    const root = owner.root;
    if (!plan || !this.ai || s.macros?.invalid) return;
    const scope = guideScope(s);
    if (!refresh && scope.every(row => this.fileNotes.has(row.nodeId))) return;
    const current = this.tasks.findGraph(root, plan.key);
    // A later visit to another type can join the same authorized automatic job.
    // Never extend a manual preview with data the user did not review.
    if (current && (!revision || revision !== current.autoRevision || !current.guideWork)) return;
    if (revision && !this.services?.modules?.claim(revision, plan.key + "/" + (s.fileGuide?.typeId ?? "file"))) return;
    const work: GuideWork = current?.guideWork ?? { notes: new Map(this.fileNotes), model: this.ai.model,
      batches: [], scheduled: new Set() };
    scheduleGuide(plan, work, scope, refresh);
    if (current || !work.batches.length) return;
    const en = s.language === "en";
    this.tasks.start({ root, uri: owner.doc.uri, snapshot: { ...s, project: undefined, ai: undefined },
      kind: "guide", guideWork: work, resource: plan.key, fingerprint: plan.key, whole: false, autoRevision: revision },
    async run => {
      const job: ModelJob = { token: run.token, background: run };
      await this.permitted(owner, false, run);
      const model = await this.select(owner, job, false, en, true);
      if (!model || model === "copy" || !this.live(job)) return;
      if (!revision && !this.skipConfirmation) {
        const approve = en ? "Approve and analyze" : "同意并分析";
        const detail = [root, modelLabel(model), "remote" in model ? model.endpoint :
          "local" in model ? localAddress(model) : model.id,
          (en ? "Batches of declarations and call names. May use quota. Requests: " :
            "仅发送当前范围的声明和调用名，可能消耗额度。请求次数 ") + work.batches.length,
          ...work.batches.map(batch => batch.input)].join("\n");
        if (await this.api.window.showWarningMessage(en ? "Explain this selection?" : "为这些条目生成职责说明？",
          { modal: true, detail }, approve) !== approve) return;
      } else if (!revision) job.direct = true;
      if (!this.live(job)) return;
      this.authorizeModel(job, owner, model);
      const pending = new Map(work.notes);
      for (const [i, batch] of work.batches.entries()) {
        this.tasks.update(run, { batch: i + 1, batches: work.batches.length });
        const reply = await this.query(job, owner, model, batch, en);
        if (!this.live(job)) return;
        for (const note of guideReply(s, batch, reply)) pending.set(note.nodeId, note);
        // A failed refresh leaves every previous note intact. A fill saves each completed batch.
        if (refresh && i + 1 < work.batches.length) continue;
        work.notes = new Map(pending);
        work.model = modelLabel(model);
        this.guideUpdate(run);
        if (this.services?.cache) {
          try {
            await this.services.cache.write(root, plan.key, { model: work.model, rows: [...work.notes.values()] });
            run.saved = true;
          } catch { run.saved = false; this.cacheError(en); }
        }
        if (!this.live(job)) return;
      }
    }, error => failure(error, en));
  }

  private cacheError(en: boolean) {
    void this.api.window.showWarningMessage(errors.cache[en ? 1 : 0]);
  }

  // Reconstruct presentation state from validated rows only. Never restore
  // permissions, pending tasks, model handles or automatic request modes.
  private async restoreLocal(cache: AiCache, owner: Owner, context: Context, generation: number) {
    const s = context.snapshot;
    const live = () => generation === this.generation && this.session.accepts(s) && !this.job;
    try {
      const [page, whole, flow, hover] = await Promise.all([
        cache.read(owner.root, cacheName(s, "summary")),
        (s.page?.count ?? 1) > 1 ? cache.read(owner.root, cacheName(s, "summary", true)) : undefined,
        cache.read(owner.root, cacheName(s, "outline")),
        cache.read(owner.root, cacheName(s, "hover")),
      ]);
      if (!live() || !(page || whole || flow || hover)) return;
      await this.permitted(owner, true);
      if (!live()) return;
      const plan = context.plan();
      const full = whole || flow ? context.functionPlan?.() : undefined;
      const enabled = this.mode !== "off";
      const outline = outlineSchema.safeParse(flow);
      if (enabled && outline.success && !this.extras.outline && outline.data.fingerprint === fingerprint(full ?? plan)) {
        const ids = new Set((full ?? plan).targets.map(t => t.nodeId));
        const value = outline.data.outline;
        if (value.nodes.every(n => ids.has(n.nodeId) && n.members.every(id => ids.has(id)))) this.extras.outline = value;
      }
      const hovered = rowsSchema.safeParse(hover);
      if (enabled && hovered.success && !this.extras.hover && hovered.data.fingerprint === fingerprint(plan) &&
          covered(plan, hovered.data.items).size === hovered.data.items.length) this.extras.hover = hovered.data.items;
      if (!this.active(s)) for (const [allPages, raw] of [[true, whole], [false, page]] as const) {
        const source = allPages ? full : plan;
        if (!source || !raw) continue;
        // The webview receives a page at a time. A complete disk entry can
        // contain more rows than one page, plus at most one function guide.
        const schema = allPages ? rowsSchema.extend({ items: z.array(aiItem).min(1).max(source.targets.length + 1) }) : rowsSchema;
        const result = schema.safeParse(raw);
        if (!result.success || result.data.fingerprint !== fingerprint(source)) continue;
        const { items, model, transfer, retryGuide } = result.data;
        if (!enabled && !transfer) continue;
        const entry = allPages ? context.functionEntry : context.entry;
        const processed = covered(source, items);
        if (processed.size + Number(items.some(i => i.nodeId === entry)) !== items.length) continue;
        const total = source.targets.length;
        const state: ReadingAi = { ...this.base(s), phase: retryGuide ? "error" : "done", model, transfer, allPages,
          localResult: true, items, total, pending: total - processed.size, overview: retryGuide ? "retry" : undefined };
        this.remember(allPages ? wholeKey(s) : viewKey(s), { state, root: owner.root, functionKey: functionKey(s),
          modelKey: "", fingerprint: result.data.fingerprint, processed, errors: new Set() });
        break;
      }
      const restored = this.active(s);
      if (restored || this.extras.outline || this.extras.hover) this.emit(restored?.state ?? { ...this.base(s), localResult: true });
    } catch (error) {
      if (live() && !(error instanceof SummaryError) && this.ai)
        this.emit({ ...this.ai, message: errors.cache[s.language === "en" ? 1 : 0] });
    }
  }

  restoreClasses(graph?: ProjectGraph) {
    const cache = this.services?.cache, owner = this.owner(), s = this.session.status().snapshot;
    const key = graph?.classKey;
    if (!graph || !key || !owner || !s || this.mode === "off" || s.macros?.active ||
        key === this.classCache?.key || !this.services?.classes) return;
    const name = classesName(graph, s.language);
    const lookup = this.classCache = { key, name, label: graph.nodes.find(n => n.id === graph.current)?.label };
    this.classGuide = this.classNotice = undefined;
    this.observedClass = this.tasks.findGraph(owner.root, name);
    if (this.observedClass && this.ai) this.emit(this.ai);
    if (!cache) return;
    this.loadingClass = cache.read(owner.root, name).then(async value => {
      const result = classSchema.safeParse(value);
      if (!result.success || lookup !== this.classCache || this.classGuide) return;
      const source = await this.services?.classes?.(key);
      if (!source || this.classCache !== lookup || !this.session.accepts(s) || this.classGuide || !this.ai) return;
      this.classGuide = { key, ...result.data };
      this.emit(this.ai);
    }).catch(error => {
      if (lookup === this.classCache && !(error instanceof SummaryError)) this.cacheError(s.language === "en");
    });
  }

  private scheduleWarm(s: ReadingSnapshot, owner: Owner, model: Model) {
    if (this.services?.modules?.get(owner.root) || this.observed || this.mode !== "auto" || owner.doc.isDirty || !s.diagram || (s.page?.index ?? 0) !== 0 ||
        this.warmed.size >= 100 || this.warmed.has(JSON.stringify([owner.root, identity(model), wholeKey(s)]))) return;
    const generation = this.generation;
    this.pendingAuto = s.viewKey;
    this.timer = setTimeout(() => {
      if (this.generation === generation && this.pendingAuto === s.viewKey) this.background("auto");
    }, 800);
  }

  private revoke(root: string) {
    this.grants.delete(root);
    this.verified.delete(root);
    this.automatic.delete(root);
    if (this.owner()?.root === root) { this.extras = {}; this.classGuide = this.classNotice = undefined; }
    for (const [key, item] of this.briefCache) if (item.root === root) this.briefCache.delete(key);
    for (const [key, item] of this.saved) if (item.root === root) this.saved.delete(key);
  }

  action(request: Params<"readingAi">): boolean {
    return this.dispatch(request, false);
  }

  private async toggleModules(root: string, s: ReadingSnapshot) {
    const access = this.services?.modules;
    if (!access) return;
    const live = () => this.session.acceptsPanel(s) && this.api.workspace.isTrusted && !this.api.env.remoteName &&
      (this.owner()?.root ?? this.services?.architecture?.target?.root) === root;
    if (access.get(root) && this.mode !== "off") {
      this.tasks.cancelAutomatic(root);
      this.services?.architecture?.cancelAutomatic(root);
      await access.disable(root);
    } else {
      await access.enable(root, s.language === "en", live);
      if (access.get(root)) {
        this.automatic.delete(root);
        if (this.job?.automatic || this.pendingAuto) this.interrupt();
      }
    }
    if (this.ai && live()) this.emit(this.ai);
  }

  private async moduleAction(view: AiModule, action: AiAction, s: ReadingSnapshot, generation?: number, classKey?: string) {
    const owner = this.owner(), architecture = this.services?.architecture, access = this.services?.modules;
    const root = owner?.root ?? architecture?.target?.root;
    const en = s.language === "en";
    if (!root || !this.ai || !this.api.workspace.isTrusted || this.api.env.remoteName) return;
    if (action === "moduleAuto") return this.toggleModules(root, s);
    const visit = action === "visit";
    const revision = visit && this.mode !== "off" ? access?.get(root)?.revision : undefined;
    const valid = () => this.session.acceptsPanel(s) && (!revision || access?.allows(root, revision));
    if (action === "stopAnalysis") {
      if (view === "architecture") architecture?.cancel();
      else {
        const state = view === "calls" || view === "map" ? this.graphs[view] : undefined;
        const run = state ? this.tasks.findGraph(root, state.key) :
          view === "classes" ? this.observedClass : view === "flow" ? this.observed : undefined;
        if (run) this.tasks.cancel(run);
      }
      return;
    }
    if (visit && !revision && view !== "calls" && view !== "map") return;
    if (view === "architecture") {
      if (!architecture?.target || architecture.target.root !== root) return;
      const state = architecture.displayState;
      if (action !== "refreshAnalysis" && state.report?.catalog && state.report.hasArchitecture !== false &&
          state.report.diagrams.length > 1) {
        const catalog = state.report.catalog;
        const all = architecture.fillOnVisit;
        const pending = all ? catalog.items.some(i => !i.detail || i.detail.linksPending) :
          architecture.retryLimit > 0 && catalog.items.some(i => i.detail?.linksPending);
        if (visit && revision && pending && state.phase === "idle" &&
            access?.claim(revision, (all ? "catalog/" : "links/") + catalog.key)) {
          architecture.start(s.language ?? "zh-CN", run => this.runArchitecture(architecture, run),
            error => failure(error, en), revision, true, { kind: all ? "batch" : "links" });
        }
        return;
      }
      if (visit && (state.phase !== "idle" || !revision || !access?.claim(revision, view + s.language))) return;
      architecture.start(s.language ?? "zh-CN", run => this.runArchitecture(architecture, run),
        error => failure(error, en), revision, false, undefined, action === "refreshAnalysis" ? "all" : "fill");
      return;
    }
    if (!owner || (visit && owner.doc.isDirty)) return;
    if (this.mode === "off") {
      if (!visit) {
        const on = en ? "Enable manual mode" : "启用手动模式";
        const answer = await this.api.window.showInformationMessage(en ? "Enable AI requests? Click again to analyze." :
          "允许请求模型？启用后请再次点击「AI 分析」。", { modal: true }, on);
        if (answer === on && valid()) await this.api.workspace.getConfiguration("codeReader")
          .update("ai.mode", "manual", this.api.ConfigurationTarget.Global);
      }
      return;
    }
    if (view === "calls" || view === "map") {
      if (generation === undefined || !this.services?.graph) return;
      const source = this.services.graph(view, generation);
      const { key, batch } = graphBriefing(view, source.graph, en);
      const old = this.graphs[view];
      const state: GraphState = old?.key === key ? old : { key };
      this.graphs[view] = state;
      const running = this.tasks.findGraph(root, key);
      if (running) { this.graphUpdate(view, running); return; }
      if (visit) {
        if (state.text || state.loading) return;
        state.loading = true;
        this.emit(this.ai);
        const entry = graphResult.safeParse(await this.services.cache?.read(root, key));
        if (this.graphs[view] !== state || !this.ai) return;
        if (!valid()) { state.loading = false; this.emit(this.ai); return; }
        if (entry.success) {
          if (!await source.valid()) throw new SummaryError("unsafe");
          if (this.session.acceptsPanel(s) && this.graphs[view] === state && this.ai && !this.tasks.findGraph(root, key)) {
            this.graphs[view] = { key, ...entry.data };
            this.emit(this.ai);
          }
          return;
        }
        state.loading = false;
        this.emit(this.ai);
        if (!revision || !access?.claim(revision, key)) return;
      }
      if (!valid()) return;
      this.tasks.start({ root, uri: owner.doc.uri, snapshot: { ...s, ai: undefined, project: undefined },
        kind: view, resource: key, fingerprint: key, whole: false, autoRevision: revision }, async run => {
        const job: ModelJob = { token: run.token, background: run, validateSources: source.valid };
        await this.permitted(owner, false, run);
        if (!await source.valid() || !this.live(job)) throw new SummaryError("unsafe");
        const model = await this.select(owner, job, false, en, true);
        if (!model || model === "copy" || !this.live(job)) return;
        if (!revision) {
          const approve = en ? "Approve and analyze" : "同意并分析";
          const detail = [root, modelLabel(model), "remote" in model ? model.endpoint :
            "local" in model ? localAddress(model) : model.id, en ? "One request for names and relationships. May use quota." :
            "仅发送下列名称与结构关系，请求 1 次，可能消耗额度。", batch.input].join("\n");
          if (await this.api.window.showWarningMessage(view === "calls" ? en ? "Explain call chains?" : "归纳上下游调用关系？" :
            en ? "Explain project structure?" : "归纳目录职责与模块关系？", { modal: true, detail }, approve) !== approve) return;
        }
        if (!this.live(job)) return;
        this.authorizeModel(job, owner, model);
        this.tasks.update(run, { batch: 1, batches: 1 });
        const reply = await this.query(job, owner, model, batch, en);
        if (!this.live(job)) return;
        run.graph = { text: readGraphBriefing(reply, view, en), model: modelLabel(model) };
        if (this.services?.cache) {
          try { await this.services.cache.write(root, key, run.graph); run.saved = true; }
          catch { this.cacheError(en); }
        }
      }, error => failure(error, en));
      return;
    }
    if (view === "classes") {
      await this.loadingClass;
      const current = this.classCache;
      if (!valid() || !classKey || current?.key !== classKey || this.observedClass) return;
      if (visit && (this.classGuide?.rows.some(row => row.nodeId === "overview") ||
          !revision || !access?.claim(revision, current.name))) return;
      this.startClasses(owner, s, classKey, undefined, revision);
      return;
    }
    await this.loading;
    if (!valid() || !this.ai || this.ai.waiting || (visit && owner.doc.isDirty)) return;
    if (s.fileGuide) {
      this.startGuide(owner, s, action === "refreshAnalysis", revision);
      return;
    }
    if (this.observed) {
      // Enabling automatic analysis while a manual preview is being processed
      // must not silently consume the only visit for this function.
      if (revision && !this.observed.autoRevision) this.observed.continueRevision = revision;
      return;
    }
    const context = this.session.summaryContext();
    if (!context) return;
    if (this.job?.automatic) this.interrupt();
    if (this.job) return;
    this.interrupt();
    this.startFunction(action === "refreshAnalysis" ? action : "analyze", owner, context, (s.page?.count ?? 1) > 1, this.ai, revision);
  }

  private graphUpdate(view: GraphView, run: ReadingRun) {
    const current = this.graphs[view];
    if (!current || current.key !== run.resource || !this.ai || this.owner()?.root !== run.root) return;
    const live = this.tasks.live(run);
    this.graphs[view] = { ...current, ...(!run.cancelled && run.graph), loading: false, message: run.error,
      startedAt: live ? run.startedAt : undefined, timeoutMinutes: run.timeoutMinutes };
    this.emit(this.ai);
  }

  private dispatch(request: Params<"readingAi">, confirmed: boolean): boolean {
    const { action, viewKey: view, nodeId, classKey, module, generation, ...stamp } = request;
    const snapshot = this.session.status().snapshot;
    if (!snapshot || !this.ai || !this.session.acceptsPanel(stamp) || snapshot.viewKey !== view) return false;
    if (["moduleAuto", "visit", "analyze", "refreshAnalysis", "stopAnalysis"].includes(action)) {
      if (!module || nodeId || (classKey && module !== "classes")) return false;
      void this.moduleAction(module, action, snapshot, generation, classKey).catch(error => {
        if (!this.ai || !this.session.acceptsPanel(snapshot)) return;
        const message = failure(error, snapshot.language === "en");
        if (module === "calls" || module === "map") {
          this.graphs[module] = { key: module, ...this.graphs[module], loading: false, message };
          this.emit(this.ai);
        } else void this.api.window.showWarningMessage(message);
      });
      return true;
    }
    if (module || generation !== undefined) return false;
    if (!this.session.position && !["architecture", "architectureMain", "architectureBusiness", "architectureFill", "architectureFlow", "architectureVisit", "architectureDrill", "architectureBatch", "architectureRefresh", "architectureCancel", "architectureSetup", "architectureDoc", "architectureSource",
      "cacheSettings", "cancel"].includes(action)) return false;
    const owner = this.owner();
    const architecture = this.services?.architecture;
    const en = snapshot.language === "en";
    if (action === "cacheSettings") {
      void this.api.commands.executeCommand("workbench.action.openSettings", "codeReader.ai.cacheDirectory");
      return true;
    }
    if (action === "architectureSetup") {
      if (!architecture?.displayState.blocked || this.job || nodeId || classKey) return false;
      const live = () => this.session.acceptsPanel(snapshot);
      void architecture.setup(snapshot.language ?? "zh-CN", live, () => {
        if (this.ai && live()) this.emit(this.ai);
      }).catch(() => {
        if (live()) architecture.fail(en ? "Could not open workspace options." : "无法打开工作区选项。");
      });
      return true;
    }
    if (action === "architectureDoc" || action === "architectureSource") {
      const target = architecture?.target;
      if (!target || !architecture.displayState.report || classKey || (action === "architectureSource" ? !nodeId : !!nodeId && !architecture.displayState.report.catalog?.items.some(i => i.id === nodeId && i.detail))) return false;
      const live = () => this.session.acceptsPanel(snapshot) && architecture.target?.root === target.root;
      void architecture.open(target, snapshot.language ?? "zh-CN", nodeId, live).catch(() => {
        if (live()) architecture.fail(nodeId ? en ? "Source changed or excluded. Save and regenerate." :
          "源码已更改、未保存或被排除，请保存后重新生成。" : errors.cache[en ? 1 : 0]);
      });
      return true;
    }
    if (action === "architectureFlow" || action === "architectureDrill" || action === "architectureBatch" || action === "architectureRefresh" || action === "architectureVisit") {
      if (!architecture?.target || classKey !== undefined) return false;
      const root = architecture.target.root;
      const access = this.services?.modules;
      const drill = action === "architectureDrill" || (action === "architectureRefresh" && nodeId &&
        !architecture.displayState.report?.catalog?.items.some(i => i.id === nodeId));
      const revision = !drill && this.mode !== "off" ? access?.get(root)?.revision : undefined;
      if (action === "architectureVisit") {
        if (nodeId && architecture.prioritize(nodeId)) return true;
        const state = architecture.displayState;
        const item = state.report?.catalog?.items.find(i => i.id === nodeId);
        if (!item || item.detail || !revision || state.phase !== "idle" || !access?.claim(revision, "flow/" + nodeId)) return false;
      }
      return architecture.start(snapshot.language ?? "zh-CN", run => this.runArchitecture(architecture, run),
        error => failure(error, en), revision, true, {
          kind: action === "architectureRefresh" ? "redo" : action === "architectureBatch" ? "batch" : action === "architectureDrill" ? "step" : "flow", id: nodeId,
        });
    }
    if (action === "architecture" || action === "architectureMain" || action === "architectureBusiness" ||
        action === "architectureFill" || action === "architectureCancel") {
      if (!architecture?.target || nodeId !== undefined || classKey !== undefined) return false;
      if (action === "architectureCancel") return architecture.cancel();
      return architecture.start(snapshot.language ?? "zh-CN", run => this.runArchitecture(architecture, run),
        error => failure(error, en), undefined, action === "architectureMain", undefined,
        action === "architectureBusiness" ? "business" : action === "architectureFill" ? "fill" : undefined);
    }
    if (action === "cache" && owner && this.services?.cache && !confirmed) {
      const label = en ? "Clear project results" : "清空本地结果";
      const detail = owner.root + "\n" + (en ? "Deletes saved AI summaries, class notes, diagrams and the Markdown report in the current cache folder." :
        "将删除当前缓存目录内本项目的 AI 摘要、归纳、架构图、全局主流程、业务流程图和 Markdown 报告。");
      void this.api.window.showWarningMessage(en ? "Clear local AI results?" : "清空本项目保存的 AI 结果？",
        { modal: true, detail }, label).then(answer => {
          if (answer === label && this.owner()?.root === owner.root) this.dispatch(request, true);
        });
      return true;
    }
    if (action === "hover" || action === "leave") return this.hover(action, snapshot, nodeId);
    if (action === "cancel" && classKey) {
      if (nodeId || classKey !== this.classCache?.key || !this.observedClass) return false;
      this.tasks.cancel(this.observedClass);
      return true;
    }
    if (action === "clearClasses") {
      if (this.job || this.observedClass || !classKey || classKey !== this.classCache?.key) return false;
      if (owner && this.classCache?.key === classKey) {
        void this.services?.cache?.clear(owner.root, this.classCache.name).catch(() => this.cacheError(en));
        this.classCache = { ...this.classCache };
      }
      this.classGuide = this.classNotice = undefined;
      this.emit(this.ai);
      return true;
    }
    if (action === "classes" ? !classKey || !this.services?.classes : nodeId !== undefined || classKey !== undefined) return false;
    if (action === "revoke" || action === "clear" || action === "cancel" || action === "cache") {
      if (action === "cancel" && this.observed) {
        this.tasks.cancel(this.observed);
        return true;
      }
      if (action !== "cancel" && owner)
        this.tasks.cancelRoot(owner.root, action === "clear" ? functionKey(snapshot) : undefined);
      this.interrupt();
      if (action !== "cancel") this.extras = {};
      if (action === "cache" || action === "revoke") this.fileNotes = new Map();
      if (action === "cache") { this.classGuide = this.classNotice = undefined; this.graphs = {}; }
      if (action === "revoke") {
        if (owner) {
          architecture?.cancelRoot(owner.root);
          void this.services?.modules?.disable(owner.root).then(() => { if (this.ai) this.emit(this.ai); });
          this.revoke(owner.root);
        }
        else this.dispose();
      } else if (action === "clear" || action === "cache") {
        if (owner) {
          void this.services?.cache?.clear(owner.root, action === "clear" ? functionPrefix(functionKey(snapshot)) : "")
            .catch(() => this.cacheError(en));
          if (action === "cache") { architecture?.clearResults(); if (this.classCache) this.classCache = { ...this.classCache }; }
        }
        for (const [k, item] of this.briefCache) if (item.root === owner?.root &&
          (action === "cache" || item.fn === functionKey(snapshot))) this.briefCache.delete(k);
        for (const [k, item] of this.saved) if (item.root === owner?.root &&
          (action === "cache" || item.functionKey === functionKey(snapshot))) this.saved.delete(k);
      }
      const saved = action === "cancel" ? this.active(snapshot) : undefined;
      this.emit(saved && saved.root === owner?.root ? saved.state : this.base(snapshot));
      return true;
    }
    if (this.job?.automatic) this.interrupt();
    if (this.job || !owner) return false;
    if (action === "classes" && classKey && this.mode !== "off")
      return this.startClasses(owner, snapshot, classKey, nodeId);
    if (this.observed) return false;
    if (action === "hide" || action === "show") {
      const saved = this.active(snapshot);
      if (!saved && !this.extras.hover && !this.extras.outline && !this.extras.insights) return false;
      if (!saved?.state.transfer && this.mode === "off") return false;
      this.extras.hidden = action === "hide";
      for (const key of [viewKey(snapshot), wholeKey(snapshot)]) {
        const cached = this.briefCache.get(key);
        if (cached) cached.extras.hidden = this.extras.hidden;
      }
      if (!saved) { this.emit({ ...this.ai, visible: action === "show" }); return true; }
      saved.state = { ...saved.state, visible: action === "show" };
      this.emit(saved.state);
      return true;
    }
    const context = this.session.summaryContext() ?? (action === "classes" || !snapshot.diagram && !snapshot.macros?.active &&
      ["context", "forgetRemote", "automation", "remote", "confirmation"].includes(action) ? {
        snapshot, uri: owner.doc.uri.toString(),
        entry: undefined, functionPlan: undefined, functionEntry: undefined, control: [],
        plan: () => ({ complete: false, signature: "Type declaration", targets: [] }),
      } : undefined);
    if (!context) return false;
    this.interrupt();
    const allPages = (snapshot.page?.count ?? 1) > 1 && (action === "whole" || this.saved.has(wholeKey(snapshot)));
    if (this.mode !== "off" && ["generate", "regenerate", "retry", "continue", "whole", "outline", "model", "local"].includes(action))
      return this.startFunction(action, owner, context, allPages, this.ai);
    const job = this.job = { context, token: new this.api.CancellationTokenSource(), allPages, nodeId, classKey };
    if (classKey) this.classNotice = undefined;
    const prior = this.ai;
    this.emit({ ...prior, phase: "running", batch: 0, batches: 0, message: undefined });
    void this.run(action, owner, job, prior).then(() => {
      if (this.job === job && this.ai?.phase === "running") this.emit(prior);
    }).catch((error: unknown) => {
      if (this.job === job) {
        const transfer = isTransfer(action);
        const baseline = error instanceof SummaryError && error.reason === "unsafe" ? this.base(snapshot) : prior;
        const problem = transfer && !(error instanceof SummaryError) ? new SummaryError("transfer") : error;
        const en = snapshot.language === "en";
        if (classKey) {
          this.classNotice = failure(problem, en);
          this.emit(prior);
          return;
        }
        const ordinary = ["generate", "regenerate", "retry", "continue"].includes(action);
        this.emit({ ...baseline, phase: ordinary ? "error" : baseline.phase,
          message: action === "confirmation" ? en ? "Could not update user settings." : "无法更改 VS Code 用户设置。" : failure(problem, en) });
      }
    }).finally(() => {
      if (this.job === job) { this.job = undefined; job.token.cancel(); job.token.dispose(); }
    });
    return true;
  }

  private startFunction(action: AiAction, owner: Owner, context: Context, allPages: boolean, previous: ReadingAi, autoRevision?: string) {
    const s = context.snapshot;
    const outline = action === "outline";
    const combined = action === "analyze" || action === "refreshAnalysis";
    const whole = outline || allPages;
    // Resolve the lazy plan while its parser is still owned by the reader.
    // Keep only the approved projection, never consult the next active editor for input.
    let plan: SummaryPlan;
    try {
      const selected = whole ? context.functionPlan?.() ?? (outline ? context.plan() : undefined) : context.plan();
      if (!selected) throw new SummaryError("unsafe");
      plan = selected;
    } catch {
      this.emit({ ...previous, message: errors.unsafe[s.language === "en" ? 1 : 0] });
      return true;
    }
    const snapshot = { ...s, ai: undefined, project: undefined };
    const captured = { ...context, snapshot, plan: () => plan, functionPlan: whole ? () => plan : undefined };
    const prior = this.saved.get(allPages ? wholeKey(s) : viewKey(s));
    const hash = fingerprint(plan);
    const saved = prior?.fingerprint === hash ? prior : undefined;
    const fill = combined && action === "analyze" && saved && !saved.state.waiting;
    const summaryReady = fill && saved.state.phase === "done" && !saved.state.pending && !saved.state.failed;
    const needOutline = combined && (action === "refreshAnalysis" || !this.extras.outline);
    if (summaryReady && !needOutline) {
      this.extras.hidden = false;
      this.emit({ ...saved.state, visible: true });
      return true;
    }
    const next = !combined ? action : summaryReady ? "outline" :
      fill && (saved.state.failed || saved.state.overview === "retry") ? "retry" :
      fill && saved.state.pending ? "continue" : "regenerate";
    const kind = next === "outline" ? "outline" : needOutline ? "combined" : "summary";
    const target = "flow:" + functionKey(s) + s.language + hash;
    const access = this.services?.modules;
    if (autoRevision && !access?.claim(autoRevision, target)) return true;
    // Explicit toolbar actions keep their normal model choice and preview.
    // Only an actual automatic visit can use the stored grant in place of approval.
    const continuous = !!autoRevision || (!owner.doc.isDirty && !!access?.get(owner.root) &&
      (combined || ["whole", "generate", "regenerate", "continue"].includes(action)));
    return this.tasks.start({ root: owner.root, uri: owner.doc.uri, snapshot, kind, autoRevision,
      fingerprint: hash, whole, prior: saved }, async run => {
      const job: Job = { context: captured, token: run.token, allPages, background: run, continuous };
      const en = s.language === "en";
      if (kind === "combined") {
        try { job.combined = outlineTask(plan, captured.control).batch; }
        catch (error) { run.error = failure(error, en); }
      }
      await this.run(next, owner, job, previous);
      // The outline uses the approved source projection, never the model's
      // summaries. A bad row or function guide must not suppress it. Stop on
      // transport, permission and provider errors as before.
      if (continuous && job.requestFailed) return;
      if (job.combined && job.approved && this.live(job)) {
        job.correcting = false;
        if (run.result) run.checkpoint = run.result;
        await this.explain("outline", owner, job, previous, en);
      }
      const revision = run.continueRevision;
      if (!continuous && revision && this.live(job) && run.result?.state.phase === "done" && run.result.state.pending &&
          !run.error && !owner.doc.isDirty && owner.doc.version === s.documentVersion &&
          access?.allows(owner.root, revision) && access.claim(revision, target)) {
        run.prior = run.checkpoint = run.result;
        run.autoRevision = revision;
        await this.run("continue", owner, { context: captured, token: run.token, allPages, background: run, continuous: true }, previous);
      }
    }, error => failure(error, s.language === "en"));
  }

  private functionUpdate(run: ReadingRun) {
    const s = this.session.status().snapshot;
    const owner = this.owner();
    const live = this.tasks.live(run);
    const fn = functionKey(run.snapshot);
    // A job can finish on another function, or in a newly opened panel. Evict
    // stale memory entries so that a later visit reads the replacement on disk.
    if (!live && !run.cancelled && (run.result || run.outline)) {
      if (run.result) for (const [k, item] of this.saved) {
        if (item.root === run.root && item.functionKey === fn && (run.whole || k === viewKey(run.snapshot))) this.saved.delete(k);
      }
      if (run.outline) for (const [k, item] of this.briefCache) {
        if (item.root === run.root && item.fn === fn && item.extras.outline) this.briefCache.delete(k);
      }
    }
    if (!s || !this.ai || !this.session.accepts(s) || owner?.root !== run.root ||
        functionKey(s) !== fn || s.language !== run.snapshot.language) return;
    if (live) {
      this.observed = run;
      this.emit(run.checkpoint && this.session.accepts(run.snapshot) ? run.checkpoint.state : this.ai);
      return;
    }
    if (this.observed !== run) return;
    this.observed = undefined;
    const context = this.session.summaryContext();
    if (!context || this.mode === "off") { this.emit(this.base(s)); return; }
    let matches = false;
    try {
      const plan = run.whole ? context.functionPlan?.() ?? context.plan() : context.plan();
      matches = (run.whole || s.viewKey === run.snapshot.viewKey) && fingerprint(plan) === run.fingerprint;
    } catch { /* The old snapshot remains available only via a matching cache entry. */ }
    if (!matches) { this.emit(this.ai); return; }
    const model = this.grants.get(run.root);
    const grant = { authorized: !!model, model: model ? modelLabel(model) : this.ai.model };
    if (run.error && !run.result) {
      this.emit({ ...this.ai, ...grant, phase: run.kind === "outline" ? this.ai.phase : "error", message: run.error });
      return;
    }
    if (run.outline && !run.cancelled) {
      this.extras.outline = run.outline;
      this.extras.hidden = false;
      this.rememberBrief(wholeKey(s), { root: run.root, fn, fingerprint: run.fingerprint,
        modelKey: run.modelKey ?? "", extras: { outline: run.outline } });
    }
    const result = run.cancelled ? run.checkpoint?.previousComplete ?? run.checkpoint : run.result;
    if (result) {
      const state = { ...result.state, authorized: !!model, message: run.error ?? result.state.message };
      this.remember(run.whole ? wholeKey(s) : viewKey(s), { ...result, state });
      this.extras.hidden = false;
      this.extras.hover = undefined;
      this.emit(state);
      return;
    }
    this.emit({ ...this.ai, ...grant, ...(run.outline ? { visible: true, message: undefined } : {}) });
  }

  private authorizeModel(job: ModelJob, owner: Owner, model: Model) {
    if (job.background) {
      job.background.direct = job.direct;
      job.background.modelKey = identity(model);
      if (!("local" in model) && !("remote" in model)) job.background.model = model;
    }
    if (this.ai) this.grants.set(owner.root, model);
  }

  private async finishSummary(run: ReadingRun, result: Saved) {
    if (!this.tasks.live(run)) return;
    const { items, model, transfer, allPages, overview, phase } = result.state;
    if (result.previousComplete && phase === "error") {
      const previous = result.previousComplete;
      run.result = { ...previous, state: { ...previous.state, message: result.state.message ||
        (run.snapshot.language === "en" ? "Refresh failed. Previous results retained." : "重新生成未完成，已保留上次结果。") } };
      run.refreshFailed = true;
      return;
    }
    if (phase === "done" && !result.state.pending) result.previousComplete = undefined;
    if (items.length && !result.previousComplete && this.services?.cache) {
      try {
        await this.services.cache.write(run.root, cacheName(run.snapshot, "summary", allPages),
          { fingerprint: result.fingerprint, items, model, transfer, retryGuide: overview === "retry" });
        run.saved = true;
      } catch { this.cacheError(run.snapshot.language === "en"); }
    }
    run.result = result;
  }

  private cacheBriefs(owner: Owner, model: Model, snapshot: ReadingSnapshot, plan: SummaryPlan) {
    const hash = fingerprint(plan);
    void this.services?.cache?.write(owner.root, cacheName(snapshot, "hover"),
      { fingerprint: hash, items: this.extras.hover, model: modelLabel(model) })
      .catch(() => this.cacheError(snapshot.language === "en"));
    this.rememberBrief(viewKey(snapshot), { root: owner.root, fn: functionKey(snapshot), fingerprint: hash,
      modelKey: identity(model), extras: { hover: this.extras.hover, hidden: this.extras.hidden } });
  }

  private rememberBrief(key: string, value: { root: string; fn: string; fingerprint: string; modelKey: string; extras: Extras }) {
    this.briefCache.delete(key);
    this.briefCache.set(key, value);
    const first = this.briefCache.keys().next().value;
    if (first && this.briefCache.size > 30) this.briefCache.delete(first);
  }

  invalidateContext() {
    this.classCache = undefined;
    this.graphs = {};
    if (!this.observedClass && !this.extras.insights && !this.job?.dependency && !this.classGuide && !this.job?.classKey && !this.classNotice) return;
    this.observedClass = undefined;
    if (this.job?.dependency || this.job?.classKey) this.interrupt();
    this.classGuide = this.classNotice = undefined;
    this.extras.insights = undefined;
    const s = this.session.status().snapshot;
    if (s && this.ai) this.emit(this.active(s)?.state ?? this.base(s));
  }

  private hover(action: "hover" | "leave", snapshot: ReadingSnapshot, nodeId?: string) {
    if (!nodeId || !["hover", "auto"].includes(this.mode) ||
        !snapshot.sources.some(s => s.nodeId === nodeId)) return false;
    if (action === "leave") {
      if (this.hovering !== nodeId) return false;
      this.hovering = undefined;
      clearTimeout(this.timer);
      if (this.job?.automatic === "hover") this.interrupt();
      return true;
    }
    if (this.pendingAuto || (this.job && this.job.automatic !== "hover") || this.ai?.transfer || !this.ai?.visible) return false;
    if (this.hovering === nodeId) return true;
    if (this.job?.automatic === "hover") this.interrupt();
    clearTimeout(this.timer);
    this.hovering = nodeId;
    if (!this.ai.items.some(i => i.nodeId === nodeId)) {
      this.timer = setTimeout(() => {
        if (this.hovering === nodeId && this.session.accepts(snapshot)) this.background("hover", nodeId);
      }, 400);
    }
    return true;
  }

  private background(mode: "hover" | "auto", nodeId?: string) {
    this.pendingAuto = undefined;
    const owner = this.owner(), context = this.session.summaryContext();
    const model = owner && this.grants.get(owner.root);
    if (!context || !model || !owner || this.job || this.observed || this.ai?.transfer || owner.doc.isDirty ||
        (this.mode !== "auto" && !(this.mode === "hover" && mode === "hover"))) return;
    if (this.verified.get(owner.root) !== identity(model)) return;
    if (mode === "auto") {
      const id = JSON.stringify([owner.root, identity(model), wholeKey(context.snapshot)]);
      if ((context.snapshot.page?.index ?? 0) !== 0 || this.warmed.size >= 100 || this.warmed.has(id)) return;
      this.warmed.add(id);
    }
    const job: Job = { context, allPages: false, automatic: mode, nodeId, token: new this.api.CancellationTokenSource() };
    this.job = job;
    const key = viewKey(context.snapshot);
    const run = async () => {
      await this.permitted(owner);
      if (!this.live(job)) return;
      const plan = context.plan();
      const indices = plan.targets.flatMap((t, i) => !nodeId || t.nodeId === nodeId ? [i] : []);
      if (!indices.length) return;
      const batch = batches(nodeId ? { ...plan, complete: false } : plan, indices, 6000)[0];
      if (!batch) return;
      screenPlan({ ...plan, targets: plan.targets.filter((_, i) => batch.indices.includes(i)) });
      const en = context.snapshot.language === "en";
      const count = this.attempts.get(owner.root) ?? 0;
      if (count >= 100) {
        this.automatic.delete(owner.root);
        if (this.ai) this.emit({ ...this.ai, message: en ? "Background limit reached. Manual requests only." :
          "本项目已达到 100 次后台请求上限，本次面板改为手动生成。" });
        return;
      }
      this.attempts.set(owner.root, count + 1);
      const response = await this.query(job, owner, model, batch, en);
      if (!this.live(job)) return;
      const result = decodeModel(response, plan, batch, context.entry, en);
      const items = result.items.map(row => ({ ...row, origin: modelLabel(model) }));
      if (!items.length) throw new SummaryError("invalid", result.issue);
      if (nodeId) {
        this.extras.hover = mergeItems(this.extras.hover ?? [], items).slice(-120);
        this.cacheBriefs(owner, model, context.snapshot, plan);
        const previous = this.active(context.snapshot)?.state ?? this.base(context.snapshot);
        this.emit(previous);
        return;
      }
      const total = plan.targets.length;
      const pending = total - batch.indices.length;
      const incomplete = !pending && !result.failed.length && result.guideProblem;
      const state: ReadingAi = { ...this.base(context.snapshot), phase: result.failed.length || incomplete ? "error" : "done",
        overview: incomplete ? "retry" : undefined,
        items, pending, total, failed: result.failed.length,
        message: incomplete ? guideMessage(incomplete, en) :
          pending ? en ? "First batch ready. Enable Automatic analysis to finish the function." :
            "首批预热完成。开启「进入模块自动分析」可自动补全函数。" : undefined };
      this.save(key, { functionKey: functionKey(context.snapshot), root: owner.root, modelKey: identity(model),
        guideProblem: result.guideProblem, rowIssue: result.failed.length ? result.issue : undefined,
        fingerprint: fingerprint(plan), state, processed: new Set(batch.indices), errors: new Set(result.failed) });
    };
    void run().catch((error: unknown) => {
      if (this.live(job) && this.ai) this.emit({ ...this.ai, message: failure(error, context.snapshot.language === "en") });
    }).finally(() => {
      if (this.job === job) { this.job = undefined; job.token.cancel(); job.token.dispose(); }
    });
  }

  private async configureAutomation(owner: Owner, job: Job, en: boolean) {
    const root = owner.root;
    const configured = this.api.workspace.getConfiguration("codeReader").get<string>("ai.mode");
    const modes = [
      { label: en ? "Manual only" : "仅手动生成", id: "manual" as const },
      { label: en ? "Hover · 400 ms" : "悬停摘要 · 400 毫秒", id: "hover" as const },
      { label: en ? "Prewarm first batch only · 800 ms + hover" : "仅预热首批 · 800 毫秒，并启用悬停摘要", id: "auto" as const },
    ];
    const choice = await this.api.window.showQuickPick(modes.map(m => ({ ...m,
      description: configured === m.id ? en ? "Preferred" : "设置中的首选项" : undefined })),
      { placeHolder: en ? "This project and panel only" : "仅对当前项目和本次面板生效" });
    if (!choice || !this.live(job)) return;
    if (choice.id === "manual") {
      this.automatic.delete(root);
      this.extras.hover = undefined;
    } else {
      const model = this.grants.get(root);
      if ((this.attempts.get(root) ?? 0) >= 100) {
        void this.api.window.showInformationMessage(en ? "Background limit reached for this panel." : "本项目已达到本次面板的后台请求上限。");
        return;
      }
      if (!model || this.verified.get(root) !== identity(model)) {
        void this.api.window.showInformationMessage(en ? "Run a successful manual request first." : "请先手动生成一次，确认模型可用。");
        return;
      }
      const yes = en ? "Allow automatic requests" : "允许自动发送";
      const detail = [root, choice.label, modelLabel(model), "remote" in model ? model.endpoint : "local" in model ? localAddress(model) : model.id,
        en ? "Up to 100 background requests per project in this panel." : "本面板每项目最多 100 次后台请求，预热仅限同一版本函数的第一段首批。",
        en ? "Only saved files in this project. Hover sends a node. Auto can also send the first batch for each function. No preview per request. May use quota. Close the panel or revoke to stop." :
          "仅处理此项目已保存的文件。悬停会发送所在节点，自动预热还会发送每个函数的首批语句。包含签名和相关条件编译指令，可能离开本机并消耗额度。每次不再预览，关闭面板或撤销可停止。"].join("\n");
      const answer = await this.api.window.showWarningMessage(en ? "Allow background code sharing?" : "允许后台发送代码？", { modal: true, detail }, yes);
      if (answer !== yes || !this.live(job) || this.grants.get(root) !== model) return;
      await this.permitted(owner);
      if (!this.live(job)) return;
      this.automatic.set(root, { mode: choice.id, modelKey: identity(model) });
    }
    this.emit({ ...(this.active(job.context.snapshot)?.state ?? this.base(job.context.snapshot)),
      message: choice.label });
    const selected = this.grants.get(root);
    if (choice.id === "auto" && selected && !this.saved.has(this.currentKey(job.context.snapshot)))
      this.scheduleWarm(job.context.snapshot, owner, selected);
  }

  private live(job: ModelJob) {
    if (job.background) return this.tasks.live(job.background);
    if (job.architecture) return !!this.services?.architecture?.live(job.architecture);
    return this.job === job && !job.token.token.isCancellationRequested && this.session.accepts(this.job.context.snapshot);
  }

  private async select(owner: Pick<Owner, "root">, job: ModelJob, force: boolean, en: boolean, analysis = false): Promise<Model | "copy" | undefined> {
    const revision = job.background?.autoRevision ?? job.architecture?.autoRevision;
    if (revision) {
      if (!this.services?.modules) throw new SummaryError("denied");
      return this.services.modules.resolve(owner.root, revision, job.token.token);
    }
    const { lm, window } = this.api;
    const known = this.grants.get(owner.root);
    if (!force && known && ("local" in known || "remote" in known)) return known;
    const models = await lm?.selectChatModels?.() ?? [];
    if (!this.live(job)) return;
    if (!force && !models.length && !analysis) throw new SummaryError("missing");
    const same = known && models.find(m => identity(m) === identity(known));
    if (!force && same) return same;
    if (!force && known) throw new SummaryError("missing");
    if (!force && models.length === 1 && !job.architecture) return models[0];
    const choice = await window.showQuickPick([
      { label: en ? "Local model…" : "本地模型…", description: "Ollama / LM Studio / OpenAI compatible", model: undefined },
      ...((job.architecture || analysis) && this.services) ? [{ label: en ? "Remote model…" : "远程模型…",
        description: en ? "Select saved model or configure HTTPS" : "选择已保存模型或配置 HTTPS 接口", model: "remote" as const }] : [],
      ...analysis ? [] : [{ label: en ? "Copy AI task" : "复制 AI 任务", description: en ? "Use another AI" : "交给其他 AI 生成后粘贴结果", model: "copy" as const }],
      ...models.map(m => ({ label: m.name, description: m.vendor + " · " + m.id, model: m })),
    ], { placeHolder: job.architecture ? en ? "Select a model for project architecture" : "选择用于全局架构分析的模型" :
      this.skipConfirmation && !job.classKey ? en ? "Selecting a model sends code without a preview" : "已开启免确认生成，选定模型后直接发送代码"
      : en ? "Choose a VS Code or local model" : "选择 VS Code 或本地模型", ignoreFocusOut: true }, job.token.token);
    if (!choice || !this.live(job)) return;
    if (choice.model === "remote") return this.services &&
      configureRemote(this.api, this.services.secrets, owner.root, en, () => this.live(job));
    return choice.model ?? chooseLocal(this.api, job.token.token, en, !job.classKey && !job.architecture && this.skipConfirmation);
  }

  private async preview(owner: Owner, job: Job, model: Model, list: Batch[], en: boolean, overview: boolean, repair: boolean) {
    const { snapshot: s } = job.context;
    const fixes = repair ? Number(!!list.length) + Number(overview || !!list[0]?.whole) : 0;
    const requests = list.length + Number(overview) + fixes + Number(!!job.combined);
    const notes = [
      owner.root, s.fileName + " · " + s.title + " · " + modelLabel(model) + " (" + model.id + ")",
      job.combined ? en ? "Includes one additional request for the AI flow diagram." : "包含 1 次额外请求，生成函数概要图。" : "",
      !list.length ? (en ? "Retry the guide only" : "仅重试函数介绍") : list[0]?.whole ? (en ? "Full function" : "完整函数") :
        (en ? "Local fragments only" : "仅局部片段") + " · " + list.reduce((n, b) => n + b.indices.length, 0) + (en ? " targets" : " 个目标"),
      job.allPages ? (en ? "All sections of this function" : "范围为本函数所有分段") :
        s.page && s.page.count > 1 ? (en ? "Section " : "当前段 ") + (s.page.index + 1) + "/" + s.page.count : "",
      overview ? en ? "Includes one guide request using the signature, build conditions and verified briefs from all batches, including prior results." :
        "含 1 次函数介绍请求。将向所选服务发送函数签名、条件编译信息和各批已校验的简述，包括之前生成或导入的简述。" : "",
      fixes ? en ? "Includes up to " + fixes + " extra requests to the same model for format errors. Only failed targets or verified briefs, signature and build conditions for guide repair. May use quota." :
        "含最多 " + fixes + " 次同模型格式纠错，可能消耗额度。仅补发失败目标，函数介绍纠错只用签名、编译条件和已校验的语句简述。" : "",
      owner.doc.isDirty ? (en ? "Includes unsaved edits." : "包括尚未保存的修改。") : "",
      "remote" in model ? model.endpoint + (en ? " · External provider" : " · 远程服务") :
      "local" in model ? localAddress(model) + (en ? " · Check that the service and model do not forward code externally." :
        " · 请确认本机服务及模型不会将代码转发到外部。") :
        en ? "The provider will receive this code for counting and generation. This may consume quota." :
          "以下代码将交给所选服务计数和生成，可能消耗额度。请先检查敏感信息。",
      "remote" in model ? en ? "Manual remote requests always require approval." : "手动请求远程接口时始终需要确认。" :
      en ? "To skip this prompt, enable AI analysis → Skip confirmation." :
        "当前每次均需确认。如需跳过此弹窗，请开启「AI 分析 → 免确认生成（全局）」。",
    ].filter(Boolean).join("\n");
    const approved = en ? "Approve and generate" : "同意并生成";
    const answer = await this.api.window.showWarningMessage(
      en ? `Send to ${modelLabel(model)}? Up to ${requests} requests` : `交给 ${modelLabel(model)}？最多请求 ${requests} 次`,
      { modal: true, detail: notes + "\n\n" + [...list, ...job.combined ? [job.combined] : []].map((b, i) => `[${i+1}]\n${b.input}`).join("\n\n") }, approved);
    return answer === approved;
  }

  private async query(job: ModelJob, owner: Owner | ArchitectureTarget, model: Model, batch: Batch, en: boolean) {
    const token = job.token.token;
    const guard = async (afterReply = false) => {
      if ("folder" in owner) {
        if (!job.architecture || !job.validateSources || this.mode === "off" ||
          job.architecture.target !== owner) throw new SummaryError("unsafe");
      } else await this.permitted(owner, false, job.background);
      if (job.correcting && !this.autoRepair) throw new SummaryError("denied");
      if (job.automatic && (!("doc" in owner) || owner.doc.isDirty || this.mode !== "auto" && !(job.automatic === "hover" && this.mode === "hover")))
        throw new SummaryError("denied");
      if (job.validateSources && !await job.validateSources(afterReply)) throw new SummaryError("unsafe");
      if (job.dependency && !await job.dependency.valid()) throw new SummaryError("unsafe");
      const revision = job.background?.autoRevision ?? job.architecture?.autoRevision;
      if (revision && !this.services?.modules?.allows(owner.root, revision, model)) throw new SummaryError("denied");
      const authorized = job.background ? job.background.modelKey === identity(model) : job.architecture || this.grants.get(owner.root) === model;
      if (token.isCancellationRequested || !this.live(job) || !authorized || (job.direct && !this.skipConfirmation)) throw new SummaryError("denied");
    };
    const input = (job.architecture && batch.retryHint ?
      "Previous reply failed validation (" + batch.retryHint + "). Correct it. Keep text short and return complete JSON.\n" : "") + prompt(batch, en);
    // Undefined keeps the provider's usual limit. Zero explicitly disables our deadline.
    const request = job.architecture ?? job.background;
    const timeoutMs = request ? request.timeoutMinutes * 60_000 : undefined;
    if ("remote" in model) {
      if (!this.services) throw new SummaryError("remote");
      const reply = await queryRemote(this.services.secrets, owner.root, model, input, token, guard, timeoutMs);
      await guard(true);
      return reply;
    }
    if ("local" in model) {
      await guard();
      const reply = await queryLocal(model, input, token, timeoutMs);
      await guard(true);
      return reply;
    }
    const message = this.api.LanguageModelChatMessage.User(input);
    const execute = async () => {
      await guard();
      const count = await model.countTokens(message, token);
      if (!Number.isFinite(count) || count + 64 > model.maxInputTokens) throw new SummaryError("size");
      await guard();
      const response = await model.sendRequest([message], {}, token);
      let buffer = "";
      for await (const chunk of response.text) {
        if (token.isCancellationRequested || !this.live(job)) throw new SummaryError("denied");
        if (buffer.length + chunk.length > 32768) throw new SummaryError("invalid", "large");
        buffer += chunk;
      }
      await guard(true);
      return buffer;
    };
    let clock: ReturnType<typeof setTimeout> | undefined;
    let listener: vscode.Disposable | undefined;
    try {
      return await Promise.race([execute(), new Promise<never>((_, reject) => {
        const timeout = timeoutMs ?? (job.automatic || batch.analysis === "context" ? 30_000 : 120_000);
        if (timeout > 0) clock = setTimeout(() => reject(new SummaryError("timeout")), timeout);
        listener = token.onCancellationRequested(() => reject(new SummaryError("denied")));
      })]);
    } finally {
      clearTimeout(clock);
      listener?.dispose();
    }
  }

  private remember(key: string, result: Saved) {
    this.restored = result;
    this.saved.set(key, result);
    const oldest = this.saved.keys().next().value;
    if (this.saved.size > 30 && oldest) this.saved.delete(oldest);
  }

  private save(key: string, result: Saved) {
    const s = this.session.status().snapshot;
    const { items, model, transfer, waiting, allPages, overview } = result.state;
    if (s && items.length && !waiting) {
      void this.services?.cache?.write(result.root, cacheName(s, "summary", allPages),
        { fingerprint: result.fingerprint, items, model, transfer, retryGuide: overview === "retry" })
        .catch(() => this.cacheError(s.language === "en"));
    }
    this.remember(key, result);
    this.emit(result.state);
  }

  private async transfer(action: AiAction, owner: Owner, job: Job, plan: SummaryPlan, prior: Saved | undefined) {
    const s = job.context.snapshot;
    const en = s.language === "en";
    const errors = new Set(prior?.errors);
    let items = prior?.state.items ?? [];
    let task: Task | undefined;
    let message: string;
    if (action === "copy" || action === "copyFailed") {
      const done = covered(plan, items);
      const all = plan.targets.map((_, i) => i);
      const missing = all.filter(i => !done.has(i));
      const indices = action === "copyFailed" ? all.filter(i => errors.has(i)) : missing.length ? missing : all;
      if (action === "copyFailed" && !indices.length) throw new SummaryError("task");
      const prepared = prepareTask(plan, indices, en);
      task = prepared.task;
      const ok = en ? "Copy task" : "确认复制";
      const count = task.indices.length;
      const title = en ? `Copy an AI task for ${count} targets?` : `复制 AI 任务？本次 ${count} 个目标`;
      const detail = [
        owner.root, s.fileName + " · " + s.title,
        task.whole ? en ? "Full function" : "完整函数" : en ? "Selected fragments" : "仅局部片段",
        job.allPages ? en ? "All sections" : "覆盖本函数各分段" : "",
        owner.doc.isDirty ? en ? "Includes unsaved edits." : "包括尚未保存的修改。" : "",
        en ? "No request will be sent. Clipboard history or sync may retain code. Check before sharing with another AI." :
          "插件不会发送请求。剪贴板历史或跨设备同步可能保留源码，请先确认能否交给其他 AI。",
        prepared.text,
      ].filter(Boolean).join("\n\n");
      if (await this.api.window.showWarningMessage(title, { modal: true, detail }, ok) !== ok || !this.live(job)) return;
      await this.permitted(owner, true);
      if (!this.live(job)) return;
      await this.api.env.clipboard.writeText(prepared.text);
      message = en ? `Copied ${count} targets. Ask another AI, then copy its JSON and choose Paste AI result.` :
        `已复制 ${count} 个目标。交给其他 AI 后，复制它返回的 JSON，再点「粘贴 AI 结果」。`;
    } else {
      if (!prior?.task) throw new SummaryError("task");
      const raw = await readResult(this.api, action === "file", en, () => this.live(job));
      if (raw === undefined || !this.live(job)) return;
      const imported = importTask(raw, prior.task, plan, job.allPages ? job.context.functionEntry : job.context.entry, en);
      items = mergeItems(items, imported);
      message = en ? `Imported ${imported.length} summaries.` : `已导入 ${imported.length} 条说明。`;
    }
    if (!this.live(job)) return;
    await this.permitted(owner, true);
    if (!this.live(job)) return;
    const processed = covered(plan, items);
    for (const i of processed) errors.delete(i);
    for (const i of errors) processed.add(i);
    const pending = plan.targets.length - processed.size;
    if (!task && (pending || errors.size)) message += en ? " Copy a new task for missing items." : "可再次复制任务，补齐未返回的目标。";
    const state: ReadingAi = { ...this.base(s), allPages: job.allPages, transfer: true, waiting: !!task, phase: "done", message,
      items, total: plan.targets.length, pending, failed: errors.size };
    this.save(job.allPages ? wholeKey(s) : viewKey(s), { root: owner.root, functionKey: functionKey(s), fingerprint: fingerprint(plan),
      modelKey: prior?.modelKey ?? "", processed, errors, state, task });
  }

  private startClasses(owner: Owner, s: ReadingSnapshot, key: string, nodeId?: string, autoRevision?: string) {
    const current = this.classCache;
    if (!current || current.key !== key || this.observedClass || !this.services?.classes || !this.ai) return false;
    // Resolve the projection synchronously, before progress UI or model selection can change the view.
    const pending = this.services.classes(key, nodeId).catch(() => undefined);
    // A click immediately after indexing may beat restoration of existing member notes.
    const prior = this.classGuide;
    const en = s.language === "en";
    const snapshot = { ...s, ai: undefined, project: undefined };
    this.classNotice = undefined;
    return this.tasks.start({ root: owner.root, uri: owner.doc.uri, snapshot, resource: current.name, autoRevision,
      targetLabel: current.label, kind: nodeId ? "members" : "classes", fingerprint: current.name, whole: false },
      async run => {
        const source = await pending;
        if (!source || classesName(source.graph, s.language) !== current.name) throw new SummaryError("unsafe");
        await this.permitted(owner, false, run);
        let existing = prior;
        if (!existing && this.services?.cache) {
          const saved = classSchema.safeParse(await this.services.cache.read(owner.root, current.name));
          if (saved.success) existing = { key, ...saved.data };
        }
        if (!this.tasks.live(run)) return;
        const job = { token: run.token, classKey: key, background: run, nodeId, validateSources: source.valid };
        await this.explainClasses(owner, job, source, existing, en);
      }, error => failure(error, en));
  }

  private classUpdate(run: ReadingRun) {
    const current = this.classCache;
    if (!this.ai || !current || current.name !== run.resource || this.owner()?.root !== run.root) return;
    if (this.tasks.live(run)) this.observedClass = run;
    else {
      if (this.observedClass !== run) return;
      this.observedClass = undefined;
      if (!run.cancelled) {
        if (!run.error && run.classGuide) {
          this.classGuide = { ...run.classGuide, key: current.key };
          this.classCache = { ...current }; // Retire a pending read of the previous version.
        }
        this.classNotice = run.error ?? run.classNotice;
      }
    }
    this.emit(this.ai);
  }

  private async explainClasses(owner: Owner, job: ModelJob & { background: ReadingRun; classKey: string; nodeId?: string },
    source: ClassSource, prior: ReadingAi["classGuide"], en: boolean) {
    const run = job.background;
    const task = classBriefing(source, job.nodeId, prior?.rows);
    const model = await this.select(owner, job, false, en, true);
    if (!model || model === "copy" || !this.live(job)) return;
    const label = modelLabel(model);
    const { overview, optional } = task;
    const both = overview.length && optional.length;
    const all = overview.concat(optional);
    const title = job.nodeId ? en ? "Explain these members?" : "讲解这个类型的成员？" :
      en ? "Explain the visible class diagram?" : "归纳当前类图中的职责和协作关系？";
    const include = task.remaining ? en ? "Include focus members" : "归纳并讲解中心类成员" :
      en ? "Include members" : "归纳并讲解成员";
    const approve = (both ? include : en ? "Approve" : "同意并生成") + " (" + all.length + ")";
    const basic = (en ? "Diagram only" : "仅归纳类图") + " (" + overview.length + ")";
    const detail = [owner.root, label, "remote" in model ? model.endpoint : "local" in model ? localAddress(model) : model.id,
      ...source.files,
      en ? "Only the declarations below are sent. Numbers on buttons indicate requests. May use quota." :
        "仅发送下列声明信息。按钮括号内为请求次数，可能消耗额度。",
      task.remaining && !job.nodeId ? en ? "Large graph. Select another class to explain its members separately." :
        "当前类图较大，可点选其他类单独讲解成员。" : "",
      ...all.map((batch, i) => (i === overview.length ? en ? "Member details\n" : "成员详情\n" : "") + batch.input),
    ].filter(Boolean).join("\n");
    const answer = run.autoRevision ? (both ? basic : approve) : await this.api.window.showWarningMessage(title, { modal: true, detail }, approve, ...both ? [basic] : []);
    if (!this.live(job) || (answer !== approve && !(both && answer === basic))) return;
    const batches = answer === approve ? all : overview;
    await this.permitted(owner, false, run);
    if (!this.live(job) || !await source.valid() || !this.live(job)) throw new SummaryError("unsafe");
    this.authorizeModel(job, owner, model);
    const rows = new Map(prior?.rows.map(r => [r.nodeId, r]));
    let failed = 0;
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      if (!batch || !this.live(job)) return;
      this.tasks.update(run, { batch: i + 1, batches: batches.length });
      const response = await this.query(job, owner, model, batch, en);
      if (!this.live(job)) return;
      const result = summaryAttempt(response, task.plan, batch, undefined, en);
      for (const item of result.items) rows.set(item.nodeId, { ...item, origin: label });
      failed += result.failed.length;
      if (!result.items.length) throw new SummaryError("invalid", result.issue ?? "omitted");
    }
    if (!this.live(job)) return;
    if (this.grants.get(owner.root) === model) this.verified.set(owner.root, identity(model));
    if (!failed || !prior) {
      const guide = { model: label, rows: [...rows.values()] };
      run.classGuide = { key: job.classKey, ...guide };
      if (this.services?.cache && run.resource) {
        try {
          await this.services.cache.write(owner.root, run.resource, guide);
          run.saved = true;
        } catch { this.cacheError(en); }
      }
    }
    if (failed) run.classNotice = en ? failed + " incomplete. Retry to fill gaps." : "有 " + failed + " 项未生成，可重新点击补全。";
    else if (task.remaining || (both && answer === basic)) run.classNotice = job.nodeId ? en ? "Select the member action again to continue." :
      "本次已达预览上限，再点讲解成员可继续。" : en ? "Select a type to explain members separately." : "可点选类型，单独讲解成员。";
  }

  private async explain(action: "outline" | "context", owner: Owner, job: Job, previous: ReadingAi, en: boolean) {
    const s = job.context.snapshot;
    let plan: SummaryPlan;
    try {
      plan = action === "outline" ? job.context.functionPlan?.() ?? job.context.plan() : job.context.plan();
      screenPlan(plan);
    } catch { throw new SummaryError("unsafe"); }
    if (action === "context") {
      if (!this.services || s.macros?.active) throw new SummaryError("emptyContext");
      job.dependency = await this.services.context();
    }
    if (!this.live(job)) return;
    const request = job.dependency ? contextBriefing(plan, job.dependency, job.context.control) :
      outlineTask(plan, job.context.control);
    const model = job.approved ?? await this.select(owner, job, false, en, true);
    if (!model || model === "copy" || !this.live(job)) return;
    // Explicit consent is required for the exact set of dependencies, even
    // when the user has enabled skip-confirmation for ordinary summaries.
    if (!job.approved && !job.background?.autoRevision && (job.dependency || !this.skipConfirmation || "remote" in model)) {
      const approve = en ? "Approve and generate" : "同意并生成";
      const title = job.dependency ? en ? "Send these dependency excerpts?" : "发送这些函数和类型片段？" :
        en ? "Create an AI flow for this function across all sections?" : "向模型发送本函数各段的语句，生成 AI 主流程图？";
      const detail = [owner.root, s.fileName, modelLabel(model), "remote" in model ? model.endpoint :
        "local" in model ? localAddress(model) : model.id, ...(job.dependency?.files ?? []),
        en ? "One request" : "请求次数 · 1",
        en ? "The service receives these excerpts and may use quota. Check unsaved and sensitive content." :
          "服务会收到下方片段，可能消耗额度。请先核对未保存的内容及敏感信息。",
        request.batch.input].join("\n");
      if (await this.api.window.showWarningMessage(title, { modal: true, detail }, approve) !== approve) return;
    } else if (!job.approved && !job.background?.autoRevision) job.direct = true;
    if (!this.live(job)) return;
    await this.permitted(owner, false, job.background);
    if (!this.live(job)) return;
    this.authorizeModel(job, owner, model);
    const count = job.combined ? job.background?.batches ?? 1 : 1;
    const status: ReadingAi = { ...previous, phase: "running", batch: count, batches: count, message: undefined };
    if (job.background) this.tasks.update(job.background, status);
    else this.emit(status);
    const response = await this.query(job, owner, model, request.batch, en);
    if (!this.live(job)) return;
    if ("targets" in request) {
      const run = job.background;
      if (!run) throw new SummaryError("unsafe");
      const outline = readOutline(response, request, modelLabel(model));
      if (this.services?.cache) {
        try {
          await this.services.cache.write(owner.root, cacheName(s, "outline"),
            { fingerprint: run.fingerprint, outline });
          run.saved = true;
        } catch { this.cacheError(en); }
      }
      run.outline = outline;
      if (this.live(job) && this.grants.get(owner.root) === model) this.verified.set(owner.root, identity(model));
      return;
    } else {
      this.extras.insights = checkedBriefing(response, request, en, modelLabel(model));
      this.extras.hidden = false;
    }
    this.verified.set(owner.root, identity(model));
    this.emit({ ...previous, authorized: true, visible: true, model: modelLabel(model),
      message: job.dependency ? en ? "Open Collaboration to review the result." : "请点「协作讲解」查看函数与类型说明。" : undefined });
  }

  private async enableManual(job: ModelJob, en: boolean) {
    const label = en ? "Enable manual mode" : "启用手动模式";
    const ok = await this.api.window.showInformationMessage(en ?
      "Enable model requests? No code will be sent now. Select the action again to generate." :
      "允许手动请求模型？此步不发送代码。启用后请再次点击生成。复制任务无需开启此设置。", { modal: true }, label);
    if (ok === label && this.live(job)) {
      await this.api.workspace.getConfiguration("codeReader").update("ai.mode", "manual", this.api.ConfigurationTarget.Global);
      if (this.live(job) && this.ai) this.reset();
    }
  }

  private async runArchitecture(architecture: ArchitectureService, run: ArchitectureRun) {
    const owner = run.target;
    const en = run.language === "en";
    const job: ModelJob = { architecture: run, token: run.token };
    if (this.mode === "off") {
      await this.enableManual(job, en);
      return;
    }
    const model = await this.select(owner, job, false, en, true);
    if (!model || model === "copy" || !this.live(job)) return;
    const budget = "maxInputTokens" in model ? Math.min(36000, Math.max(1000, (model.maxInputTokens - 700) * 2)) : undefined;
    let approval: PromiseLike<boolean> | undefined;
    await architecture.generate(run,
      async (task, valid, generating) => {
        const approve = en ? "Approve and generate" : "同意并生成";
        const count = run.queue?.length ?? run.sections.length;
        const deep = task.batch.analysis === "flowStep";
        const mayRepair = run.queue && run.retryLimit && (count > 1 || task.batch.analysis !== "flowLinks");
        const maximum = count * (1 + run.retryLimit) * (mayRepair ? 2 : 1);
        const detail = [owner.root, modelLabel(model), "remote" in model ? model.endpoint :
          "local" in model ? localAddress(model) : model.id,
          en ? "Up to " + maximum + " requests. Data may leave this device and use quota." :
            "最多请求 " + maximum + " 次。内容可能离开本机并消耗额度。",
          run.retryLimit ? en ? "Up to " + run.retryLimit + " retries per failed stage. Successful stages are skipped." :
            "每个失败阶段最多自动重试 " + run.retryLimit + " 次，已成功的阶段不重复发送。" : "",
          mayRepair ? en ? "Link repair uses only step numbers, titles and conditions." :
            "连线异常会自动补齐，只发送步骤编号、标题和条件。" : "",
          count > 1 ? en ? "First request shown below." : "以下展示第一条请求。" : "",
          deep ? en ? "Includes the following saved function excerpts." : "包含以下已保存的函数片段。" : task.batch.analysis === "flowLinks" && count === 1 ?
            en ? "No source excerpts or symbol table." : "不附函数片段或项目符号表。" : en ? "Includes module and file stems, symbol names, inferred calls and imports. No function bodies." :
            "包含模块名、文件主名、符号名及推断的调用和依赖关系，不含函数体。",
          (en ? "Files represented / indexed: " : "提供线索的文件 / 已索引文件 ") + task.meta.sampled + "/" + task.meta.files,
          task.meta.partial ? en ? "Partial evidence" : "仅覆盖部分结构线索" : "", task.batch.input].filter(Boolean).join("\n");
        const question = task.batch.analysis === "flowLinks" && count === 1 ?
          en ? "Repair only the flow links using the saved step titles and conditions?" : "只发送已保存的步骤标题、条件与编号，补齐流程连线？"
          : deep ? en ? "Analyze this step using the following function excerpts?" : "发送以下函数片段，深入分析选中步骤？"
          : run.refresh && count === 1 ? en ? "Regenerate this flow and replace its substeps on success?" : "重新生成这条流程，成功后替换原图和子步骤？"
          : run.refresh ? en ? "Regenerate every main flow? This replaces each successful flow and resets its substeps." :
            "重新生成所有主流程？每条成功后替换旧图和对应子步骤，失败的保留原内容。"
          : run.queue ? en ? "Generate the selected main flows?" : "为选中的主流程生成时序图、流程图和详细步骤？"
          : count > 1 ? en ? "Analyze and save project sections separately?" : "分项生成并分别保存？"
          : task.batch.analysis === "mainFlow" ? en ? "Identify the main flow directory?" : "只识别主流程目录？"
          : task.batch.analysis === "business" ? en ? "Generate business flows?" : "只生成业务流程图？"
          : en ? "Generate the architecture diagram?" : "只生成架构图？";
        if (!run.autoRevision) {
          approval ??= this.api.window.showWarningMessage(question, { modal: true, detail }, approve).then(choice => choice === approve);
          if (!await approval) return;
        }
        if (!this.live(job)) return;
        if (!("remote" in model) && !("local" in model)) run.model = model;
        if (this.ai && !this.grants.has(owner.root)) this.grants.set(owner.root, model);
        generating();
        const token = new this.api.CancellationTokenSource();
        const cancel = run.token.token.onCancellationRequested(() => token.cancel());
        try {
          return { model: modelLabel(model), reply: await this.query({ ...job, token, validateSources: valid }, owner, model, task.batch, en) };
        } catch (error) {
          throw modelError(error);
        } finally {
          cancel.dispose();
          token.cancel();
          token.dispose();
        }
      }, budget);
  }

  private async run(action: AiAction, owner: Owner, job: Job, previousState: ReadingAi) {
    const { context } = job;
    const s = context.snapshot;
    const en = s.language === "en";
    if (action === "confirmation") return this.configureConfirmation(job, en);
    if (action === "forgetRemote" && this.services) {
      const yes = en ? "Delete" : "删除凭据";
      const ok = await this.api.window.showWarningMessage(en ? "Delete this project's saved remote credentials?" :
        "删除本项目保存的远程模型凭据？", { modal: true, detail: owner.root }, yes);
      if (ok !== yes || !this.live(job)) return;
      await forgetRemote(this.services.secrets, owner.root);
      if (this.services.modules?.get(owner.root)?.provider === "remote") await this.services.modules.disable(owner.root);
      this.tasks.cancelRoot(owner.root);
      this.services.architecture?.cancelRoot(owner.root);
      this.revoke(owner.root);
      if (this.live(job)) this.emit(this.base(s));
      return;
    }
    const transfer = isTransfer(action);
    if (!transfer && this.mode === "off") return this.enableManual(job, en);
    await this.permitted(owner, transfer, job.background);
    if (!this.live(job)) return;
    if (action === "automation") return this.configureAutomation(owner, job, en);
    if (action === "remote") {
      if (!this.services) throw new SummaryError("remote");
      const remote = await configureRemote(this.api, this.services.secrets, owner.root, en, () => this.live(job));
      if (!remote || !this.live(job)) return;
      this.revoke(owner.root);
      this.grants.set(owner.root, remote);
      this.emit({ ...this.base(s), ...s.fileGuide && { fileNotes: previousState.fileNotes, pending: previousState.pending,
        phase: previousState.phase }, message: en ? "Remote model selected. No code sent." : "已选择远程模型，尚未发送代码。" });
      return;
    }
    if (action === "outline" || action === "context") return this.explain(action, owner, job, previousState, en);
    let plan: SummaryPlan;
    try {
      const selected = job.allPages ? context.functionPlan?.() : context.plan();
      if (!selected) throw new SummaryError("unsafe");
      plan = selected;
      screenPlan(plan);
    }
    catch { throw new SummaryError("unsafe"); }
    if (!plan.complete && !plan.targets.length) throw new SummaryError("size");
    const key = job.allPages ? wholeKey(s) : viewKey(s);
    const entry = job.allPages ? context.functionEntry : context.entry;
    const hash = fingerprint(plan);
    const match = job.background ? job.background.prior : this.saved.get(key);
    const prior = match && match.root === owner.root && match.fingerprint === hash ? match : undefined;
    if (transfer) return this.transfer(action, owner, job, plan, prior);
    const run = job.background;
    if (!run) throw new SummaryError("unsafe");
    const model = action === "local" ? await chooseLocal(this.api, job.token.token, en, this.skipConfirmation)
      : await this.select(owner, job, action === "model", en);
    if (!model || !this.live(job)) return;
    if (model === "copy") { if (this.session.accepts(s)) await this.transfer("copy", owner, job, plan, prior); return; }
    const previous = this.grants.get(owner.root);
    const switching = action === "model" || action === "local";
    const fill = switching && prior && (prior.errors.size || prior.state.pending);
    const guideOnly = prior?.state.overview === "retry" && (action === "retry" || switching);
    const resume = guideOnly || action === "continue" || (action === "retry" && !!prior?.errors.size) || !!fill;
    const previousComplete = prior?.previousComplete ?? (!resume && prior?.state.phase === "done" &&
      !prior.state.pending && !prior.state.failed && prior.state.items.length && !prior.task ? prior : undefined);
    if (resume && !prior) return;
    const processed = new Set(resume ? prior?.processed : undefined);
    const errors = new Set(resume ? prior?.errors : undefined);
    const total = plan.targets.length;
    const retryOnly = !job.continuous && resume && action === "retry";
    const todo = plan.targets.map((_, i) => i).filter(i => retryOnly ? errors.has(i) :
      !processed.has(i) || ((job.continuous || fill) && errors.has(i)));
    if (!todo.length && resume && !guideOnly) return;
    const limit = "local" in model || "remote" in model ? 6000 : Math.min(6000, Math.max(0, model.maxInputTokens - 600));
    const list = guideOnly ? [] : batches(plan, todo, limit, job.continuous ? "automatic" : "preview");
    const planned = new Set(list.flatMap(batch => batch.indices));
    const hasGuide = !guideOnly && resume && !prior?.guideProblem && prior?.state.items.some(item => item.nodeId === entry);
    const overview = !!entry && plan.complete && total > 0 && !list[0]?.whole && !hasGuide &&
      plan.targets.every((_, i) => planned.has(i) || (processed.has(i) && !errors.has(i)));
    const requests = list.length + Number(overview) + Number(!!job.combined);
    const repair = this.autoRepair;
    job.direct = !run.autoRevision && !("remote" in model) && previousState.skipConfirmation === true && this.skipConfirmation;
    if (!run.autoRevision && !job.direct && !await this.preview(owner, job, model, list, en, overview, repair)) return;
    if (!this.live(job)) return;
    await this.permitted(owner, false, run);
    if (!this.live(job)) return;
    if (job.combined) job.approved = model;
    const changed = previous && identity(previous) !== identity(model);
    if (changed) this.revoke(owner.root);
    this.authorizeModel(job, owner, model);
    // A cancelled model switch must keep completed rows accessible, with their original provenance.
    if (prior && this.observed === run && (changed || !previous)) {
      this.saved.set(key, { ...prior, modelKey: identity(model),
        state: { ...prior.state, authorized: true, model: modelLabel(model) } });
    }
    const base: ReadingAi = { phase: "idle", mode: "manual", skipConfirmation: this.skipConfirmation,
      enhanced: !!this.services, visible: true, model: modelLabel(model), authorized: true,
      items: [], total: 0, pending: 0, failed: 0, batch: 0, batches: 0 };
    let items = (resume || switching) && prior ? [...prior.state.items] : [];
    let message: string | undefined;
    let completed = 0;
    let rowCorrection = false;
    let rowIssue = resume ? prior?.rowIssue : undefined;
    let problem = resume && !changed ? prior?.guideProblem : undefined;
    const meta = () => ({ root: owner.root, modelKey: identity(model), functionKey: functionKey(s), fingerprint: hash, previousComplete,
      processed: new Set(processed), errors: new Set(errors), guideProblem: problem, rowIssue });
    const rowState = (): ReadingAi => ({ ...base, allPages: job.allPages, items, total,
      phase: errors.size ? "error" : "done", pending: total - processed.size, failed: errors.size, message });
    const accept = (updates: AiItem[]) => {
      if (!updates.length) return;
      if (this.grants.get(owner.root) === model) this.verified.set(owner.root, identity(model));
      items = mergeItems(items, updates.map(item => ({ ...item, origin: modelLabel(model) })));
      completed++;
    };
    const describeRows = (issue: ReplyIssue, index?: number, restriction?: Restriction) => {
      const line = index === undefined ? undefined : plan.targets[index]?.line;
      const prefix = line ? "L" + line + " · " : "";
      if (restriction) return prefix + (en ? "Skipped model summary (" + restrictions[restriction][1] + ")." :
        "模型摘要含受限内容（" + restrictions[restriction][0] + "），已跳过。");
      return prefix + replyIssues[issue][en ? 1 : 0];
    };
    // Budget is per user action, not per batch. Retain validated rows before
    // a correction so a cancellation cannot lose or overwrite those rows.
    for (const [i, original] of list.entries()) {
      if (!this.live(job)) return;
      let batch = action === "retry" && prior?.rowIssue && original.indices.some(n => errors.has(n))
        ? { ...original, correction: { issue: prior.rowIssue } } : original;
      this.tasks.update(run, { batch: i + 1, batches: requests });
      let stop = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          job.correcting = attempt > 0;
          const response = await this.query(job, owner, model, batch, en);
          if (!this.live(job)) return;
          const decoded = summaryAttempt(response, plan, batch, entry, en);
          accept(decoded.items);
          if (batch.whole) problem = decoded.guideProblem;
          for (const n of batch.indices) { processed.add(n); errors.delete(n); }
          for (const n of decoded.failed) errors.add(n);
          if (!decoded.failed.length) {
            if (!errors.size) { rowIssue = undefined; message = undefined; }
            break;
          }
          rowIssue = decoded.issue ?? "omitted";
          message = describeRows(rowIssue, decoded.failed[0], decoded.restriction);
          if (rowCorrection || !repair || !this.autoRepair) {
            stop = !decoded.items.length;
            break;
          }
          rowCorrection = true;
          const state = rowState();
          if (completed || !prior?.state.items.length) run.checkpoint = { ...meta(), state };
          this.tasks.update(run, { batch: i + 1, batches: requests,
            message: en ? "Correcting " + decoded.failed.length + " statements…" : "正在纠正 " + decoded.failed.length + " 项语句摘要…" });
          const keepGuide = items.some(item => item.nodeId === entry) || !!(problem && Object.keys(problem.draft).length);
          batch = rowRepair(plan, batch, decoded.failed, rowIssue, keepGuide);
        } catch (error) {
          if (!this.live(job)) return;
          if (error instanceof SummaryError && error.reason === "unsafe") throw error;
          job.requestFailed = !(error instanceof SummaryError && error.reason === "invalid");
          message = failure(error, en);
          for (const n of batch.indices) { processed.add(n); errors.add(n); }
          stop = true;
          break;
        }
      }
      if (stop) break;
      if (i + 1 < list.length) run.checkpoint = { ...meta(), state: rowState() };
    }
    if (!this.live(job)) return;
    await this.permitted(owner, false, run);
    if (!this.live(job)) return;
    // Never replace a successful run with a failed refresh.
    if (prior && !resume && message && !completed && prior.state.items.length) {
      const state = { ...prior.state, model: modelLabel(model), authorized: true, phase: "error" as const, message };
      await this.finishSummary(run, { ...prior, state, previousComplete, modelKey: identity(model) });
      return;
    }
    if (prior && !resume && errors.size) items = mergeItems(prior.state.items, items);
    const pending = total - processed.size;
    if (!resume && !list[0]?.whole) items = items.filter(item => item.nodeId !== entry);
    if (entry && plan.complete && total && !errors.size && !pending &&
        (overview || problem || !items.some(item => item.nodeId === entry))) {
      const checkpoint = (reason?: string): ReadingAi => ({ ...rowState(), phase: "error", overview: "retry",
        message: (reason ?? (problem ? guideMessage(problem, en) : "")) +
          (en ? "Summaries saved. Retry the function guide." : "语句摘要已保留，可单独重试函数介绍。") });
      // A combined short-function response already spent the initial guide
      // request. Only synthesis of verified briefs is allowed from here on.
      const initial = overview ? 1 : 0;
      let finished = false;
      for (let n = 0; n < initial + Number(repair); n++) {
        const automatic = n >= initial;
        if (automatic && !this.autoRepair) break;
        const state = checkpoint();
        run.checkpoint = { ...meta(), state };
        this.tasks.update(run, { overview: "running", batch: requests - Number(!!job.combined), batches: requests,
          message: automatic ? en ? "Correcting the function guide…" : "正在补全函数介绍…" : undefined });
        try {
          job.correcting = automatic;
          const batch = overviewBatch(plan, items, "local" in model || "remote" in model ? 48000 : 256 * 1024);
          const draft = problem && Object.keys(problem.draft).length ? problem : undefined;
          if (problem) batch.correction = { issue: problem.issue, fields: draft?.fields };
          const response = await this.query(job, owner, model, batch, en);
          if (!this.live(job)) return;
          const decoded = summaryAttempt(response, plan, batch, entry, en, draft);
          accept(decoded.items);
          problem = decoded.guideProblem;
          if (!problem) { finished = true; message = undefined; break; }
        } catch (error) {
          if (!this.live(job)) return;
          if (error instanceof SummaryError && error.reason === "unsafe") throw error;
          job.requestFailed = !(error instanceof SummaryError && error.reason === "invalid");
          await this.finishSummary(run, { ...meta(), state: checkpoint(failure(error, en) + " ") });
          return;
        }
      }
      if (!finished) { await this.finishSummary(run, { ...meta(), state: checkpoint() }); return; }
      await this.permitted(owner, false, run);
      if (!this.live(job)) return;
    }
    if (!message && pending) message = en ? "More statements remain. Select Continue." : "还有语句待处理，请点「继续生成」。";
    if (!message && !plan.complete) message = !job.allPages && (s.page?.count ?? 1) > 1
      ? en ? "Section only. Choose Summarize all sections for a function guide." : "已生成本段摘要。如需函数介绍，请选「整函数分批生成」。"
      : en ? "Some code is outside the flow graph. Only verified statements were summarized." : "流程图未覆盖全部代码，已保留可核实的语句摘要。";
    if (!message && !items.length) message = en ? "No supported summaries returned." : "未返回有依据的摘要。";
    const state: ReadingAi = { ...base, allPages: job.allPages, phase: errors.size || !completed ? "error" : "done",
      total, items, message, pending, failed: errors.size };
    await this.finishSummary(run, { ...meta(), state });
  }
}
