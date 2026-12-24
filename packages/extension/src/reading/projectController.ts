import { join } from "node:path";
import type * as vscode from "vscode";
import type { HostEvent, Params, ProjectState, ReadingSnapshot } from "@tracer/core";
import { buildProjectIndexAsync, createReadingDocument, languageById, type Engine, type ProjectCall, type ProjectSymbol } from "@tracer/core/engine";
import { checkProject } from "./project";
import type { GraphSource, GraphView } from "./graphBriefing";
import type { ClassSource } from "./classBriefing";
import { contextCandidates, dependencyBudget, type ContextBundle, type ContextExcerpt } from "./briefings";
import { contextEvidence } from "./contextEvidence";
import { screenPlan, SummaryError } from "./summary";
import { stampOf, type ReadingSession } from "./session";
import { definitions, hierarchy, isLocal, outsideWorkspace, pathIn, previewHeader, type Definition } from "./projectService";
import { ProjectViews, type Destination, type Evidence } from "./projectViews";
import { WorkspaceIndex, readProjectFile, projectFamily, sourceType, sourceDigest, type IndexRequest, type IndexResult } from "./workspaceIndex";

type Request = Params<"readingProject">;
type Context = { doc: vscode.TextDocument; folder: vscode.WorkspaceFolder; path: string; root: string };
type Origin = { path: string; start: number; end: number; digest: string };
type Choice = vscode.QuickPickItem & { local?: Destination; external?: Definition };
const empty = { done: 0, total: 0, skipped: 0, back: false };

/** One panel, one explicitly requested root. No index or external document is persisted. */
export class ProjectController {
  private readonly worker: WorkspaceIndex;
  private state: ProjectState = { ...empty, phase: "idle", generation: 0 };
  private context?: Context;
  private views?: ProjectViews;
  private completed?: IndexResult;
  private get digests() { return this.completed?.digests; }
  private evidence: Evidence = new Map();
  private query?: AbortController;
  private serviceDelay?: ReturnType<typeof setTimeout>;
  private serviceNotice?: string;
  private readonly hashes = new WeakMap<vscode.TextDocument, { version: number; digest: string }>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly edits = new Set<string>();
  private buffered = new Set<string>();
  private fullRefresh = false;
  private watchers: vscode.Disposable[] = [];
  private epoch = 0;
  private history: Origin[] = [];
  private active = false;
  private jumping = false;
  private typeId?: string;
  private typeRevision = 0;

  constructor(private readonly api: typeof vscode, extensionPath: string, private readonly session: ReadingSession,
    private readonly send: (event: HostEvent) => void, private readonly column: () => vscode.ViewColumn,
    private readonly invalidateAi?: () => void) {
    this.worker = new WorkspaceIndex(extensionPath);
  }
  status() { return this.state; }
  private get en() { return this.session.status().snapshot?.language === "en"; }
  private current(): Context | undefined {
    const { workspace, env } = this.api;
    const source = this.session.position;
    if (!workspace.isTrusted || env.remoteName || !source || !languageById(source.language)) return;
    const doc = workspace.textDocuments.find(d => !d.isClosed && d.uri.toString() === source.uri);
    if (!doc || doc.version !== source.version || doc.languageId !== source.language || !isLocal(doc.uri)) return;
    const folder = workspace.getWorkspaceFolder(doc.uri);
    if (!folder || !isLocal(folder.uri)) return;
    const root = folder.uri.fsPath;
    const path = pathIn(root, doc.uri);
    if (path && projectFamily(path)) return { doc, folder, root, path };
  }

  private valid(snapshot: ReadingSnapshot, context: Context) {
    return this.session.accepts(snapshot) && snapshot.viewKey === this.session.status().snapshot?.viewKey &&
      this.context === context && this.current()?.doc === context.doc;
  }

