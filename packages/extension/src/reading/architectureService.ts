import { join } from "node:path";
import type * as vscode from "vscode";
import { buildProjectIndexAsync } from "@tracer/core/engine";
import { architectureMarkdown, architectureTask, flowMarkdown, missingSections, readSection, restoreArchitecture, sectionTask, type Section, type ArchitectureState } from "./architecture";
import { diagramError, invalidLinks } from "./architectureIssues";
import { flowTask, linkTask, stepNumber, updateCatalog } from "./flowCatalog";
import type { AiCache } from "./aiCache";
import { IndexFiles, sourceDigest } from "./indexFiles";
import { isLocal, pathIn } from "./projectService";
import { SummaryError } from "./summary";
import { WorkspaceIndex } from "./workspaceIndex";

export type ArchitectureTarget = { root: string; folder: vscode.WorkspaceFolder };
export type ArchitectureRun = {
  key: string; target: ArchitectureTarget; language: string; token: vscode.CancellationTokenSource;
  queue?: string[]; step?: number; refresh?: boolean;
  sections: Section[]; retryLimit: number; parallel: number; cursor: number; failureLabel?: string;
  previous?: ReturnType<typeof restoreArchitecture>["data"];
  autoRevision?: string; timeoutMinutes: number; state: ArchitectureState; model?: vscode.LanguageModelChat;
  progress?: vscode.Progress<{ message?: string }>;
};
type Task = ReturnType<typeof architectureTask>;
type Ask = (task: Task, valid: (afterReply?: boolean) => Promise<boolean>, generating: () => void) =>
  Promise<{ model: string; reply: string } | undefined>;

function waitToRetry(token: vscode.CancellationToken, attempt: number, format: boolean) {
  return new Promise<void>(resolve => {
    const ms = Math.min(8000, (format ? 400 : 1000) * 2 ** (attempt - 1));
    const timer = setTimeout(done, ms);
    const listener = token.onCancellationRequested(done);
    function done() {
      clearTimeout(timer);
      listener.dispose();
      resolve();
    }
  });
}

/** Separate worker and result lifetime from the language-specific call/type index. */
export class ArchitectureService {
  private reusable?: WorkspaceIndex;
  private releaseWorker(worker: WorkspaceIndex) {
    this.reusable?.dispose();
    this.reusable = worker;
  }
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

  prioritize(id: string) {
    const run = this.running;
    if (!run?.queue || run.queue.length < 2) return false;
    const next = run.cursor;
    const pos = run.queue.indexOf(id, next);
    if (pos > next) run.queue.splice(next, 0, ...run.queue.splice(pos, 1));
    return run.queue.includes(id);
  }

  get retryLimit() {
    const n = this.api.workspace.getConfiguration("codeReader").get<number>("ai.architectureRetries", 2);
    return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 2;
  }

  get fillOnVisit() {
    return this.api.workspace.getConfiguration("codeReader").get<string>("ai.mainFlowGeneration", "onDemand") === "all";
  }

  cancelAutomatic(root: string) {
    for (const run of this.runs.values()) if (run.target.root === root && run.autoRevision) this.cancel(run);
  }

  cancelRoot(root: string) {
    for (const run of this.runs.values()) if (run.target.root === root) this.cancel(run);
  }

  dispose() {
    this.reset();
    this.reusable?.dispose();
    this.reusable = undefined;
    for (const run of this.runs.values()) this.cancel(run);
  }

