import { isAbsolute } from "node:path";
import * as vscode from "vscode";
import type { Params, ProjectState, ReadingAi, WalkAction } from "@tracer/core";
import { ProjectController } from "./projectController";
import { AiCache } from "./aiCache";
import { ArchitectureService } from "./architectureService";
import { ModuleAccess } from "./moduleAccess";
import { ReadingTasks } from "./readingTasks";
import { chooseReadingMacros } from "./macros";
import { createReadingDocument, LANGUAGES, languageById, languageForPath } from "@tracer/core/engine";
import type { FlowService } from "../flowService";
import { serve } from "../rpc";
import { currentTheme, onThemeChange } from "../theme";
import { webviewHtml, webviewOptions } from "../webview";
import { Navigation } from "./navigation";
import { CopilotSummaries } from "./copilot";
import { ElixirOutline } from "./elixir";
import { ReadingSession, stampOf, type Preferences, type Source } from "./session";

export interface ReadingTestApi {
  status(): (ReturnType<ReadingSession["status"]> & { ready: boolean; visible: boolean; htmlLoads: number; ai?: ReadingAi; project?: ProjectState }) | undefined;
  project(request: Params<"readingProject">): Promise<boolean>;
  reveal(request: Params<"revealNode">): Promise<boolean>;
  pin(value: boolean): void;
  action(action: WalkAction): boolean;
  page(request: Params<"readingPage">): boolean;
  ai(request: Params<"readingAi">): boolean;
  hover(doc: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined;
}

function preferences(): Preferences {
  const config = vscode.workspace.getConfiguration("codeReader");
  const language = config.get<string>("language", "zh-CN");
  const speed = config.get<number>("walkthrough.speed", 1);
  return {
    language: language === "en" || (language === "auto" && !vscode.env.language.startsWith("zh")) ? "en" : "zh-CN",
    reducedMotion: config.get<string>("reducedMotion") === "on" || undefined,
    speed: [0.5, 1, 1.5, 2].includes(speed) ? speed : 1,
    autoPlay: vscode.workspace.isTrusted && config.get<boolean>("walkthrough.autoPlay", false),
    panelHover: config.get<boolean>("hover.panelEnabled", true),
  };
}

function eligible(editor: vscode.TextEditor | undefined): editor is vscode.TextEditor {
  if (!editor || editor.document.isClosed || !["file", "untitled"].includes(editor.document.uri.scheme)) return false;
  const group = vscode.window.tabGroups.all.find(g => g.viewColumn === editor.viewColumn);
  if (group?.activeTab?.input instanceof vscode.TabInputTextDiff) return false;
  const { languageId, fileName } = editor.document;
  if (languageId === "plaintext") return false;
  return !!(languageById(languageId) ?? languageForPath(fileName));
}

function sourceOf(doc: vscode.TextDocument, offset: number): Source {
  const version = doc.version;
  const language = doc.languageId;
  return {
    uri: doc.uri.toString(), language, version, offset,
    path: vscode.workspace.getWorkspaceFolder(doc.uri)
      ? vscode.workspace.asRelativePath(doc.uri, false).split("\\").join("/")
      : doc.uri.path.split("/").at(-1) || "source",
    read: () => {
      if (doc.isClosed || doc.version !== version || doc.languageId !== language) throw new Error("Document changed");
      const text = doc.getText();
      if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new RangeError("Source too large");
      return text;
    },
  };
}

const input = (editor: vscode.TextEditor) => sourceOf(editor.document, editor.document.offsetAt(editor.selection.active));

/** The only lifetime that owns cursor listeners is the lifetime of the reading panel. */
export class ReadingController implements vscode.Disposable, ReadingTestApi {
  private panel?: vscode.WebviewPanel;
  private session?: ReadingSession;
  private summaries?: CopilotSummaries;
  private projects?: ProjectController;
  private editor?: vscode.TextEditor;
  private previousColumn?: vscode.ViewColumn;
  private lastActive?: vscode.TextEditor;
  private ready = false;
  private htmlLoads = 0;
  private readonly navigation = new Navigation();
  private readonly cache?: AiCache;
  private readonly architecture?: ArchitectureService;
  private readonly tasks: ReadingTasks;
  private readonly modules: ModuleAccess;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly service: Pick<FlowService, "getEngine">,
    private readonly output: vscode.OutputChannel,
  ) {
    this.modules = new ModuleAccess(vscode, context.globalState, context.secrets);
    this.tasks = new ReadingTasks(vscode, context.languageModelAccessInformation);
    // Desktop VS Code may expose the local profile as vscode-userdata:.
    const storage = context.globalStorageUri;
    if (storage && (storage.scheme === "file" || storage.scheme === "vscode-userdata") &&
        !storage.authority && isAbsolute(storage.fsPath) && !/^[/\\]{2}/.test(storage.fsPath)) {
      this.cache = new AiCache(() => vscode.workspace.getConfiguration("codeReader")
        .inspect<string>("ai.cacheDirectory")?.globalValue?.trim() || storage.fsPath);
      this.architecture = new ArchitectureService(vscode, context.extensionPath, this.cache,
        () => this.editor?.viewColumn ?? this.previousColumn ?? vscode.ViewColumn.One, context.languageModelAccessInformation);
    }
  }

