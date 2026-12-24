import { join } from "node:path";
import type * as vscode from "vscode";
import { buildProjectIndexAsync } from "@tracer/core/engine";
import { architectureMarkdown, architectureTask, readArchitecture, restoreArchitecture, type ArchitectureState } from "./architecture";
import type { AiCache } from "./aiCache";
import { IndexFiles, sourceDigest } from "./indexFiles";
import { isLocal, pathIn } from "./projectService";
import { SummaryError } from "./summary";
import { WorkspaceIndex } from "./workspaceIndex";

export type ArchitectureTarget = { root: string; folder: vscode.WorkspaceFolder };
export type ArchitectureRun = {
  key: string; target: ArchitectureTarget; language: string; token: vscode.CancellationTokenSource;
  autoRevision?: string; timeoutMinutes: number; state: ArchitectureState; model?: vscode.LanguageModelChat;
  progress?: vscode.Progress<{ message?: string }>;
};
type Task = ReturnType<typeof architectureTask>;
type Ask = (task: Task, valid: (afterReply?: boolean) => Promise<boolean>, generating: () => void) =>
  Promise<{ model: string; reply: string } | undefined>;

/** Separate worker and result lifetime from the language-specific call/type index. */
export class ArchitectureService {
  private current?: ReturnType<typeof restoreArchitecture>;
  private scope?: string;
  private notify?: () => void;
  private state: ArchitectureState = { phase: "idle" };
  private blocked?: ArchitectureState["blocked"];
  private selected?: string;
  private active?: ArchitectureTarget;
  // The extension owns these tasks. The reading panel only observes its current folder.
  private readonly runs = new Map<string, ArchitectureRun>();
  private get running() { return this.scope ? this.runs.get(this.scope) : undefined; }

  get target() { return this.active; }
  get displayState(): ArchitectureState {
    return { ...(this.running?.state ?? this.state), report: this.current?.report,
      root: this.active?.folder.name.slice(0, 200), blocked: this.blocked };
  }

  constructor(private readonly api: typeof vscode, private readonly extension: string, private readonly cache: AiCache,
    private readonly column: () => vscode.ViewColumn, private readonly access?: vscode.LanguageModelAccessInformation) {}

  reset() {
    this.scope = this.notify = this.active = this.blocked = undefined;
    this.current = undefined;
    this.state = { phase: "idle" };
  }

  clearResults() {
    if (this.active) this.cancelRoot(this.active.root);
    this.current = undefined;
    this.state = { phase: "idle" };
  }

  private update(state: ArchitectureState) {
    this.state = state;
    this.notify?.();
  }

  attach(doc: vscode.TextDocument | undefined, language: string, notify: () => void) {
    const ws = this.api.workspace;
    const folders = ws.workspaceFolders ?? [];
    const folder = (doc && ws.getWorkspaceFolder(doc.uri)) ??
      (folders.length === 1 ? folders[0] : folders.find(f => f.uri.toString() === this.selected));
    if (!ws.isTrusted || this.api.env.remoteName || !folder || !isLocal(folder.uri)) {
      this.reset();
      this.notify = notify;
      if (!folders.length && !folder) this.blocked = "workspace";
      else if (!ws.isTrusted) this.blocked = "trust";
      else if (this.api.env.remoteName || folder) this.blocked = "remote";
      else this.blocked = "choose";
      return;
    }
    const root = folder.uri.fsPath;
    this.active = { root, folder };
    this.blocked = undefined;
    this.notify = notify;
    const scope = JSON.stringify([root, language]);
    if (this.scope === scope) return;
    this.scope = scope;
    this.current = undefined;
    const loading = this.state = { phase: "loading" };
    void this.cache.read(root, "architecture-" + language + ".json").then(value => {
      if (this.state !== loading) return;
      if (value) this.current = restoreArchitecture(value);
      this.update({ phase: "idle" });
    }).catch(() => {
      if (this.state === loading) this.fail(language === "en" ? "Cannot load local report." : "无法读取本地架构报告，请检查缓存目录或重新生成。");
    });
  }

  async setup(language: string, live: () => boolean, notify: () => void) {
    if (this.blocked === "workspace") await this.api.commands.executeCommand("workbench.action.files.openFolder");
    else if (this.blocked === "trust") await this.api.commands.executeCommand("workbench.trust.manage");
    else if (this.blocked === "choose") {
      const folder = await this.api.window.showWorkspaceFolderPick({
        placeHolder: language === "en" ? "Choose a folder to scan" : "选择要扫描的项目文件夹",
      });
      if (!folder || !live() || this.blocked !== "choose") return;
      this.selected = folder.uri.toString();
      this.attach(undefined, language, notify);
      notify();
    }
  }