  start(language: string, execute: (run: ArchitectureRun) => Promise<void>, describe: (error: unknown) => string,
    autoRevision?: string, mainOnly = false, plan?: { kind: "flow" | "links" | "batch" | "step" | "redo"; id?: string },
    request?: Section | "fill" | "all") {
    const target = this.active, key = this.scope;
    if (!target || !key || this.running || this.state.phase === "loading" || (plan && !this.current)) return false;
    const catalog = this.current?.data.catalog;
    let queue: string[] | undefined;
    let step: number | undefined;
    if (plan) {
      if (!catalog || !mainOnly) return false;
      if (plan.kind === "batch" || (plan.kind === "redo" && !plan.id) || plan.kind === "links") {
        queue = catalog.items.filter(i => plan.kind === "redo" || i.detail?.linksPending ||
          (plan.kind === "batch" && !i.detail)).map(i => i.id);
        if (!queue.length || (plan.id && !queue.includes(plan.id))) return false;
        if (plan.id) queue.unshift(...queue.splice(queue.indexOf(plan.id), 1));
      } else {
        if (!plan.id) return false;
        const id = plan.id;
        const item = catalog.items.find(i => plan.kind === "step" ? stepNumber(i, id) !== undefined :
          i.id === id || (plan.kind === "redo" && stepNumber(i, id) !== undefined));
        if (!item) return false;
        if (plan.kind === "step" || item.id !== id) {
          if (autoRevision) return false;
          step = stepNumber(item, plan.id);
        }
        queue = [item.id];
      }
    }
    const sections: Section[] = plan ? [] : request === "fill" ? missingSections(this.current?.data) :
      request === "all" ? ["architecture", "mainFlow", "business"] : [request ?? (mainOnly ? "mainFlow" : "architecture")];
    if (!plan && !sections.length) return false;
    const ws = this.api.workspace;
    const concurrent = ws.getConfiguration("codeReader").get<number>("ai.mainFlowConcurrency", 2);
    const minutes = ws.getConfiguration("codeReader").get<number>("ai.architectureTimeoutMinutes", 0);
    const run: ArchitectureRun = { target, key, language, autoRevision, queue, step, token: new this.api.CancellationTokenSource(),
      sections, retryLimit: this.retryLimit, cursor: 0, parallel: Number.isInteger(concurrent) && concurrent >= 1 && concurrent <= 4 ? concurrent : 2,
      refresh: plan?.kind === "redo",
      previous: this.current?.data, state: { phase: "selecting" },
      timeoutMinutes: Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440 ? minutes : 0 };
    this.runs.set(key, run);
    this.notify?.();
    const en = language === "en";
    const title = "Code Reader · " + target.folder.name +
      (mainOnly ? en ? " · Global main flow" : " · 全局主流程" : en ? " · Architecture and flows" : " · 全局架构与流程");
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
        if (this.scope === key) this.update(message ? { phase: "error", message, failedFlows: run.state.failedFlows } : { phase: "idle" });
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
        diagramError(error, en) ?? describe(error);
      finish([run.failureLabel, message].filter(Boolean).join(" · "));
    });
    return true;
  }

  private progress(run: ArchitectureRun, state: ArchitectureState, message?: string) {
    if (!this.live(run)) return;
    run.state = { section: run.state.section, retries: run.state.retries, activeFlows: run.state.activeFlows, failedFlows: run.state.failedFlows, activeFlow: run.state.activeFlow, queueDone: run.state.queueDone, queueTotal: run.queue?.length ?? run.sections.length, ...state };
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
    const worker = this.reusable ?? new WorkspaceIndex(this.extension);
    this.reusable = undefined;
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
      let halted = false;
      const request = async (task: Task) => {
        const valid = async (afterReply = false) => {
          if (!live() || (halted && !afterReply)) return false;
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
        return ask(task, valid, () =>
          this.progress(run, { phase: "generating", startedAt: Date.now(), timeoutMinutes },
            en ? "Waiting for AI in the background" : "正在后台等待 AI 生成"));
      };
      const save = async (report: ReturnType<typeof restoreArchitecture>, id?: string) => {
        const item = report.report.catalog?.items.find(i => i.id === id);
        try {
          await this.cache.write(owner.root, "architecture-" + language + ".json", report.data,
            architectureMarkdown(report.report, en), item && { id: item.id, markdown: flowMarkdown(item, en) });
        } catch { throw new SummaryError("cache"); }
        if (live() && this.scope === run.key) {
          this.current = report;
          this.notify?.();
        }
      };
      const fatal = (error: unknown) => error instanceof SummaryError &&
        ["denied", "unsafe", "cache", "missing", "blocked"].includes(error.reason);
      let failure: unknown;
      const retries = new Map<string | undefined, NonNullable<ArchitectureState["retries"]>[number]>();
      const showRetries = (message?: string) => this.progress(run, { ...run.state, retries: [...retries.values()] }, message);
      // Only repeat the current request and its validation. Never replay a scan, a
      // native approval, another worker's result, or a successful cache write.
      const generatePart = async (task: Task, id: string | undefined,
        commit: (answer: NonNullable<Awaited<ReturnType<Ask>>>) => Promise<void>) => {
        const links = task.batch.analysis === "flowLinks";
        let retryHint: string | undefined;
        try {
          for (let attempt = 0; live() && !halted; attempt++) {
            if (attempt || links) {
              retries.set(id, { id, attempt, limit: run.retryLimit, links });
              const stage = links ? en ? "Repairing links" : "正在补连线" : "";
              const retry = attempt ? (en ? "Retry " : "自动重试 ") + attempt + "/" + run.retryLimit : "";
              showRetries([stage, retry].filter(Boolean).join(" · "));
            }
            if (attempt) {
              await waitToRetry(run.token.token, attempt, !!retryHint);
              if (!live() || halted) return false;
            }
            try {
              const answer = await request(retryHint ? { ...task, batch: { ...task.batch, retryHint } } : task);
              if (!live() || !answer) return false;
              await commit(answer);
              return true;
            } catch (error) {
              if (!live()) return false;
              if (fatal(error)) halted = true;
              if (attempt >= run.retryLimit || !(error instanceof SummaryError) ||
                !["architecture", "invalid", "network", "local", "remote", "serviceTimeout"].includes(error.reason)) throw error;
              retryHint = diagramError(error, true);
            }
          }
          return false;
        } finally {
          if (retries.delete(id)) showRetries();
        }
      };
      const sectionName = (part: Section) => part === "business" ? en ? "Business flows" : "业务流程" :
        part === "mainFlow" ? en ? "Main flow directory" : "主流程目录" : en ? "Architecture" : "架构图";
      if (!run.queue) {
        const base = architectureTask(index, digests, result.skipped, budget);
        const prior = run.previous;
        for (const [i, section] of run.sections.entries()) {
          if (!live()) return;
          if (!prior && run.previous && (!missingSections(run.previous).includes(section) ||
              section === "mainFlow" && run.previous.mainFlow)) continue;
          const task = sectionTask(base, section);
          this.progress(run, { phase: "confirming", section, queueDone: i }, sectionName(section));
          try {
            const saved = await generatePart(task, undefined, async answer => {
              const report = readSection(answer.reply, task, answer.model, run.previous);
              await save(report);
              run.previous = report.data;
            });
            if (!saved) return;
          } catch (error) {
            if (!live()) return;
            run.failureLabel = sectionName(section);
            if (fatal(error)) throw error;
            failure = error;
          }
        }
        if (!live()) return;
        if (failure) throw failure;
        const all = this.fillOnVisit;
        const missing = run.previous?.catalog?.items.filter(i =>
          all ? !i.detail || i.detail.linksPending : run.retryLimit && i.detail?.linksPending).map(i => i.id);
        if (!run.autoRevision || !missing?.length) {
          void this.api.window.showInformationMessage("Code Reader · " + owner.folder.name +
            (en ? " · Project report saved." : " · 全局报告已保存。"));
          return;
        }
        run.queue = missing;
      }
      if (run.queue && run.previous?.catalog) {
        const { root, exclude, nestedRoots } = settings;
        const files = new IndexFiles(root, exclude, nestedRoots);
        const previous = run.previous;
        const queue = run.queue;
        let catalog = run.previous.catalog;
        const active = new Set<string>();
        let completed = 0;
        let writes = Promise.resolve();
        const status = () => this.progress(run, { ...run.state, section: undefined, queueDone: completed, queueTotal: queue.length,
          activeFlows: [...active], activeFlow: active.values().next().value });
        const process = async () => {
          while (!halted && live() && run.cursor < queue.length) {
            const id = queue[run.cursor++];
            const item = catalog.items.find(item => item.id === id);
            if (!id || !item) throw new SummaryError("flowChanged");
            active.add(id);
            status();
            run.progress?.report({ message: run.cursor + "/" + queue.length + " · " + item.title });
            try {
              const prior = run.step === undefined ? item.detail : item.drills.find(d => d.step === run.step)?.scene;
              const pending = !run.refresh && prior?.linksPending;
              const prepareLinks = (source: typeof item) => {
                const task = linkTask(source, digests, budget, run.step);
                if (!task) throw new SummaryError("flowChanged");
                return task;
              };
              const task = pending ? prepareLinks(item) :
                await flowTask(index, digests, result.skipped, item, run.step, p => files.read(p), budget);
              let draft: typeof item | undefined;
              const generate = (part: typeof task) => generatePart(part, id, async answer => {
                // Each worker only owns its own draft. Rebase on the latest
                // committed directory to preserve other flows finishing meanwhile.
                const write = writes.then(async () => {
                  if (!live()) return;
                  const staged = draft;
                  const base = staged ? { ...catalog, items: catalog.items.map(i => i.id === id ? staged : i) } : catalog;
                  const commit = async (sequenceOnly = false) => {
                    const updated = updateCatalog(base, id, run.step, answer.reply, part, answer.model, sequenceOnly);
                    const report = restoreArchitecture({ ...previous, catalog: updated });
                    if (sequenceOnly) {
                      draft = updated.items.find(i => i.id === id);
                      // Preserve the last complete version during an explicit refresh.
                      if (prior) return;
                    }
                    await save(report, id);
                    catalog = updated;
                  };
                  try { await commit(); }
                  catch (error) {
                    if (part.batch.analysis === "flowLinks" || !invalidLinks(error)) throw error;
                    await commit(true);
                    if (!run.retryLimit) throw error;
                  }
                });
                writes = write.catch(() => {});
                await write;
              });
              if (!await generate(task)) { halted = true; return; }
              if (draft && !await generate(prepareLinks(draft))) { halted = true; return; }
            } catch (error) {
              if (!live()) return;
              run.state = { ...run.state, failedFlows: [...run.state.failedFlows ?? [], id] };
              if (!halted || fatal(error) && !fatal(failure)) {
                failure = error;
                const saved = catalog.items.find(i => i.id === id);
                const pending = (run.step === undefined ? saved?.detail : saved?.drills.find(d => d.step === run.step)?.scene)?.linksPending;
                run.failureLabel = item.title + (pending ? en ? " · Steps saved, retry links" : " · 步骤已保存，待补连线" : "");
              }
              if (fatal(error)) halted = true;
            } finally {
              active.delete(id);
              completed++;
              status();
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(run.parallel, queue.length) }, process));
        if (failure) {
          if ((run.state.failedFlows?.length ?? 0) > 1) run.failureLabel =
            (en ? "Retry " : "待重试 ") + run.state.failedFlows?.length + " · " + run.failureLabel;
          throw failure;
        }
        if (halted) return;
        if (live()) void this.api.window.showInformationMessage("Code Reader · " + owner.folder.name +
          (en ? " · Saved main flow analysis." : " · 主流程分析已保存。"));
      }
    } finally {
      stop.dispose();
      if (live()) this.releaseWorker(worker);
      else worker.dispose();
    }
  }

  async open(owner: ArchitectureTarget, language: string, id: string | undefined, live: () => boolean) {
    const current = this.current;
    if (!current) return;
    const ws = this.api.workspace;
    const { root, exclude, nestedRoots } = this.settings(owner);
    if (!id || current.report.catalog?.items.some(item => item.detail && item.id === id)) {
      const path = await this.cache.document(root, language, id);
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