  status() {
    if (!this.session) return undefined;
    return { ...this.session.status(), ai: this.summaries?.status(), project: this.projects?.status(),
      visible: !!this.panel?.visible, ready: this.ready, htmlLoads: this.htmlLoads };
  }

  private pending?: { editor: vscode.TextEditor; range: vscode.Selection };
  async select() {
    const editor = vscode.window.activeTextEditor;
    if (!eligible(editor) || editor.selection.isEmpty || this.session?.locked) {
      void vscode.window.showInformationMessage(preferences().language === "en" ?
        "Unlock the reader and select statements within one function." : "请解锁跟随，在同一函数中选择语句。");
      return;
    }
    this.pending = { editor, range: editor.selection };
    await this.start();
    if (this.ready && this.panel?.visible) this.consumeSelection();
  }
  private consumeSelection() {
    const value = this.pending;
    this.pending = undefined;
    if (!value || !eligible(value.editor) || !value.editor.selection.isEqual(value.range)) return false;
    const doc = value.editor.document;
    this.editor = value.editor;
    this.session?.readSelection(input(value.editor), { start: doc.offsetAt(value.range.start), end: doc.offsetAt(value.range.end) });
    return true;
  }
  action(action: WalkAction) {
    const snapshot = this.session?.status().snapshot;
    return !!(snapshot && this.session?.walk({ ...stampOf(snapshot), action }));
  }
  returnToFunction() {
    const editor = this.editor;
    if (!eligible(editor)) return;
    this.session?.fullFunction(input(editor));
  }
  async choose() {
    const snap = this.session?.status().snapshot;
    if (!snap?.walk?.choices.length) return;
    const pick = await vscode.window.showQuickPick(snap.walk.choices, { placeHolder: snap.walk.explanation });
    if (pick && this.session?.status().snapshot?.walk === snap.walk) {
      this.session.walk({ ...stampOf(snap), action: { type: "choose", edgeId: pick.edgeId } });
    }
  }
  page(request: Params<"readingPage">) { return this.session?.page(request) ?? false; }
  ai(request: Params<"readingAi">) { return this.summaries?.action(request) ?? false; }
  async project(request: Params<"readingProject">) { return this.projects?.action(request) ?? false; }
  hover(doc: vscode.TextDocument, position: vscode.Position) {
    const current = this.session?.position;
    if (!current || doc.isClosed || current.uri !== doc.uri.toString() || current.version !== doc.version ||
        current.language !== doc.languageId || !this.panel?.visible) return;
    const text = (doc.languageId === "elixir" ? undefined : this.projects?.hover(doc, position)) ??
      this.session?.summary(doc.offsetAt(position));
    const hint = this.summaries?.editorHint(doc.offsetAt(position));
    const content = [text, hint].filter(Boolean).join("\n\n");
    if (content) return new vscode.Hover(new vscode.MarkdownString().appendText(content));
  }