  live(run: ArchitectureRun) {
    return this.runs.get(run.key) === run && !run.token.token.isCancellationRequested;
  }

  cancel(run = this.running) {
    if (!run || !this.live(run)) return false;
    this.runs.delete(run.key);
    run.token.cancel();
    if (this.scope === run.key) this.update({ phase: "idle" });
    return true;
  }

  cancelAutomatic(root: string) {
    for (const run of this.runs.values()) if (run.target.root === root && run.autoRevision) this.cancel(run);
  }

  cancelRoot(root: string) {
    for (const run of this.runs.values()) if (run.target.root === root) this.cancel(run);
  }

  dispose() {
    this.reset();
    for (const run of this.runs.values()) this.cancel(run);
  }

  start(language: string, execute: (run: ArchitectureRun) => Promise<void>, describe: (error: unknown) => string, autoRevision?: string) {
    const target = this.active, key = this.scope;
    if (!target || !key || this.running || this.state.phase === "loading") return false;
    const ws = this.api.workspace;
    const minutes = ws.getConfiguration("codeReader").get<number>("ai.architectureTimeoutMinutes", 0);
    const run: ArchitectureRun = { target, key, language, autoRevision, token: new this.api.CancellationTokenSource(),
      state: { phase: "selecting" },
      timeoutMinutes: Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440 ? minutes : 0 };
    this.runs.set(key, run);
    this.notify?.();
    const en = language === "en";
    const title = "Code Reader · " + target.folder.name + (en ? " · Architecture" : " · 全局架构");
    const stop = () => { this.cancel(run); };
    const listeners = [
      ws.onDidChangeWorkspaceFolders(() => {
        if (ws.getWorkspaceFolder(target.folder.uri)?.uri.fsPath !== target.root) stop();
      }),
      ws.onDidChangeConfiguration(e => {
        if (["ai.cacheDirectory", "ai.excludeGlobs", "index.excludeGlobs"].some(k =>
          e.affectsConfiguration("codeReader." + k, target.folder.uri)) ||
          (e.affectsConfiguration("codeReader.ai.mode") && ws.getConfiguration("codeReader").get("ai.mode") === "off")) stop();
      }),
    ];
    const access = this.access;
    if (access?.onDidChange) listeners.push(access.onDidChange(() => {
      if (run.model && access.canSendRequest(run.model) === false) stop();
    }));
    const work = async (progress: NonNullable<ArchitectureRun["progress"]>, cancel: vscode.CancellationToken) => {
      run.progress = progress;
      listeners.push(cancel.onCancellationRequested(stop));
      if (!this.live(run)) return;
      await execute(run);
    };
    const finish = (message?: string) => {
      if (this.live(run)) {
        this.runs.delete(key);
        if (this.scope === key) this.update(message ? { phase: "error", message } : { phase: "idle" });
        if (message && this.scope !== key) void this.api.window.showErrorMessage(title + " · " + message);
      }
      run.token.cancel();
      run.token.dispose();
      for (const listener of listeners) listener.dispose();
    };
    const task = this.api.window.withProgress({
      location: this.api.ProgressLocation.Notification, title, cancellable: true,
    }, work);
    void Promise.resolve(task).then(() => finish(), error => {
      const message = run.timeoutMinutes && error instanceof SummaryError && error.reason === "timeout" ?
        en ? "Reached the " + run.timeoutMinutes + " min limit. Set codeReader.ai.architectureTimeoutMinutes to 0 to wait indefinitely." :
          "已达到设置的 " + run.timeoutMinutes + " 分钟等待上限。将 codeReader.ai.architectureTimeoutMinutes 设为 0 可持续等待。" :
        describe(error);
      finish(message);
    });
    return true;
  }

  private progress(run: ArchitectureRun, state: ArchitectureState, message?: string) {
    if (!this.live(run)) return;
    run.state = state;
    if (message) run.progress?.report({ message });
    if (this.scope === run.key) this.notify?.();
  }

  fail(message: string) { this.update({ phase: "error", message }); }