  attach(snapshot: ReadingSnapshot): ProjectState {
    this.stopService();
    const ctx = this.current();
    if (!ctx || ctx.root !== this.context?.root || projectFamily(ctx.path) !== projectFamily(this.context.path)) this.dispose();
    this.context = ctx;
    this.evidence.clear();
    if (!ctx) {
      this.state = { ...empty, generation: this.state.generation + 1, phase: "unavailable",
        message: this.en ? "Open a supported source file in a trusted local workspace." : "请在受信任的本地工作区中打开支持的源文件。" };
    } else {
      this.state = { ...this.state, root: ctx.folder.name.slice(0, 200), back: !!this.history.length };
      this.project(snapshot, ctx);
      if (this.state.phase === "ready") void this.enrich(snapshot, ctx);
    }
    return this.state;
  }

  private project(snapshot: ReadingSnapshot, ctx: Context) {
    const offset = this.session.position?.offset ?? 0;
    const matches = this.views && this.digests?.[ctx.path] === this.digest(ctx.doc);
    const graphs = this.views?.project(snapshot, matches ? ctx.path : "", offset, ctx.folder.name, this.evidence);
    const message = !matches && this.state.phase === "ready" ?
      this.en ? "Current file excluded or changed. Refresh to retry." : "当前文件已排除或内容已变更，可刷新重试。" : undefined;
    const symbol = matches && !snapshot.diagram && !snapshot.macros?.active ? this.views?.index.at(ctx.path, offset) : undefined;
    const type = symbol?.kind === "type" && symbol.definition ? symbol : undefined;
    if (this.typeId !== type?.id) this.typeRevision++;
    this.typeId = type?.id;
    this.state = { ...this.state, ...graphs, currentType: type?.qualified.slice(0, 160),
      message: message ?? this.serviceNotice, generation: this.state.generation + 1 };
  }

  followType() {
    const ctx = this.context, s = this.session.status().snapshot;
    if (!ctx || !s || s.diagram || s.macros?.active || !this.views || this.state.phase !== "ready" ||
        !this.valid(s, ctx) || this.digests?.[ctx.path] !== this.digest(ctx.doc)) return;
    const symbol = this.views.index.at(ctx.path, this.session.position?.offset ?? 0);
    const id = symbol?.kind === "type" && symbol.definition ? symbol.id : undefined;
    if (this.typeId === id && this.views.classFocus(ctx.path, symbol) === this.state.classes?.current) return;
    if (this.typeId !== id) this.invalidateAi?.();
    this.project(s, ctx);
    this.emit();
  }
  private digest(doc: vscode.TextDocument) {
    const cached = this.hashes.get(doc);
    if (cached?.version === doc.version) return cached.digest;
    const digest = sourceDigest(doc.getText());
    this.hashes.set(doc, { version: doc.version, digest });
    return digest;
  }
  private emit(progressOnly = false) {
    const snap = this.session.status().snapshot;
    if (snap && this.session.accepts(snap)) {
      // The webview already holds the graphs from this generation. Do not clone
      // up to 400 edges with site lists on every worker progress update.
      const project = progressOnly ? { ...this.state, calls: undefined, map: undefined, classes: undefined, hints: undefined } : this.state;
      this.send({ ...stampOf(snap), kind: "event", type: "readingProject", viewKey: snap.viewKey, project });
    }
  }
  private get serviceEnabled() {
    return this.api.workspace.getConfiguration("codeReader", this.context?.doc.uri)
      .get<string>("calls.providerMode", "lsp-with-static-fallback") === "lsp-with-static-fallback";
  }
  private get timeoutMs() {
    const value = this.api.workspace.getConfiguration("codeReader", this.context?.doc.uri).get<number>("calls.timeoutMs", 5000);
    return Number.isInteger(value) ? Math.min(15000, Math.max(1000, value)) : 5000;
  }
  private stopService() {
    clearTimeout(this.serviceDelay);
    this.query?.abort();
    this.query = undefined;
    this.serviceNotice = undefined;
  }
  private enrich(snapshot: ReadingSnapshot, ctx: Context) {
    const views = this.views;
    const current = views?.index.at(ctx.path, this.session.position?.offset ?? 0);
    if (!views || !current || current.kind !== "function" || !this.state.calls?.current || !this.serviceEnabled) return;
    const query = this.query = new AbortController();
    const valid = () => !query.signal.aborted && this.valid(snapshot, ctx) && views === this.views && this.state.phase === "ready";
    // Avoid queuing expensive workspace reference searches on transient cursor stops.
    this.serviceDelay = setTimeout(() => {
      if (!valid()) return;
      void hierarchy(this.api, ctx.root, ctx.doc, views.index, current, valid, {
        timeoutMs: this.timeoutMs, signal: query.signal,
        onUpdate: evidence => {
          if (!valid()) return;
          this.evidence = evidence;
          this.project(snapshot, ctx);
          this.emit();
        },
        onTimeout: () => {
          if (!valid() || this.serviceNotice) return;
          this.serviceNotice = this.en ? "Language service timed out. Unconfirmed calls use static analysis." :
            "语言服务查询超时，未确认的调用保留语法推断。";
          this.state = { ...this.state, message: this.serviceNotice };
          this.emit();
        },
      }).catch(() => { /* Keep the static graph and any completed direction. */ });
    }, 100);
  }
  hover(doc: vscode.TextDocument, pos: vscode.Position) {
    const ctx = this.context;
    if (!ctx || ctx.doc !== doc || this.state.phase !== "ready" || !this.views ||
        this.digests?.[ctx.path] !== this.digest(doc) ||
        !this.api.workspace.isTrusted) return;
    const word = doc.getWordRangeAtPosition(pos);
    return this.views.hover(ctx.path, doc.offsetAt(pos), word ? doc.getText(word) : undefined);
  }
  dispose() {
    if (this.views) this.invalidateAi?.();
    this.epoch++;
    this.stopService();
    this.edits.clear();
    this.buffered.clear();
    this.fullRefresh = false;
    clearTimeout(this.timer);
    for (const watcher of this.watchers.splice(0)) watcher.dispose();
    this.worker.dispose();
    this.active = false;
    this.context = this.views = this.completed = undefined;
    this.history = [];
    this.evidence.clear();
    this.state = { ...empty, phase: "idle", generation: this.state.generation + 1 };
  }
  reset() {
    this.dispose();
    const snapshot = this.session.status().snapshot;
    if (snapshot && this.session.accepts(snapshot)) { this.attach(snapshot); this.emit(); }
  }