  async start() {
    const active = vscode.window.activeTextEditor;
    if (this.panel) {
      this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Beside, true);
      if (this.panel.visible && this.ready) this.follow(active);
      return;
    }
    this.editor = eligible(active) ? active : vscode.window.visibleTextEditors.find(eligible);
    this.previousColumn = this.editor?.viewColumn;
    this.lastActive = this.editor;
    const panel = vscode.window.createWebviewPanel(
      "codeReader.reading", preferences().language === "en" ? "Code Reader" : "代码阅读", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { ...webviewOptions(this.context.extensionUri), retainContextWhenHidden: true },
    );
    this.panel = panel;
    this.ready = false;
    this.htmlLoads = 0;
    let visible = panel.visible;
    const decoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor("editor.findMatchHighlightBackground"),
      border: "1px solid", borderColor: new vscode.ThemeColor("focusBorder"),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    let decorated: vscode.TextEditor | undefined;
    let activeWalk = false;
    const update = () => {
      const { snapshot, busy } = session.status();
      const walk = panel.visible && !busy && snapshot?.walk;
      if (activeWalk !== !!walk) {
        activeWalk = !!walk;
        void vscode.commands.executeCommand("setContext", "codeReader.walkthroughActive", activeWalk);
      }
      const editor = this.editor;
      const span = session.showStep && walk && snapshot?.sources.find(s => s.nodeId === walk.nodeId)?.spans.find(s => s.spanIndex === walk.spanIndex);
      if (decorated && (!span || decorated !== editor)) {
        decorated.setDecorations(decoration, []);
        decorated = undefined;
      }
      if (!editor || !span || editor.document.version !== snapshot?.documentVersion ||
          editor.document.uri.toString() !== session.position?.uri) return;
      const range = new vscode.Range(editor.document.positionAt(span.start), editor.document.positionAt(span.end));
      editor.setDecorations(decoration, [range]);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      decorated = editor;
    };
    const session: ReadingSession = new ReadingSession(
      async s => createReadingDocument(await this.service.getEngine(), s.path, s.read(), s.language, preferences().language === "en"),
      event => {
        if (event.type === "readingSnapshot") {
          event.ai = summaries.attach(event);
          event.project = projects.attach(event);
          summaries.restoreClasses(event.project.classes);
          event.ai = summaries.status();
        }
        if (event.type === "readingState" && event.busy) summaries.detach();
        server.emit(event);
        if (event.type !== "focusChanged") update();
      }, this.context.extensionMode === vscode.ExtensionMode.Test, preferences(),
      (source, en, update) => new ElixirOutline(vscode, source, en, update),
    );
    this.session = session;
    const column = () => this.editor?.viewColumn ?? this.previousColumn ?? vscode.ViewColumn.One;
    const summaries: CopilotSummaries = new CopilotSummaries(vscode, session, event => server.emit(event), this.tasks,
      { secrets: this.context.secrets, cache: this.cache,
        architecture: this.architecture, modules: this.modules,
        graph: (view, generation) => projects.graphSource(view, generation),
        context: () => projects.aiContext(() => this.service.getEngine()),
        classes: (key, selected) => projects.classSource(key, selected) });
    this.summaries = summaries;
    const projects: ProjectController = new ProjectController(vscode, this.context.extensionPath, session,
      event => {
        server.emit(event);
        if (event.type === "readingProject" && event.project.phase === "ready") summaries.restoreClasses(event.project.classes);
      }, column,
      () => summaries.invalidateContext());
    this.projects = projects;
    const server = serve(panel.webview, {
      init: async () => ({ mode: "reading", ...currentTheme() }),
      readingReady: async () => {
        this.ready = true;
        if (panel.visible && !this.consumeSelection()) this.resume();
        return null;
      },
      pinReading: async request => {
        if (!session.accepts(request)) return false;
        this.pin(request.pinned);
        return true;
      },
      walk: async request => session.walk(request),
      walkSpeed: async request => session.speed(request),
      readingGuide: async request => session.guide(request),
      readingPage: async request => session.page(request),
      readingAi: async request => summaries.action(request),
      readingMacros: request => chooseReadingMacros(vscode, session, request),
      readingProject: request => projects.action(request),
      revealNode: request => this.reveal(request),
      readingFrame: async frame => { session.receiveFrame(frame); return null; },
    }, message => this.output.appendLine("[reading] " + message));