  private settings({ root, folder }: ArchitectureTarget) {
    const ws = this.api.workspace;
    if (!ws.isTrusted || this.api.env.remoteName || !isLocal(folder.uri) ||
        ws.getWorkspaceFolder(folder.uri)?.uri.fsPath !== root) throw new SummaryError("unsafe");
    const exclude = [...ws.getConfiguration("codeReader", folder.uri).get<string[]>("index.excludeGlobs", []),
      ...ws.getConfiguration("codeReader").get<string[]>("ai.excludeGlobs", [])];
    const nestedRoots = ws.workspaceFolders?.map(f => pathIn(root, f.uri)).filter((p): p is string => !!p);
    const associations = ws.getConfiguration("files", folder.uri).get<Record<string, string>>("associations");
    return { root, exclude, nestedRoots, associations };
  }

  async generate(run: ArchitectureRun, ask: Ask, budget?: number) {
    const { target: owner, language, timeoutMinutes } = run;
    const live = () => this.live(run);
    const en = language === "en";
    const worker = new WorkspaceIndex(this.extension);
    const stop = run.token.token.onCancellationRequested(() => worker.dispose());
    this.progress(run, { phase: "scanning" }, en ? "Scanning saved sources" : "正在扫描已保存的源码");
    try {
      const settings = this.settings(owner);
      const result = await worker.scan({ ...settings, family: "all" }, p => {
        this.progress(run, { phase: "scanning", done: p.done, total: p.total });
      }).catch(() => { throw new SummaryError("noSources"); });
      if (!result || !live()) return;
      if (!result.files.length) throw new SummaryError("noSources");
      const index = await buildProjectIndexAsync(result.files, live, () => new Promise(resolve => setImmediate(resolve)));
      if (!index || !live()) return;
      const { digests } = result;
      const task = architectureTask(index, digests, result.skipped, budget);
      worker.dispose();
      const valid = async (afterReply = false) => {
        if (!live()) return false;
        const { root, exclude, nestedRoots } = this.settings(owner);
        const files = new IndexFiles(root, exclude, nestedRoots);
        for (let i = 0; i < task.files.length; i += 8) {
          if (!live()) return false;
          const matches = await Promise.all(task.files.slice(i, i + 8).map(async path => {
            const contents = await files.read(path).catch(() => undefined);
            // After sending, edits do not invalidate the approved snapshot. Navigation checks its digest.
            return contents !== undefined && (afterReply || sourceDigest(contents) === digests[path]);
          }));
          if (matches.includes(false)) return false;
        }
        return live();
      };
      this.progress(run, { phase: "confirming" }, en ? "Awaiting approval" : "等待确认发送范围");
      const answer = await ask(task, valid, () =>
        this.progress(run, { phase: "generating", startedAt: Date.now(), timeoutMinutes },
          en ? "Waiting for AI in the background" : "正在后台等待 AI 生成"));
      if (!live() || !answer) return;
      const report = readArchitecture(answer.reply, task, answer.model);
      try {
        await this.cache.write(owner.root, "architecture-" + language + ".json", report.data,
          architectureMarkdown(report.report, language === "en"));
      } catch { throw new SummaryError("cache"); }
      if (!live()) return;
      if (this.scope === run.key) this.current = report;
      void this.api.window.showInformationMessage("Code Reader · " + owner.folder.name +
        (en ? " · Architecture and business flows saved." : " · 全局架构与业务流程图已保存。"));
    } finally { stop.dispose(); worker.dispose(); }
  }

  async open(owner: ArchitectureTarget, language: string, id: string | undefined, live: () => boolean) {
    const current = this.current;
    if (!current) return;
    const ws = this.api.workspace;
    const { root, exclude, nestedRoots } = this.settings(owner);
    if (!id) {
      const path = await this.cache.document(root, language);
      if (live() && this.current === current)
        await this.api.window.showTextDocument(this.api.Uri.file(path), { viewColumn: this.column(), preview: false });
      return;
    }
    const anchor = current.destinations.get(id);
    if (!anchor) throw new SummaryError("unsafe");
    const text = await new IndexFiles(root, exclude, nestedRoots).read(anchor.path);
    if (!live() || this.current !== current) return;
    if (text === undefined || sourceDigest(text) !== anchor.digest || anchor.end > text.length) throw new SummaryError("unsafe");
    const uri = this.api.Uri.file(join(root, anchor.path));
    if (ws.getWorkspaceFolder(uri)?.uri.fsPath !== root) throw new SummaryError("unsafe");
    const doc = await ws.openTextDocument(uri);
    if (!live() || this.current !== current) return;
    if (doc.isDirty || sourceDigest(doc.getText()) !== anchor.digest) throw new SummaryError("unsafe");
    await this.api.window.showTextDocument(doc, { viewColumn: this.column(), preview: false,
      selection: new this.api.Range(doc.positionAt(anchor.start), doc.positionAt(anchor.end)) });
  }
}
