import type * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { chooseLocal, localAddress, localModels, type LocalModel } from "./localModel";
import { configureRemote, savedRemote, type RemoteModel } from "./remoteModel";
import { sourceDigest } from "./indexFiles";
import { SummaryError } from "./summary";

export type Model = vscode.LanguageModelChat | LocalModel | RemoteModel;
export const identity = (m: Model) => JSON.stringify("remote" in m ? ["https", m.endpoint, m.id, m.version] :
  "local" in m ? ["local", m.service, m.port, m.id] : ["vscode", m.vendor, m.id, m.family, m.version]);
export const modelLabel = (m: Model) => ("local" in m || "remote" in m ? m.name : m.vendor + " · " + m.name).slice(0, 200);
type Grant = { revision: string; digest: string; label: string; provider: "remote" | "local" | "vscode";
  local?: Pick<LocalModel, "port" | "service"> };
const key = (root: string) => "reader.moduleAuto.v1." + sourceDigest(root);

// A project can never enable requests via a checked-in workspace setting.
// Only a native approval stores a binding to a specific project and model.
export class ModuleAccess {
  private readonly attempts = new Set<string>();
  private selecting = false;
  constructor(private readonly api: typeof vscode, private readonly state: vscode.Memento,
    private readonly secrets: vscode.SecretStorage) {}

  get(root: string) { return this.state?.get<Grant>(key(root)); }
  allows(root: string, revision: string, model?: Model) {
    const grant = this.get(root);
    return grant?.revision === revision && (!model || grant.digest === sourceDigest(identity(model))) &&
      this.api.workspace.isTrusted && !this.api.env.remoteName &&
      this.api.workspace.getConfiguration("codeReader").get("ai.mode") !== "off";
  }

  claim(revision: string, target: string) {
    const id = revision + ":" + target;
    if (this.attempts.has(id)) return false;
    this.attempts.add(id);
    const first = this.attempts.values().next().value;
    if (first && this.attempts.size > 512) this.attempts.delete(first);
    return true;
  }

  async disable(root: string) {
    if (this.get(root)) await this.state.update(key(root), undefined);
  }

  async resolve(root: string, revision: string, token: vscode.CancellationToken) {
    const grant = this.get(root);
    if (!grant || !this.allows(root, revision)) throw new SummaryError("denied");
    const models: readonly (Model | undefined)[] = grant.provider === "remote" ? [await savedRemote(this.secrets, root)] :
      grant.provider === "local" && grant.local ? await localModels(grant.local, token) :
        await this.api.lm.selectChatModels();
    const model = models.find(m => m && sourceDigest(identity(m)) === grant.digest);
    if (!model || token.isCancellationRequested || !this.allows(root, revision, model)) throw new SummaryError("missing");
    return model;
  }

  async enable(root: string, en: boolean, live: () => boolean) {
    if (this.selecting || !live() || !this.state) return;
    this.selecting = true;
    const token = new this.api.CancellationTokenSource();
    const { window, workspace } = this.api;
    try {
      const models = await this.api.lm?.selectChatModels?.() ?? [];
      if (!live()) return;
      const pick = await window.showQuickPick([
        ...models.map(model => ({ label: model.name, description: model.vendor + " · " + model.id, model })),
        { label: en ? "Local model…" : "本地模型…", model: "local" as const },
        { label: en ? "Remote model…" : "远程模型…", model: "remote" as const },
      ], { placeHolder: en ? "Automatic analysis · Select one model for all five views" : "自动分析 · 为五个模块选择同一个模型",
        ignoreFocusOut: true });
      if (!pick || !live()) return;
      const model = pick.model === "local" ? await chooseLocal(this.api, token.token, en) :
        pick.model === "remote" ? await configureRemote(this.api, this.secrets, root, en, live) : pick.model;
      if (!model || !live()) return;
      const approve = en ? "Enable for this project" : "为本项目开启";
      const detail = [root, modelLabel(model), "remote" in model ? model.endpoint : "local" in model ? localAddress(model) : model.id,
        en ? "On entry and navigation, load saved results first. Long functions continue through all remaining batches without another preview, even after the panel closes. Multiple requests may leave your device and use quota." :
          "进入或跳转后优先读取缓存。长函数会自动分批处理到完成，不再逐批确认。关闭阅读面板后仍会继续，可能多次发送数据到本机以外并消耗额度。",
        en ? "Saved functions: signatures, statements, branch conditions and verified briefs for summaries and flows. Calls and structure: names and relationships. Classes: declarations and relationships. Architecture: saved project structure and symbols." :
          "函数流程会发送已保存的签名、语句、分支条件和已校验简述，用于摘要与概要。调用关系和项目结构发送名称与关系。类关系发送声明和协作线索。全局架构会扫描工作区文件夹，发送结构与符号信息。",
        en ? "This enables AI requests and persists across restarts for this folder and model. Disable in AI analysis → Automatic analysis." :
          "同时启用模型请求，重启后仍对本文件夹和此模型生效。可在「AI 分析 → 进入模块自动分析」中关闭。",
      ].join("\n\n");
      if (await window.showWarningMessage(en ? "Enable automatic analysis for all five views?" : "开启五个模块的自动分析？",
        { modal: true, detail }, approve) !== approve || !live()) return;
      const config = workspace.getConfiguration("codeReader");
      if (config.get("ai.mode") === "off") await config.update("ai.mode", "manual", this.api.ConfigurationTarget.Global);
      if (!workspace.isTrusted || this.api.env.remoteName) return;
      const grant: Grant = { revision: randomUUID(), label: modelLabel(model), digest: sourceDigest(identity(model)),
        provider: "remote" in model ? "remote" : "local" in model ? "local" : "vscode",
        local: "local" in model ? { port: model.port, service: model.service } : undefined };
      await this.state.update(key(root), grant);
    } finally { token.dispose(); this.selecting = false; }
  }
}