    let hoverProvider: vscode.Disposable | undefined;
    const registerHover = () => {
      hoverProvider?.dispose();
      if (vscode.workspace.getConfiguration("codeReader").get<boolean>("hover.editorEnabled", false)) {
        hoverProvider = vscode.languages.registerHoverProvider([...LANGUAGES.map(l => l.id), "typescriptreact", "javascriptreact"], {
          provideHover: (doc, pos) => this.hover(doc, pos),
        });
      }
    };
    registerHover();
    const listeners = [
      server, summaries, projects, session, decoration, { dispose: () => hoverProvider?.dispose() },
      vscode.workspace.onDidChangeWorkspaceFolders(() => { summaries.reset(); projects.reset(); session.refreshElixir(); }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => { summaries.reset(); projects.reset(); session.refreshElixir(); }),
      vscode.workspace.onDidSaveTextDocument(doc => {
        if (doc.uri.path.endsWith("/.gitignore")) { summaries.reset(); session.refreshElixir(); }
      }),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (["codeReader.calls", "codeReader.index", "files.associations"].some(k => e.affectsConfiguration(k))) {
          projects.reset();
          session.refreshElixir();
        }
        if (["ai.mode", "ai.excludeGlobs", "ai.cacheDirectory", "index.excludeGlobs"].some(k => e.affectsConfiguration("codeReader." + k))) {
          summaries.reset();
          summaries.restoreClasses(projects.status().classes);
        }
        else if (e.affectsConfiguration("codeReader.ai.skipConfirmation")) summaries.confirmationChanged();
        if (!["language", "reducedMotion", "walkthrough", "hover"].some(k => e.affectsConfiguration("codeReader." + k))) return;
        registerHover();
        const options = preferences();
        panel.title = options.language === "en" ? "Code Reader" : "代码阅读";
        session.configure(options);
      }),
      onThemeChange(t => server.emit({ kind: "event", type: "theme", ...t })),
      vscode.window.onDidChangeActiveTextEditor(editor => this.follow(editor)),
      vscode.window.onDidChangeTextEditorSelection(event => {
        const editor = event.textEditor;
        if (editor !== vscode.window.activeTextEditor || !eligible(editor)) return;
        const { document, selection } = editor;
        const user = event.kind === vscode.TextEditorSelectionChangeKind.Keyboard ||
          event.kind === vscode.TextEditorSelectionChangeKind.Mouse;
        if (this.navigation.consume(document.uri.toString(), document.offsetAt(selection.start),
          document.offsetAt(selection.end), user)) return;
        if (user) session.pauseForCursor();
        this.follow(editor);
      }),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        const previous = session.position;
        if (!contentChanges.length || !previous || document.uri.toString() !== previous.uri) return;
        this.navigation.cancel();
        const editor = this.editor;
        const offset = editor?.document === document && !session.locked
          ? document.offsetAt(editor.selection.active) : previous.offset;
        session.move(sourceOf(document, offset), "edit");
      }),
      vscode.workspace.onDidCloseTextDocument(doc => {
        if (session.position?.uri !== doc.uri.toString()) return;
        this.navigation.cancel();
        this.editor = undefined;
        projects.dispose();
        session.clear(preferences().language === "en" ? "Document closed. Open a source file to continue." : "文档已关闭。请打开源文件继续阅读。");
      }),
      vscode.workspace.onDidOpenTextDocument(doc => {
        // A VS Code language-mode change closes and reopens the same URI.
        const editor = vscode.window.activeTextEditor;
        if (editor?.document === doc) this.follow(editor);
      }),
      panel.onDidChangeViewState(() => {
        if (visible === panel.visible) return;
        visible = panel.visible;
        this.navigation.cancel();
        void vscode.commands.executeCommand("setContext", "codeReader.panelVisible", visible);
        if (!visible) { summaries.detach(); projects.dispose(); session.hide(); update(); }
        else if (this.ready) this.resume();
      }),
    ];
    const access = this.context.languageModelAccessInformation;
    if (access?.onDidChange) listeners.push(access.onDidChange(() => summaries.accessChanged(access)));
    panel.onDidDispose(() => {
      for (const item of listeners) item.dispose();
      if (this.panel !== panel) return;
      this.navigation.cancel();
      this.panel = this.summaries = this.projects = this.session = this.editor = this.lastActive = undefined;
      this.previousColumn = this.pending = undefined;
      void vscode.commands.executeCommand("setContext", "codeReader.walkthroughActive", false);
      void vscode.commands.executeCommand("setContext", "codeReader.panelVisible", false);
      this.ready = false;
      void vscode.commands.executeCommand("setContext", "codeReader.readingOpen", false);
    });
    void vscode.commands.executeCommand("setContext", "codeReader.panelVisible", visible);
    void vscode.commands.executeCommand("setContext", "codeReader.readingOpen", true);
    try {
      const html = await webviewHtml(panel.webview, this.context.extensionUri);
      if (this.panel !== panel) return;
      this.htmlLoads++;
      panel.webview.html = html;
    } catch {
      panel.dispose();
      void vscode.window.showErrorMessage("代码阅读面板加载失败，请检查扩展资源。");
    }
  }

  private resume() {
    const active = vscode.window.activeTextEditor;
    if (eligible(active)) {
      this.lastActive = active;
      if (!this.session?.locked) {
        this.editor = active;
        this.previousColumn = active.viewColumn;
      }
    }
    const editor = this.editor;
    this.session?.resume(eligible(editor) ? input(editor) : undefined);
  }

  private follow(editor?: vscode.TextEditor) {
    if (!eligible(editor)) {
      if (editor) this.session?.pauseForCursor();
      return;
    }
    if (this.lastActive && this.lastActive !== editor) this.session?.pauseForCursor();
    this.lastActive = editor;
    if (!this.panel?.visible) return;
    if (this.session?.locked && this.session.position?.uri !== editor.document.uri.toString()) return;
    this.editor = editor;
    this.previousColumn = editor.viewColumn;
    if (this.ready) {
      this.session?.move(input(editor));
      this.projects?.followType();
    }
  }

  pin(value: boolean) {
    this.session?.pin(value);
    if (!value) this.follow(vscode.window.activeTextEditor ?? this.lastActive);
  }

  async reveal(request: Params<"revealNode">) {
    const session = this.session;
    const ai = this.summaries?.status();
    const range = session?.reveal(request, ai?.visible && ai.mode !== "off" ? ai.outline : undefined);
    const source = session?.position;
    let editor = this.editor;
    if (!range || !session || !source || !editor || !this.panel?.visible) return false;
    const doc = editor.document;
    if (doc.isClosed || doc.uri.toString() !== source.uri || doc.languageId !== source.language ||
        doc.version !== request.documentVersion) return false;
    if (!vscode.window.visibleTextEditors.includes(editor)) {
      if (!session.locked || this.previousColumn === this.panel.viewColumn) return false;
      // Only an already open and pinned document may be brought back from another tab.
      editor = await vscode.window.showTextDocument(doc, { viewColumn: this.previousColumn, preserveFocus: true });
      if (!session.accepts(request) || doc.version !== request.documentVersion || editor.document !== doc) return false;
      this.editor = this.lastActive = editor;
    }
    const start = doc.positionAt(range.start);
    const end = doc.positionAt(range.end);
    if (doc.offsetAt(start) !== range.start || doc.offsetAt(end) !== range.end) return false;
    // Set the active end at the start of the half-open interval so a later focus event hits the same statement.
    const selection = new vscode.Selection(end, start);
    this.navigation.cancel();
    if (!editor.selection.isEqual(selection)) {
      this.navigation.arm(source.uri, range.start, range.end);
      editor.selection = selection;
    }
    editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    // Apply exactly once, including when VS Code has no selection change to report.
    session.move(sourceOf(doc, range.start), "reveal");
    return true;
  }

  closePanel() { this.panel?.dispose(); }
  dispose() {
    this.closePanel();
    this.tasks.dispose();
    this.architecture?.dispose();
  }
}
