import type * as vscode from "vscode";
import type { AiOutline, ReadingAi, ReadingSnapshot } from "@tracer/core";
import type { GuideWork } from "./fileGuide";
import type { Saved } from "./copilot";

export const functionKey = (s: ReadingSnapshot) => s.viewKey.replace(/\/p\d+$/, "");
const scope = (root: string, s: ReadingSnapshot) => JSON.stringify([root, functionKey(s), s.language]);

const graphScope = (root: string, name: string) => JSON.stringify([root, name]);
const id = (input: Input) => input.resource ? graphScope(input.root, input.resource) : scope(input.root, input.snapshot);

type Input = {
  root: string; uri: vscode.Uri; snapshot: ReadingSnapshot; kind: "guide" | "summary" | "outline" | "classes" | "members" | "combined" | "calls" | "map";
  autoRevision?: string; guideWork?: GuideWork;
  resource?: string; targetLabel?: string;
  fingerprint: string; whole: boolean; prior?: Saved;
};
export type ReadingRun = Input & {
  continueRevision?: string;
  token: vscode.CancellationTokenSource; startedAt: number; timeoutMinutes: number;
  direct?: boolean; model?: vscode.LanguageModelChat; modelKey?: string;
  progress?: vscode.Progress<{ message?: string }>;
  batch?: number; batches?: number; message?: string; overview?: ReadingAi["overview"];
  graph?: { text: string; model: string };
  classGuide?: ReadingAi["classGuide"]; classNotice?: string;
  checkpoint?: Saved; result?: Saved; outline?: AiOutline; error?: string;
  cancelled?: boolean; saved?: boolean; refreshFailed?: boolean; listeners: vscode.Disposable[];
};

/** The extension owns the work and the current panel observes it. No editor or
 * panel lifetime is required for subsequent batches or the final cache write. */
export class ReadingTasks {
  private readonly runs = new Map<string, ReadingRun>();
  observer?: (run: ReadingRun) => void;

  constructor(private readonly api: typeof vscode, private readonly access?: vscode.LanguageModelAccessInformation) {}

  find(root: string, s: ReadingSnapshot) { return this.runs.get(scope(root, s)); }
  findGraph(root: string, name: string) { return this.runs.get(graphScope(root, name)); }
  live(run: ReadingRun) { return this.runs.get(id(run)) === run && !run.token.token.isCancellationRequested; }

  start(input: Input, execute: (run: ReadingRun) => Promise<void>, describe: (error: unknown) => string) {
    const { root, snapshot: s, uri } = input;
    const key = id(input);
    if (this.runs.has(key)) return false;
    const ws = this.api.workspace;
    const n = ws.getConfiguration("codeReader").get<number>("ai.readingTimeoutMinutes", 0);
    const run: ReadingRun = { ...input, token: new this.api.CancellationTokenSource(), startedAt: Date.now(),
      timeoutMinutes: Number.isInteger(n) && n >= 0 && n <= 1440 ? n : 0, listeners: [] };
    this.runs.set(key, run);
    const stop = () => this.cancel(run);
    run.listeners.push(ws.onDidChangeWorkspaceFolders(() => {
      if (ws.getWorkspaceFolder(uri)?.uri.fsPath !== root) stop();
    }), ws.onDidChangeConfiguration(e => {
      if ((run.resource && e.affectsConfiguration("codeReader.index.excludeGlobs")) ||
          e.affectsConfiguration("codeReader.ai.cacheDirectory") || e.affectsConfiguration("codeReader.ai.excludeGlobs") ||
          (e.affectsConfiguration("codeReader.ai.mode") && ws.getConfiguration("codeReader").get("ai.mode") === "off") ||
          (run.direct && e.affectsConfiguration("codeReader.ai.skipConfirmation") &&
            ws.getConfiguration("codeReader").inspect("ai.skipConfirmation")?.globalValue !== true)) stop();
    }));
    const access = this.access;
    if (access?.onDidChange) run.listeners.push(access.onDidChange(() => {
      if (run.model && access.canSendRequest(run.model) === false) stop();
    }));
    this.observer?.(run);
    const en = s.language === "en";
    const name = run.kind === "guide" ? en ? "Code guide" : "代码导读" :
      run.kind === "calls" ? en ? "Call analysis" : "调用关系分析" :
      run.kind === "map" ? en ? "Structure analysis" : "项目结构分析" :
      run.kind === "combined" ? en ? "Summary and overview" : "摘要与概要" :
      run.kind === "members" ? en ? "Member notes" : "成员讲解" :
      run.kind === "classes" ? en ? "Class diagram" : "类图归纳" :
      run.kind === "outline" ? en ? "AI flow" : "AI 归纳" : en ? "AI summary" : "AI 摘要";
    const title = name + " · " + s.fileName + " · " + (run.targetLabel ?? s.title);
    const work = this.api.window.withProgress({ location: this.api.ProgressLocation.Notification, title, cancellable: true },
      async (progress, token) => {
        if (!this.live(run)) return;
        run.progress = progress;
        run.listeners.push(token.onCancellationRequested(stop));
        await execute(run);
      });
    void Promise.resolve(work).then(() => this.finish(run, title), error => {
      if (!this.live(run)) return;
      run.error = describe(error);
      this.finish(run, title);
    });
    return true;
  }

  update(run: ReadingRun, state: Pick<ReadingAi, "batch" | "batches" | "message" | "overview">) {
    if (!this.live(run)) return;
    run.batch = state.batch;
    run.batches = state.batches;
    run.message = state.message;
    run.overview = state.overview;
    run.progress?.report({ message: state.message || (state.batches ? state.batch + "/" + state.batches : undefined) });
    this.observer?.(run);
  }

  cancel(run: ReadingRun) {
    if (!this.live(run)) return;
    run.cancelled = true;
    this.finish(run, "");
  }

  cancelAutomatic(root: string) {
    for (const run of this.runs.values()) if (run.root === root && run.autoRevision) this.cancel(run);
  }

  cancelRoot(root: string, fn?: string) {
    for (const run of this.runs.values()) {
      if (run.root === root && (!fn || (!run.resource && functionKey(run.snapshot) === fn))) this.cancel(run);
    }
  }

  private finish(run: ReadingRun, title: string) {
    if (!this.live(run)) return;
    this.runs.delete(id(run));
    run.token.cancel();
    run.token.dispose();
    for (const listener of run.listeners) listener.dispose();
    this.observer?.(run);
    if (run.cancelled) return;
    const en = run.snapshot.language === "en";
    const error = run.error ?? (run.refreshFailed || run.result?.state.phase === "error" ? run.result?.state.message : undefined);
    if (error) void this.api.window.showErrorMessage(title + " · " + error);
    else if (run.saved) {
      void this.api.window.showInformationMessage(title + (en ? " · Saved locally" : " · 已保存到本地"));
    }
  }

  dispose() {
    this.observer = undefined;
    for (const run of this.runs.values()) this.cancel(run);
  }
}
