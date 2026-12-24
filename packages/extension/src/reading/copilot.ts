import { createHash } from "node:crypto";
import type * as vscode from "vscode";
import type { AiAction, HostEvent, Params, ReadingAi, ReadingSnapshot } from "@tracer/core";
import type { SummaryPlan } from "@tracer/core/engine";
import { batches, decodeModel, overviewBatch, prompt, screenPlan, SummaryError, type Batch, type ReplyIssue } from "./summary";
import { checkProject } from "./project";
import { chooseLocal, localAddress, queryLocal, type LocalModel } from "./localModel";
import { covered, importTask, mergeItems, prepareTask, readResult, type Task } from "./transfer";
import { stampOf, type ReadingSession } from "./session";

type Api = typeof vscode;
type Context = NonNullable<ReturnType<ReadingSession["summaryContext"]>>;
type Owner = { root: string; doc: vscode.TextDocument };
type Model = vscode.LanguageModelChat | LocalModel;
type Saved = {
  root: string; modelKey: string; functionKey: string; fingerprint: string;
  processed: Set<number>; errors: Set<number>; state: ReadingAi;
  task?: Task;
};
type Job = { context: Context; token: vscode.CancellationTokenSource; direct?: boolean; allPages: boolean };
const isTransfer = (action: AiAction) => ["copy", "copyFailed", "paste", "file"].includes(action);
const identity = (m: Model) => JSON.stringify("local" in m ? ["local", m.service, m.port, m.id] : ["vscode", m.vendor, m.id, m.family, m.version]);
const modelLabel = (m: Model) => ("local" in m ? m.name : m.vendor + " · " + m.name).slice(0, 200);
const functionKey = (s: ReadingSnapshot) => s.viewKey.replace(/\/p\d+$/, "");
const viewKey = (s: ReadingSnapshot) => JSON.stringify([s.viewKey, s.documentVersion, s.language]);
const wholeKey = (s: ReadingSnapshot) => JSON.stringify([functionKey(s), s.documentVersion, s.language, "whole"]);
const fingerprint = (p: SummaryPlan) => createHash("sha256").update(JSON.stringify(p)).digest("hex");
const errors = {
  unsafe: ["无法确认发送范围，或代码命中敏感内容、忽略规则。已停止发送。", "Stopped. Check file ownership, exclusions and sensitive content."],
  invalid: ["返回的摘要不符合格式，请重试。", "Invalid summary format. Retry this batch."],
  size: ["片段超过模型或预览上限，请缩小范围或换用其他模型。", "Fragment exceeds the model or preview budget. Reduce scope or switch models."],
  missing: ["未找到所选模型，请更换模型或复制 AI 任务。", "Model unavailable. Change models or copy a task."],
  denied: ["模型未授权，请检查访问权限。", "Model access was denied."],
  blocked: ["请求受限，请检查额度或组织策略。", "Request blocked. Check quota and policies."],
  network: ["模型请求未完成，请检查服务后重试。", "Model request interrupted. Check the service."],
  timeout: ["模型响应超时，可稍后重试。", "Model timed out. Retry later."],
  local: ["无法访问本机模型服务。请启动 Ollama 或 LM Studio 的本地服务器并检查端口。也可复制 AI 任务。", "Start Ollama or LM Studio, check its port or copy an AI task."],
  empty: ["本机服务未列出可用模型，请先下载或加载聊天模型。", "No local chat models. Download or load a model first."],
  task: ["请先在本函数、本段复制 AI 任务。修改源码、关闭面板或清除后需要重新复制。", "Copy a task for this section first. Copy again after edits, closing the panel or clearing results."],
  mismatch: ["任务编号不匹配，请保留最新任务的 taskId，并回到原函数和分段。", "Task ID mismatch. Preserve the latest taskId and use the original section."],
  transfer: ["无法读写剪贴板或本地 JSON 文件。文件上限为 512 KiB。", "Cannot access clipboard or local JSON file (512 KiB maximum)."],
};
const replyIssues: Record<ReplyIssue, [string, string]> = {
  blank: ["模型没有返回文本。", "The model returned no text."],
  large: ["模型回复过长，已停止接收。", "The model response exceeded the size limit."],
  json: ["返回的 JSON 不完整或无法解析。", "Incomplete or malformed JSON response."],
  schema: ["摘要结构不符，需要包含 items 数组的 JSON 对象。", "Expected a JSON object with an items array and supported fields."],
  target: ["摘要编号缺失、重复或与请求不符。", "Missing, duplicate or mismatched target IDs."],
  field: ["模型返回的摘要字段为空或格式错误。", "Empty or invalid summary fields."],
  length: ["摘要超长，简述限 48 字，详情限 320 字。", "Summary too long. Maximum 48 characters for a brief and 320 for details."],
  restricted: ["摘要含标签、链接或其他受限内容，已忽略。", "Skipped a summary with markup, links or other restricted text."],
  omitted: ["模型遗漏了部分目标。", "The model skipped requested targets."],
  guide: ["未采用函数说明，内容无效或仅提供了局部代码。", "Function guide omitted due to invalid fields or partial context."],
};
function failure(error: unknown, en: boolean) {
  if (error instanceof SummaryError && error.issue) return replyIssues[error.issue][en ? 1 : 0];
  const code = (error as { code?: string } | undefined)?.code;
  const reason = error instanceof SummaryError ? error.reason :
    code === "NotFound" ? "missing" : code === "NoPermissions" ? "denied" :
    code === "Blocked" || /quota|rate.?limit|429/i.test(String(error)) ? "blocked" : "network";
  return errors[reason][en ? 1 : 0];
}