  private settings(ctx: Context) {
    const workspace = this.api.workspace;
    const nestedRoots = workspace.workspaceFolders?.map(f => pathIn(ctx.root, f.uri)).filter((p): p is string => !!p);
    const exclude = workspace.getConfiguration("codeReader", ctx.folder.uri).get<string[]>("index.excludeGlobs", []);
    const associations = workspace.getConfiguration("files", ctx.folder.uri).get<Record<string, string>>("associations");
    return { root: ctx.root, exclude, associations, nestedRoots };
  }
  private request(ctx: Context): IndexRequest {
    const languages: NonNullable<IndexRequest["languages"]> = Object.create(null);
    const buffers: NonNullable<IndexRequest["buffers"]> = Object.create(null);
    for (const doc of this.api.workspace.textDocuments) {
      const language = languageById(doc.languageId)?.id;
      if (!language || doc.isClosed ||
          this.api.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() !== ctx.folder.uri.toString()) continue;
      const path = pathIn(ctx.root, doc.uri);
      if (!path || projectFamily(path) !== projectFamily(ctx.path)) continue;
      if (/\.(?:h|inc)$/.test(path)) languages[path] = language;
      if (doc.isDirty) {
        const text = doc.getText();
        buffers[path] = { language, text: Buffer.byteLength(text) > 4 * 1024 * 1024 ? "\0" : text };
      }
    }
    return { ...this.settings(ctx), languages, buffers, family: projectFamily(ctx.path) };
  }
  private watch(ctx: Context) {
    if (this.watchers.length) return;
    const workspace = this.api.workspace;
    const watcher = workspace.createFileSystemWatcher(new this.api.RelativePattern(ctx.folder, "**/*"));
    const changed = (uri: vscode.Uri, edit = false) => {
      const path = pathIn(ctx.root, uri);
      if (!this.active || !path || workspace.getWorkspaceFolder(uri)?.uri.toString() !== ctx.folder.uri.toString() ||
          !(uri.path.endsWith("/.gitignore") || (sourceType.test(uri.path) && projectFamily(path) === projectFamily(ctx.path)))) return;
      this.invalidateAi?.();
      if (!edit || this.state.phase !== "ready" || uri.path.endsWith("/.gitignore")) this.fullRefresh = true;
      else this.edits.add(path);
      this.stopService();
      if (uri.path.endsWith("/.gitignore")) {
        this.views = this.completed = undefined;
        this.worker.dispose();
        this.epoch++;
        this.state = { ...empty, root: this.state.root, phase: "indexing", generation: this.state.generation + 1 };
        this.emit();
      }
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { if (this.active) void this.scan(true); }, 600);
    };
    this.watchers.push(watcher, watcher.onDidCreate(uri => changed(uri)), watcher.onDidDelete(uri => changed(uri)),
      watcher.onDidChange(uri => changed(uri)), workspace.onDidSaveTextDocument(doc => changed(doc.uri)),
      // The first edit can arrive before isDirty flips. The following dirty-state
      // notification has no content changes. Check the buffer at scan time.
      workspace.onDidChangeTextDocument(e => { if (e.contentChanges.length) changed(e.document.uri, true); }),
      workspace.onDidCloseTextDocument(doc => {
        const path = pathIn(ctx.root, doc.uri);
        if (path && (doc.isDirty || this.buffered.has(path))) changed(doc.uri);
      }),
      workspace.onDidOpenTextDocument(doc => {
        const path = pathIn(ctx.root, doc.uri);
        const lang = path && this.views?.index.files.get(path)?.language;
        if (lang && lang !== doc.languageId && /\.(?:h|inc)$/i.test(doc.uri.path)) changed(doc.uri);
      }));
  }

  private async scan(automatic = false) {
    const ctx = this.current();
    if (!ctx || ctx.root !== this.context?.root) return false;
    this.invalidateAi?.();
    const epoch = ++this.epoch;
    clearTimeout(this.timer);
    this.stopService();
    const edited = automatic && !this.fullRefresh && this.edits.size && this.state.phase === "ready" ?
      [...this.edits] : undefined;
    this.fullRefresh = false;
    this.edits.clear();
    this.active = true;
    this.state = { ...this.state, ...empty, back: !!this.history.length,
      phase: "indexing", generation: this.state.generation + 1, message: undefined };
    this.emit();
    try {
      this.watch(ctx);
      const request = this.request(ctx);
      const changed = edited?.every(path => request.buffers?.[path]) ? edited : undefined;
      this.buffered = new Set(Object.keys(request.buffers ?? {}));
      const result = await this.worker.scan({ ...request, changed }, progress => {
        if (epoch !== this.epoch) return;
        this.state = { ...this.state, ...progress };
        this.emit(true);
      });
      if (!result || epoch !== this.epoch || ctx.root !== this.context?.root || !this.api.workspace.isTrusted) return false;
      // The worker reuses immutable file objects only after validation. Compare
      // the raw inputs, not the derived files enriched with constructor sites.
      const last = this.completed;
      const same = last && last.skipped === result.skipped && last.files.length === result.files.length &&
        result.files.every((file, i) => file === last.files[i]);
      if (!same || !this.views) {
        const current = () => epoch === this.epoch && ctx.root === this.context?.root && this.api.workspace.isTrusted;
        const index = await buildProjectIndexAsync(result.files, current, () => new Promise(resolve => setImmediate(resolve)));
        if (!index || !current()) return false;
        this.views = new ProjectViews(index, result.skipped, this.views);
      }
      this.completed = result;
      this.evidence.clear();
      const total = Math.max(this.state.total, result.files.length);
      this.state = { ...this.state, phase: "ready", done: total, total, skipped: result.skipped };
      const snapshot = this.session.status().snapshot;
      if (snapshot && this.session.accepts(snapshot)) {
        this.project(snapshot, this.context);
        this.emit();
        void this.enrich(snapshot, this.context);
      }
      return true;
    } catch {
      if (epoch === this.epoch) {
        this.state = { ...this.state, phase: "error", message: this.en ?
          "Could not build the project index." : "无法建立索引，请检查工作区路径和排除规则。" };
        this.emit();
      }
      return false;
    }
  }

  async action(req: Request): Promise<boolean> {
    const ctx = this.context;
    const snapshot = this.session.status().snapshot;
    if (!snapshot || !ctx || !this.valid(snapshot, ctx) || !this.session.accepts(req) ||
        req.viewKey !== snapshot.viewKey || (req.action !== "start" && req.generation !== this.state.generation)) return false;
    if (req.action === "start" || req.action === "refresh") {
      if (this.state.phase === "indexing") return false;
      return this.scan();
    }
    if (req.action === "cancel") {
      if (this.state.phase !== "indexing") return false;
      this.epoch++;
      this.active = false;
      clearTimeout(this.timer);
      this.state = { ...this.state, phase: "cancelled", generation: this.state.generation + 1 };
      this.emit();
      await this.worker.cancel();
      return true;
    }
    if (req.action === "definition" && req.callId && !req.id) {
      if (!snapshot.sources.some(s => s.calls.some(c => c.callId === req.callId)) &&
          !this.views?.calls.get(req.callId)?.construction) return false;
      if (this.state.phase !== "ready" && (this.state.phase === "indexing" || !await this.scan() || !this.valid(snapshot, ctx))) return false;
    }
    const views = this.views;
    if (!views) return false;
    if (req.action === "expand" || req.action === "collapse" || req.action === "locate") {
      if (!req.view) return false;
      const id = req.action === "locate" ? undefined : req.id;
      if (req.action !== "locate" && (!id || !this.state[req.view]?.nodes.some(n => n.id === id && n.expandable))) return false;
      views.toggle(req.view, id, req.action !== "collapse");
      this.project(snapshot, ctx);
      this.emit();
      return true;
    }
    if (this.jumping || this.state.phase !== "ready") return false;
    if (this.session.locked) {
      void this.api.window.showInformationMessage(this.en ? "Unlock the reader first." : "请先解锁阅读面板。");
      return false;
    }
    const epoch = this.epoch;
    const valid = () => epoch === this.epoch && views === this.views && this.valid(snapshot, ctx) && this.state.phase === "ready";
    const current = this.session.position;
    if (!current) return false;
    const digest = this.digests?.[ctx.path];
    const origin = digest ? { path: ctx.path, start: current.offset, end: current.offset, digest } : undefined;
    this.jumping = true;
    try {
      let destination: Destination | undefined;
      if (req.action === "back") {
        const previous = this.history.at(-1);
        if (!previous || this.digests?.[previous.path] !== previous.digest) {
          this.history.pop();
          this.updateHistory();
          return false;
        }
        destination = previous;
      } else if (req.action === "findClass" && req.view === "classes") {
        const match = await this.api.window.showQuickPick(views.classIndex.types.map(symbol => ({
          label: symbol.qualified, description: symbol.path + ":" + symbol.line, symbol,
        })), {
          matchOnDescription: true, placeHolder: this.en ? "Find a class, struct or interface" : "输入类、结构体、接口名或文件名",
        });
        if (!match || !valid()) return false;
        const { path, identifierStart: start, identifierEnd: end } = match.symbol;
        destination = { path, start, end };
      } else if (req.action === "open" && req.id) destination = views.destinations.get(req.id);
      else if (req.action === "definition") {
        const call = req.callId && !req.id ? views.calls.get(req.callId) : undefined;
        const symbol = req.id && !req.callId ? views.destinations.get(req.id)?.symbol : undefined;
        if (!call && !symbol) return false;
        const choice = await this.pick(ctx, views, valid, call || undefined, symbol);
        if (!choice || !valid()) return false;
        if (choice.external) {
          if (!await previewHeader(this.api, choice.external, this.column(), this.en, valid)) {
            if (valid()) void this.api.window.showInformationMessage(this.en ?
              "External header preview unavailable." : "无法安全预览该外部头文件。");
            return false;
          }
          if (origin) this.history.push(origin);
          this.updateHistory();
          return true;
        }
        destination = choice.local;
      }
      if (!destination || !valid()) return false;
      const doc = await this.document(ctx, destination.path, valid);
      if (!doc || !valid() || this.session.locked) return false;
      const start = doc.positionAt(destination.start);
      const end = doc.positionAt(destination.end);
      if (doc.offsetAt(start) !== destination.start || doc.offsetAt(end) !== destination.end) return false;
      await this.api.window.showTextDocument(doc, { viewColumn: this.column(), preview: false,
        selection: new this.api.Range(start, end) });
      if (ctx.root !== this.context?.root) return false;
      if (req.action === "back") this.history.pop();
      else if (origin) this.history.push(origin);
      this.updateHistory();
      return true;
    } catch { return false; }
    finally { this.jumping = false; }
  }

  private updateHistory() {
    if (this.history.length > 50) this.history.shift();
    this.state = { ...this.state, back: !!this.history.length };
    this.emit();
  }

  private async document(ctx: Context, path: string, valid: () => boolean) {
    const digest = this.digests?.[path];
    if (!digest || !valid()) return;
    const { root, exclude, nestedRoots } = this.settings(ctx);
    const uri = this.api.Uri.file(join(root, path));
    if (this.api.workspace.getWorkspaceFolder(uri)?.uri.toString() !== ctx.folder.uri.toString()) return;
    const text = await readProjectFile(root, path, exclude, nestedRoots);
    if (text === undefined || !valid()) return;
    const opened = this.api.workspace.textDocuments.find(doc => !doc.isClosed && doc.uri.toString() === uri.toString());
    if (!opened?.isDirty && sourceDigest(text) !== digest) return;
    const doc = opened ?? await this.api.workspace.openTextDocument(uri);
    if (valid() && !doc.isClosed && this.digest(doc) === digest) return doc;
  }

  async classSource(key: string, selected?: string): Promise<ClassSource> {
    const ctx = this.context, snapshot = this.session.status().snapshot, views = this.views;
    const graph = this.state.classes;
    if (!ctx || !snapshot || !views || !graph || graph.classKey !== key || snapshot.macros?.active ||
        !this.valid(snapshot, ctx) || this.state.phase !== "ready" || this.digest(ctx.doc) !== this.digests?.[ctx.path])
      throw new SummaryError("unsafe");
    const names = new Map<string, string>();
    const files = new Set<string>();
    for (const node of graph.nodes) {
      if (selected && node.id !== selected) continue;
      const symbol = views.destinations.get(node.id)?.symbol;
      if (!symbol?.classInfo) throw new SummaryError("unsafe");
      names.set(node.id, symbol.qualified);
      files.add(symbol.path);
    }
    if (!names.size) throw new SummaryError("unsafe");
    const valid = this.validateFiles(ctx, files);
    if (!await valid()) throw new SummaryError("unsafe");
    return { graph, names, files: [...files], valid };
  }

  graphSource(view: GraphView, generation: number): GraphSource {
    const ctx = this.context, snapshot = this.session.status().snapshot, views = this.views;
    const graph = this.state[view];
    if (!ctx || !snapshot || !views || !graph?.nodes.length || generation !== this.state.generation ||
        snapshot.macros?.active || !this.valid(snapshot, ctx) || this.state.phase !== "ready" ||
        this.digest(ctx.doc) !== this.digests?.[ctx.path]) throw new SummaryError("unsafe");
    const files = new Set([ctx.path]);
    for (const node of graph.nodes) {
      if (node.kind === "root") continue;
      const path = node.kind === "folder" ? [...views.index.files.keys()].find(p => p.startsWith(node.hint + "/")) :
        views.destinations.get(node.id)?.path;
      if (!path) throw new SummaryError("unsafe");
      files.add(path);
    }
    return { graph, valid: this.validateFiles(ctx, files) };
  }

  // Recheck the captured files after navigation, even when this index was disposed.
  private validateFiles(ctx: Context, files: Set<string>) {
    const live = () => this.api.workspace.isTrusted && !this.api.env.remoteName;
    const digests = new Map([...files].map(path => [path, this.digests?.[path]]));
    return async () => {
      if (!live()) return false;
      const { root, exclude, nestedRoots } = this.settings(ctx);
      const rules = this.api.workspace.getConfiguration("codeReader").get<string[]>("ai.excludeGlobs", []);
      for (const path of files) {
        if (!live()) return false;
        await checkProject(root, join(root, path), rules);
        const uri = this.api.Uri.file(join(root, path));
        if (this.api.workspace.getWorkspaceFolder(uri)?.uri.toString() !== ctx.folder.uri.toString()) return false;
        const doc = this.api.workspace.textDocuments.find(d => !d.isClosed && d.uri.toString() === uri.toString());
        if (doc && (doc.isDirty || this.digest(doc) !== digests.get(path))) return false;
        const content = await readProjectFile(root, path, exclude, nestedRoots);
        if (content === undefined || sourceDigest(content) !== digests.get(path)) return false;
      }
      return live();
    };
  }

  /** Explicit, separately confirmed command. Ordinary summaries cannot call
   * this path and the webview never supplies a path or a source range. */
  async aiContext(getEngine: () => Promise<Engine>): Promise<ContextBundle> {
    const ctx = this.context, snapshot = this.session.status().snapshot, views = this.views;
    if (!ctx || !snapshot || snapshot.macros?.active || !views || this.state.phase !== "ready" ||
        this.digest(ctx.doc) !== this.digests?.[ctx.path]) throw new SummaryError("emptyContext");
    const current = views.index.at(ctx.path, this.session.position?.offset ?? 0);
    if (!current || !current.definition) throw new SummaryError("emptyContext");
    const epoch = this.epoch;
    const typeRevision = this.typeRevision;
    const live = () => this.typeRevision === typeRevision && this.valid(snapshot, ctx) && views === this.views && this.epoch === epoch && this.state.phase === "ready" &&
      views.index.at(ctx.path, this.session.position?.offset ?? 0)?.id === current.id;
    const { symbols, unknown } = contextCandidates(views.index, views, current);
    const excerpts: ContextExcerpt[] = [];
    const paths = new Set<string>();
    const eligible = async (path: string) => {
      const file = join(ctx.root, path);
      const rules = this.api.workspace.getConfiguration("codeReader").get<string[]>("ai.excludeGlobs", []);
      await checkProject(ctx.root, file, rules);
      const doc = await this.document(ctx, path, live);
      if (!doc || doc.isDirty || !live()) throw new SummaryError("unsafe");
      return doc;
    };
    for (const s of symbols) {
      if (!live()) throw new SummaryError("unsafe");
      const doc = await eligible(s.path);
      let signature = s.signature;
      let evidence: string[];
      if (s.kind === "type") {
        // Keep only declarations. Omit inline comments, literals and values.
        if (/\/\/|\/\*|["'=#]/.test(signature)) continue;
        evidence = (s.members ?? []).filter(m => !/\/\/|\/\*|["'=#{}]/.test(m)).slice(0, 8);
      } else {
        const parsed = await createReadingDocument(await getEngine(), s.path, doc.getText(), doc.languageId, this.en);
        try {
          const fn = parsed.functionAt(s.identifierStart);
          if (!fn || fn.start > s.identifierStart || fn.end > s.end || fn.start < s.start) continue;
          const flow = parsed.build(fn.key);
          const plan = flow.functionPlan?.();
          if (!plan) continue;
          screenPlan(plan);
          signature = plan.signature;
          evidence = contextEvidence(plan, flow.semantic?.control, dependencyBudget - signature.length - 1);
        } finally { parsed.dispose(); }
      }
      excerpts.push({ kind: s.kind, name: s.qualified.slice(0, 100), signature, evidence });
      paths.add(s.path);
    }
    for (const name of unknown) excerpts.push({ kind: "unresolved", name, signature: name, evidence: [] });
    const files = [...paths];
    return { excerpts, files, valid: async () => {
      if (!live()) return false;
      for (const file of files) await eligible(file);
      return live();
    } };
  }

  private async pick(ctx: Context, views: ProjectViews, valid: () => boolean, call?: ProjectCall, symbol?: ProjectSymbol) {
    const choices: Choice[] = [];
    const ref = call ?? symbol;
    if (!ref) return;
    const doc = await this.document(ctx, ref.path, valid);
    if (!doc || !valid()) return;
    // F12 on a declared variable often points right back to that variable.
    // Use the constructor returned by call hierarchy or the indexed overloads.
    // A single F12 destination for a virtual call can be the base declaration.
    // Offer the same choices as the graph instead of silently navigating to it.
    const virtualChoices = call && views.hasVirtualChoices(call);
    if (this.serviceEnabled && !call?.construction && !virtualChoices && !(call?.indirect && views.targets(call).candidates.length)) {
      const locations = await definitions(this.api, doc, call?.calleeStart ?? symbol?.identifierStart ?? 0,
        { timeoutMs: this.timeoutMs, signal: this.query?.signal });
      if (!valid()) return;
      for (const target of locations) {
        const path = pathIn(ctx.root, target.uri);
        if (path && views.index.files.has(path)) {
          const result = await this.document(ctx, path, valid);
          if (!result || !valid() || !result.validatePosition(target.position).isEqual(target.position)) continue;
          const start = result.offsetAt(target.position);
          const match = views.index.at(path, start);
          // A cold provider may initially return the declaration. Follow it
          // only when the indexed signature has one matching implementation.
          if (match && !match.definition && match.identifierStart <= start && start < match.identifierEnd) {
            const implementation = views.index.symbols.get(views.index.canonical(match.id));
            if (implementation?.definition) {
              if (!choices.some(c => c.local?.path === implementation.path && c.local.start === implementation.identifierStart)) {
                choices.push({ label: implementation.signature, description: implementation.path + ":" + implementation.line,
                  detail: this.en ? "Declaration · unique indexed implementation" : "语言服务声明 · 索引中唯一匹配的实现",
                  local: { path: implementation.path, start: implementation.identifierStart, end: implementation.identifierStart } });
              }
              continue;
            }
          }
          if (choices.some(c => c.local?.path === path && c.local.start === start)) continue;
          choices.push({ label: match?.signature ?? (call?.name || symbol?.name || path), description: path + ":" + (target.position.line + 1),
            detail: this.en ? "Language service" : "语言服务", local: { path, start, end: start } });
        } else if (!path && outsideWorkspace(this.api, target.uri)) {
          choices.push({ label: this.en ? "External · read-only" : "工作区外 · 只读",
            description: target.uri.fsPath + ":" + (target.position.line + 1),
            detail: this.en ? "Language service · preview header" : "语言服务 · 预览外部头文件", external: target });
        }
      }
      if (locations.length && !choices.length) {
        void this.api.window.showInformationMessage(this.en ? "Definition outside the allowed scope." : "定义不在允许查看的范围内。");
        return;
      }
    }
    let uncertain = false;
    if (!choices.length) {
      const resolved = call && views.targets(call);
      const id = symbol && views.index.canonical(symbol.id);
      const candidates = resolved?.candidates ?? (symbol ? views.index.matches(symbol.qualified)
        .filter(s => s.definition && s.kind === symbol.kind && s.qualified === symbol.qualified &&
          (id === symbol.id ? s.id !== symbol.id : s.id === id)) : []);
      uncertain = !!resolved && !resolved.target;
      for (const s of candidates) {
        choices.push({ label: s.signature, description: s.path + ":" + s.line,
          detail: virtualChoices ? views.virtualLabel(s) + " · " + s.qualified :
            call && this.evidence.has(call.id) ? (this.en ? "Language service" : "语言服务") :
              (this.en ? "Static candidate" : "语法推断 · 候选"),
          local: { path: s.path, start: s.identifierStart, end: s.identifierEnd } });
      }
    }
    if (!choices.length) {
      void this.api.window.showInformationMessage(this.en ? "No definition found." : "未找到可核实的定义。");
      return;
    }
    if (choices.length === 1 && !uncertain && choices[0]?.local) return choices[0];
    return this.api.window.showQuickPick(choices, {
      placeHolder: this.en ? "Choose a definition or preview" : "请选择定义或只读预览目标", matchOnDescription: true,
    });
  }
}