/** Per-panel lifetime. The only route to the model starts at an explicit button.
 * A job's identity is invalidated before cancelling, including during native prompts. */
export class CopilotSummaries {
  private readonly grants = new Map<string, Model>();
  private readonly saved = new Map<string, Saved>();
  private job?: Job;
  private ai?: ReadingAi;
  private generation = 0;

  constructor(private readonly api: Api, private readonly session: ReadingSession, private readonly send: (event: HostEvent) => void) {}

  private get mode() {
    const mode = this.api.workspace.getConfiguration("codeReader").get<string>("ai.mode");
    return mode === "manual" ? "manual" : "off";
  }

  private currentKey(s: ReadingSnapshot) {
    const key = wholeKey(s);
    return this.saved.has(key) ? key : viewKey(s);
  }

  // Only an explicit global user value can suppress the native send preview.
  private get skipConfirmation() {
    return this.api.workspace.getConfiguration("codeReader").inspect<boolean>("ai.skipConfirmation")?.globalValue === true;
  }

  confirmationChanged() {
    const s = this.session.status().snapshot;
    if (!s || !this.ai) return;
    if (this.job?.direct && !this.skipConfirmation) {
      this.interrupt();
      this.emit(this.saved.get(this.currentKey(s))?.state ?? this.base(s));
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

  private async permitted(owner: Owner, transfer = false) {
    const { root, doc } = owner;
    const excluded = this.api.workspace.getConfiguration("codeReader").get<string[]>("ai.excludeGlobs", []);
    await checkProject(root, doc.uri.fsPath, excluded);
    const live = this.owner();
    if (live?.root !== root || live.doc !== doc || (!transfer && this.mode !== "manual")) throw new SummaryError("unsafe");
  }

  private base(s: ReadingSnapshot): ReadingAi {
    const owner = this.owner();
    const model = owner && this.grants.get(owner.root);
    const available = owner && this.session.summaryContext();
    return {
      mode: this.mode, skipConfirmation: this.skipConfirmation, phase: available ? "idle" : "unavailable",
      message: available ? undefined : s.language === "en" ? "Open a full C/C++ function in a trusted local project." :
        "请在受信任的本地项目中打开完整的 C/C++ 函数。",
      items: [], visible: true, total: 0, pending: 0, failed: 0, batch: 0, batches: 0,
      authorized: !!model, model: model && modelLabel(model),
    };
  }

  private emit(ai: ReadingAi) {
    const s = this.session.status().snapshot;
    if (!s || !this.session.accepts(s)) return;
    // A cross-section run stays in the host. Only render rows belonging to this section.
    const ids = ai.allPages ? new Set(s.sources.map(src => src.nodeId)) : undefined;
    const entry = ids && this.session.summaryContext()?.functionEntry;
    this.ai = { ...ai, skipConfirmation: this.skipConfirmation,
      guide: entry && ai.visible ? ai.items.find(item => item.nodeId === entry) : undefined,
      items: ids ? ai.items.filter(item => ids.has(item.nodeId)) : ai.items };
    this.send({ kind: "event", type: "readingAi", ...stampOf(s), viewKey: s.viewKey, ai: this.ai });
  }
  status() { return this.ai; }
  accessChanged(access: vscode.LanguageModelAccessInformation) {
    for (const [root, model] of this.grants) {
      if ("local" in model || access.canSendRequest(model) !== false) continue;
      this.revoke(root);
      if (this.owner()?.root !== root) continue;
      this.interrupt();
      const s = this.session.status().snapshot;
      if (s) this.emit({ ...this.base(s), phase: "error", message: failure(new SummaryError("denied"), s.language === "en") });
    }
  }

  interrupt() {
    this.generation++;
    const job = this.job;
    this.job = undefined;
    job?.token.cancel();
    job?.token.dispose();
  }

  detach() {
    this.interrupt();
    this.ai = undefined;
  }

  dispose() {
    this.detach();
    this.grants.clear();
    this.saved.clear();
  }

  reset() {
    this.dispose();
    const s = this.session.status().snapshot;
    if (s) this.emit(this.base(s));
  }

  attach(s: ReadingSnapshot) {
    this.detach();
    const generation = this.generation;
    this.ai = this.base(s);
    const key = this.currentKey(s);
    const saved = this.saved.get(key);
    const owner = this.owner();
    const model = owner && this.grants.get(owner.root);
    const context = this.session.summaryContext();
    if (context && owner && saved?.root === owner.root && (saved.state.transfer ||
        (this.mode === "manual" && model && saved.modelKey === identity(model)))) {
      void this.permitted(owner, saved.state.transfer).then(() => {
        if (this.generation !== generation || this.saved.get(key) !== saved) return;
        const plan = saved.state.allPages ? context.functionPlan?.() : context.plan();
        if (plan && saved.fingerprint === fingerprint(plan)) this.emit(saved.state);
      }).catch(() => { if (this.generation === generation) this.saved.delete(key); });
    }
    return this.ai;
  }

  private revoke(root: string) {
    this.grants.delete(root);
    for (const [key, item] of this.saved) if (item.root === root) this.saved.delete(key);
  }

  action({ action, viewKey: view, ...stamp }: Params<"readingAi">): boolean {
    const snapshot = this.session.status().snapshot;
    if (!snapshot || !this.ai || !this.session.accepts(stamp) || snapshot.viewKey !== view) return false;
    const owner = this.owner();
    if (action === "revoke" || action === "clear" || action === "cancel") {
      this.interrupt();
      if (action === "revoke") {
        if (owner) this.revoke(owner.root);
        else this.dispose();
      } else if (action === "clear") {
        for (const [k, item] of this.saved) if (item.functionKey === functionKey(snapshot)) this.saved.delete(k);
      }
      const saved = action === "cancel" ? this.saved.get(this.currentKey(snapshot)) : undefined;
      this.emit(saved && saved.root === owner?.root ? saved.state : this.base(snapshot));
      return true;
    }
    if (this.job || !owner) return false;
    if (action === "hide" || action === "show") {
      const saved = this.saved.get(this.currentKey(snapshot));
      if (!saved || (!saved.state.transfer && this.mode !== "manual")) return false;
      saved.state = { ...saved.state, visible: action === "show" };
      if (action === "hide") this.emit(saved.state);
      else this.emit(this.attach(snapshot));
      return true;
    }
    const context = this.session.summaryContext();
    if (!context) return false;
    this.interrupt();
    const allPages = (snapshot.page?.count ?? 1) > 1 && (action === "whole" || this.saved.has(wholeKey(snapshot)));
    const job = this.job = { context, token: new this.api.CancellationTokenSource(), allPages };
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
        this.emit({ ...baseline, phase: transfer || action === "local" || action === "model" || action === "confirmation" ? baseline.phase : "error",
          message: action === "confirmation" ? en ? "Could not update user settings." : "无法更改 VS Code 用户设置。" : failure(problem, en) });
      }
    }).finally(() => {
      if (this.job === job) { this.job = undefined; job.token.cancel(); job.token.dispose(); }
    });
    return true;
  }

  private live(job: Job) {
    return this.job === job && !job.token.token.isCancellationRequested && this.session.accepts(job.context.snapshot);
  }

  private async select(owner: Owner, job: Job, force: boolean, en: boolean): Promise<Model | "copy" | undefined> {
    const { lm, window } = this.api;
    const known = this.grants.get(owner.root);
    if (!force && known && "local" in known) return known;
    const models = await lm?.selectChatModels?.() ?? [];
    if (!this.live(job)) return;
    if (!force && !models.length) throw new SummaryError("missing");
    const same = known && models.find(m => identity(m) === identity(known));
    if (!force && same) return same;
    if (!force && known) throw new SummaryError("missing");
    if (!force && models.length === 1) return models[0];
    const choice = await window.showQuickPick([
      { label: en ? "Local model…" : "本地模型…", description: "Ollama / LM Studio / OpenAI compatible", model: undefined },
      { label: en ? "Copy AI task" : "复制 AI 任务", description: en ? "Use another AI" : "交给其他 AI 生成后粘贴结果", model: "copy" as const },
      ...models.map(m => ({ label: m.name, description: m.vendor + " · " + m.id, model: m })),
    ], { placeHolder: this.skipConfirmation ? en ? "Selecting a model sends code without a preview" : "已开启免确认生成，选定模型后直接发送代码"
      : en ? "Choose a VS Code or local model" : "选择 VS Code 或本地模型", ignoreFocusOut: true });
    if (!choice || !this.live(job)) return;
    return choice.model ?? chooseLocal(this.api, job.token.token, en, this.skipConfirmation);
  }

  private async preview(owner: Owner, job: Job, model: Model, list: Batch[], en: boolean, overview: boolean) {
    const { snapshot: s } = job.context;
    const requests = list.length + Number(overview);
    const notes = [
      owner.root, s.fileName + " · " + s.title + " · " + modelLabel(model) + " (" + model.id + ")",
      !list.length ? (en ? "Retry the guide only" : "仅重试函数介绍") : list[0]?.whole ? (en ? "Full function" : "完整函数") :
        (en ? "Local fragments only" : "仅局部片段") + " · " + list.reduce((n, b) => n + b.indices.length, 0) + (en ? " targets" : " 个目标"),
      job.allPages ? (en ? "All sections of this function" : "范围为本函数所有分段") :
        s.page && s.page.count > 1 ? (en ? "Section " : "当前段 ") + (s.page.index + 1) + "/" + s.page.count : "",
      overview ? en ? "Includes one guide request using the signature, build conditions and verified briefs from all batches, including prior results." :
        "含 1 次函数介绍请求。将向所选服务发送函数签名、条件编译信息和各批已校验的简述，包括之前生成或导入的简述。" : "",
      owner.doc.isDirty ? (en ? "Includes unsaved edits." : "包括尚未保存的修改。") : "",
      "local" in model ? localAddress(model) + (en ? " · Check that the service and model do not forward code externally." :
        " · 请确认本机服务及模型不会将代码转发到外部。") :
        en ? "The provider will receive this code for counting and generation. This may consume quota." :
          "以下代码将交给所选服务计数和生成，可能消耗额度。请先检查敏感信息。",
      en ? "To skip this prompt, enable AI summary → Skip confirmation." :
        "当前每次均需确认。如需跳过此弹窗，请开启「AI 摘要 → 免确认生成（全局）」。",
    ].filter(Boolean).join("\n");
    const approved = en ? "Approve and generate" : "同意并生成";
    const answer = await this.api.window.showWarningMessage(
      en ? `Send to ${modelLabel(model)}? Up to ${requests} requests` : `交给 ${modelLabel(model)}？最多请求 ${requests} 次`,
      { modal: true, detail: notes + "\n\n" + list.map((b, i) => `[${i+1}/${list.length}]\n${b.input}`).join("\n\n") }, approved);
    return answer === approved;
  }

  private async query(job: Job, owner: Owner, model: Model, batch: Batch, en: boolean) {
    const token = job.token.token;
    const guard = async () => {
      await this.permitted(owner);
      if (!this.live(job) || this.grants.get(owner.root) !== model || (job.direct && !this.skipConfirmation)) throw new SummaryError("denied");
    };
    const input = prompt(batch, en);
    if ("local" in model) {
      await guard();
      const reply = await queryLocal(model, input, token);
      await guard();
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
        if (!this.live(job)) throw new SummaryError("denied");
        if (buffer.length + chunk.length > 32768) throw new SummaryError("invalid", "large");
        buffer += chunk;
      }
      await guard();
      return buffer;
    };
    let clock: ReturnType<typeof setTimeout> | undefined;
    let listener: vscode.Disposable | undefined;
    try {
      return await Promise.race([execute(), new Promise<never>((_, reject) => {
        clock = setTimeout(() => reject(new SummaryError("timeout")), 30000);
        listener = token.onCancellationRequested(() => reject(new SummaryError("denied")));
      })]);
    } finally {
      clearTimeout(clock);
      listener?.dispose();
    }
  }

  private remember(key: string, result: Saved) {
    this.saved.set(key, result);
    const oldest = this.saved.keys().next().value;
    if (this.saved.size > 30 && oldest) this.saved.delete(oldest);
  }

  private save(key: string, result: Saved) {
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

  private async run(action: AiAction, owner: Owner, job: Job, previousState: ReadingAi) {
    const { context } = job;
    const s = context.snapshot;
    const en = s.language === "en";
    if (action === "confirmation") return this.configureConfirmation(job, en);
    const transfer = isTransfer(action);
    if (!transfer && this.mode === "off") {
      const label = en ? "Enable manual mode" : "启用手动模式";
      const ok = await this.api.window.showInformationMessage(en ?
        "Enable model requests? No code will be sent now. Select the action again to generate." :
        "允许手动请求模型？此步不发送代码。启用后请再次选择模型。复制任务无需开启此设置。", { modal: true }, label);
      if (ok === label && this.live(job)) {
        await this.api.workspace.getConfiguration("codeReader").update("ai.mode", "manual", this.api.ConfigurationTarget.Global);
        if (this.live(job)) this.reset();
      }
      return;
    }
    await this.permitted(owner, transfer);
    if (!this.live(job)) return;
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
    const match = this.saved.get(key);
    const prior = match && match.root === owner.root && match.fingerprint === hash ? match : undefined;
    if (transfer) return this.transfer(action, owner, job, plan, prior);
    const model = action === "local" ? await chooseLocal(this.api, job.token.token, en, this.skipConfirmation)
      : await this.select(owner, job, action === "model", en);
    if (!model || !this.live(job)) return;
    if (model === "copy") return this.transfer("copy", owner, job, plan, prior);
    const previous = this.grants.get(owner.root);
    const switching = action === "model" || action === "local";
    const fill = switching && prior && (prior.errors.size || prior.state.pending);
    const guideOnly = prior?.state.overview === "retry" && (action === "retry" || switching);
    const resume = guideOnly || action === "continue" || (action === "retry" && !!prior?.errors.size) || !!fill;
    if (resume && !prior) return;
    const processed = new Set(resume ? prior?.processed : undefined);
    const errors = new Set(resume ? prior?.errors : undefined);
    const total = plan.targets.length;
    const todo = plan.targets.map((_, i) => i).filter(i => resume && action === "retry" ? errors.has(i) :
      !processed.has(i) || (fill && errors.has(i)));
    if (!todo.length && resume && !guideOnly) return;
    const list = guideOnly ? [] : batches(plan, todo, "local" in model ? 6000 : Math.min(6000, Math.max(0, model.maxInputTokens - 600)));
    const planned = new Set(list.flatMap(batch => batch.indices));
    const hasGuide = !guideOnly && resume && prior?.state.items.some(item => item.nodeId === entry);
    const overview = !!entry && plan.complete && total > 0 && !list[0]?.whole && !hasGuide &&
      plan.targets.every((_, i) => planned.has(i) || (processed.has(i) && !errors.has(i)));
    const requests = list.length + Number(overview);
    job.direct = previousState.skipConfirmation === true && this.skipConfirmation;
    if (!job.direct && !await this.preview(owner, job, model, list, en, overview)) return;
    if (!this.live(job)) return;
    await this.permitted(owner);
    if (!this.live(job)) return;
    const changed = previous && identity(previous) !== identity(model);
    if (changed) this.revoke(owner.root);
    this.grants.set(owner.root, model);
    // A cancelled model switch must keep completed rows accessible, with their original provenance.
    if (prior && (changed || !previous)) {
      this.saved.set(key, { ...prior, modelKey: identity(model),
        state: { ...prior.state, authorized: true, model: modelLabel(model) } });
    }
    const starting = { ...previousState, transfer: false, waiting: false, allPages: job.allPages, overview: undefined };
    let items = (resume || switching) && prior ? [...prior.state.items] : [];
    let message: string | undefined;
    let completed = 0;
    for (const [i, batch] of list.entries()) {
      if (!this.live(job)) return;
      this.emit({ ...starting, phase: "running", message: undefined, batch: i + 1, batches: requests, model: modelLabel(model), authorized: true });
      try {
        const response = await this.query(job, owner, model, batch, en);
        if (!this.live(job)) return;
        const decoded = decodeModel(response, plan, batch, entry, en);
        items = mergeItems(items, decoded.items.map(item => ({ ...item, origin: modelLabel(model) })));
        for (const n of batch.indices) { processed.add(n); errors.delete(n); }
        for (const n of decoded.failed) errors.add(n);
        if (decoded.issue && (!message || decoded.failed.length)) {
          const first = decoded.failed[0];
          const line = first === undefined ? undefined : plan.targets[first]?.line;
          message = (line ? "L" + line + " · " : "") + replyIssues[decoded.issue][en ? 1 : 0];
        }
        if (!decoded.items.length) break;
        completed++;
        // Keep partial progress if navigation or cancellation stops the next batch.
        if (i + 1 < list.length) {
          const state: ReadingAi = { ...this.base(s), allPages: job.allPages, items, total,
            phase: errors.size ? "error" : "done", pending: total - processed.size, failed: errors.size, message };
          this.remember(key, { root: owner.root, modelKey: identity(model), functionKey: functionKey(s), fingerprint: hash,
            processed: new Set(processed), errors: new Set(errors), state });
        }
      } catch (error) {
        if (!this.live(job)) return;
        if (error instanceof SummaryError && error.reason === "unsafe") throw error;
        message = failure(error, en);
        for (const n of batch.indices) { processed.add(n); errors.add(n); }
        break;
      }
    }
    if (!this.live(job)) return;
    await this.permitted(owner);
    if (!this.live(job)) return;
    // Never replace a successful run with a failed refresh.
    if (prior && !resume && message && !completed && prior.state.items.length) {
      const state = { ...prior.state, model: modelLabel(model), authorized: true, phase: "error" as const, message };
      this.save(key, { ...prior, state, modelKey: identity(model) });
      return;
    }
    if (prior && !resume && errors.size) items = mergeItems(prior.state.items, items);
    const pending = total - processed.size;
    // A previous generation's guide cannot describe a refreshed set of briefs.
    if (!resume && !list[0]?.whole) items = items.filter(item => item.nodeId !== entry);
    const metadata = { root: owner.root, modelKey: identity(model), functionKey: functionKey(s), fingerprint: hash, processed, errors };
    if (overview && !errors.size && !pending) {
      // Checkpoint the rows before the final call. Cancellation, navigation and
      // guide-only failures must not discard results or trigger another row request.
      const checkpoint: ReadingAi = { ...this.base(s), allPages: job.allPages, items, total, pending, failed: 0,
        phase: "error", overview: "retry", message: en ? "Summaries saved. Retry the function guide." : "语句摘要已保留，可单独重试函数介绍。" };
      this.remember(key, { ...metadata, state: checkpoint });
      this.emit({ ...checkpoint, phase: "running", overview: "running", message: undefined, batch: requests, batches: requests });
      try {
        // Providers expose countTokens. The local HTTP adapters have no tokenizer.
        const batch = overviewBatch(plan, items, "local" in model ? 48000 : 256 * 1024);
        const response = await this.query(job, owner, model, batch, en);
        if (!this.live(job)) return;
        const decoded = decodeModel(response, plan, batch, entry, en);
        items = mergeItems(items, decoded.items.map(item => ({ ...item, origin: modelLabel(model) })));
        completed++;
        message = undefined;
      } catch (error) {
        if (!this.live(job)) return;
        if (error instanceof SummaryError && error.reason === "unsafe") throw error;
        const reason = error instanceof SummaryError && error.issue === "guide"
          ? en ? "Incomplete function guide." : "函数介绍缺少必要字段。" : failure(error, en);
        this.save(key, { ...metadata, state: { ...checkpoint, message: reason + " " + checkpoint.message } });
        return;
      }
      await this.permitted(owner);
      if (!this.live(job)) return;
    }
    if (entry && list[0]?.whole && total && !errors.size && !items.some(item => item.nodeId === entry)) {
      const state: ReadingAi = { ...this.base(s), allPages: job.allPages, items, total, pending, failed: 0,
        phase: "error", overview: "retry", message: en ? "Statements ready. Retry the missing function guide." :
          "语句摘要已生成，模型未返回有效的函数介绍，可单独重试。" };
      this.save(key, { ...metadata, state });
      return;
    }
    if (!message && pending) message = en ? "More statements remain. Select Continue." : "还有语句待处理，请点「继续生成」。";
    if (!message && !plan.complete) message = !job.allPages && (s.page?.count ?? 1) > 1
      ? en ? "Section only. Choose Summarize all sections for a function guide." : "已生成本段摘要。如需函数介绍，请选「整函数分批生成」。"
      : en ? "Some code is outside the flow graph. Only verified statements were summarized." : "流程图未覆盖全部代码，已保留可核实的语句摘要。";
    if (!message && !items.length) message = en ? "No supported summaries returned." : "未返回有依据的摘要。";
    const state: ReadingAi = { ...this.base(s), allPages: job.allPages, phase: errors.size || !completed ? "error" : "done",
      total, items, message, pending, failed: errors.size };
    this.save(key, { ...metadata, state });
  }
}
