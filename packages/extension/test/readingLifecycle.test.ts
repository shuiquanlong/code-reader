import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { hostEvent } from "@tracer/core";
import { createReadingDocument, Engine } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { ReadingController } from "../src/reading/controller";
import { AiCache } from "../src/reading/aiCache";
import { ReadingSession, stampOf } from "../src/reading/session";

// Real controller, protocol, C++ syntax trees, animation, indexing, and AI job
// lifecycle. The VS Code UI boundary and model are in-memory test doubles.
const api = vi.hoisted(() => ({} as Record<string, unknown>));
vi.mock("vscode", () => api);
vi.mock("../src/webview", () => ({ webviewOptions: () => ({}), webviewHtml: async () => "<main></main>" }));

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
const round = (n: number) => Math.round(1000 * n) / 1000;
const p95 = (times: number[]) => round([...times].sort((a, b) => a - b)[Math.ceil(times.length * .95) - 1]!);
async function wait(until: () => boolean) {
  const deadline = performance.now() + 6_000;
  while (!until()) {
    if (performance.now() >= deadline) throw new Error("Reader did not settle");
    await sleep(2);
  }
}

async function bundledWorker() {
  const extension = await mkdtemp(join(tmpdir(), "reader-lifecycle-"));
  await build({
    entryPoints: [fileURLToPath(new URL("../src/reading/indexWorker.ts", import.meta.url))],
    outfile: join(extension, "dist/indexWorker.js"), platform: "node", format: "cjs", bundle: true,
    target: "node18", minify: true, define: { "import.meta.url": "__tracerImportMetaUrl" },
    banner: { js: "var __tracerImportMetaUrl = require('url').pathToFileURL(__filename).href;" },
  });
  await mkdir(join(extension, "dist/grammars"));
  for (const file of ["tree-sitter.wasm", "tree-sitter-cpp.wasm", "tree-sitter-c.wasm"]) {
    await writeFile(join(extension, "dist/grammars", file), await nodeWasm(file));
  }
  return extension;
}

function panelFixture(extensionPath: string, cache?: string, empty = false) {
  const root = fileURLToPath(new URL("../../../samples/reader/cpp", import.meta.url));
  const fileName = join(root, "handle.cpp");
  const text = readFileSync(fileName, "utf8");
  const uri = { fsPath: fileName, scheme: "file", path: "/handle.cpp", toString: () => fileName };
  const doc = { uri, isClosed: false, isDirty: false, version: 1, fileName, languageId: "cpp",
    getText: () => text, offsetAt: (n: number) => n, positionAt: (n: number) => n };
  const folder = { uri: { scheme: "file", fsPath: root, toString: () => root }, name: "reader" };
  const listeners = new Set<object>();
  const subscribe = () => {
    const key = {};
    listeners.add(key);
    return { dispose: () => listeners.delete(key) };
  };
  let decorations = 0;
  let painted = 0;
  const editor = { document: doc, viewColumn: 1, selection: { active: text.indexOf("if (!p.valid") },
    revealRange: () => {}, setDecorations: (_type: unknown, ranges: unknown[]) => { if (ranges.length) painted++; } };
  let close!: () => void;
  let receive!: (message: unknown) => Promise<void>;
  let move!: (event: unknown) => void;
  let hover!: (doc: unknown, offset: number) => unknown;
  const panel = {
    visible: true, viewColumn: 2, onDidChangeViewState: subscribe,
    onDidDispose: (listener: () => void) => { close = listener; },
    dispose: () => close(),
    webview: {
      onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return subscribe(); },
      postMessage: async () => true,
    },
  };

  let requests = 0;
  const inputs: string[] = [], approvals: string[] = [];
  const progress: string[] = [];
  let cancelNotification: (() => void) | undefined;
  const opened: string[] = [];
  const answers: (string | Promise<string>)[] = [];
  let unblock!: () => void;
  const pending = new Promise<void>(resolve => { unblock = resolve; });
  const sources = new Set<object>();
  class Cancellation {
    private events = new Set<() => void>();
    constructor() { sources.add(this); }
    token = { isCancellationRequested: false, onCancellationRequested: (listener: () => void) => {
      this.events.add(listener);
      return { dispose: () => this.events.delete(listener) };
    } };
    cancel() { this.token.isCancellationRequested = true; for (const fire of this.events) fire(); }
    dispose() { this.events.clear(); sources.delete(this); }
  }
  const model = {
    id: "fixture", name: "Simulated", vendor: "copilot", family: "fixture", version: "1", maxInputTokens: 8192,
    countTokens: async () => 200,
    sendRequest: async ([message]: string[]) => {
      const count = ++requests;
      inputs.push(message!);
      const payload = JSON.parse(message!.slice(message!.lastIndexOf('\n{\n "scope"')));
      if (payload.scope === "architecture" || payload.scope === "mainFlow" || answers.length) {
        const answer = answers.shift();
        return { text: (async function* () { yield await (answer ?? "{}"); })() };
      }
      const items = payload.targets.map(({ target }: { target: string }) => ({ target, brief: "检查输入" }));
      return { text: (async function* () {
        if (count > 1) await pending;
        yield JSON.stringify({ items, function: { brief: "接收输入", usage: "传入报文", steps: "校验并处理", returns: "是否成功" } });
      })() };
    },
  };
  const settings: Record<string, unknown> = { "ai.mode": "manual", "hover.editorEnabled": true };
  Object.assign(api, {
    ProgressLocation: { Notification: 15 },
    window: {
      withProgress: (_options: unknown, work: (p: unknown, token: unknown) => Promise<void>) => work({
        report: (event: { message: string }) => progress.push(event.message),
      }, { onCancellationRequested: (cancel: () => void) => {
        cancelNotification = cancel;
        return { dispose: () => { if (cancelNotification === cancel) cancelNotification = undefined; } };
      } }),
      activeTextEditor: empty ? undefined : editor, visibleTextEditors: empty ? [] : [editor], tabGroups: { all: [] },
      showWorkspaceFolderPick: async () => folder,
      createWebviewPanel: () => panel, createTextEditorDecorationType: () => {
        decorations++;
        return { dispose: () => { decorations--; } };
      },
      onDidChangeActiveColorTheme: subscribe, onDidChangeActiveTextEditor: subscribe,
      showQuickPick: async (items: { model?: unknown }[]) => items.find(item => item.model === model) ?? items.at(-1),
      showTextDocument: async (target: { uri?: { fsPath: string }; fsPath: string }) => {
        opened.push(target.uri?.fsPath ?? target.fsPath);
      },
      onDidChangeTextEditorSelection: (listener: typeof move) => { move = listener; return subscribe(); },
      showWarningMessage: async (_text: string, options: { detail: string }, accept: string) => {
        approvals.push(options.detail);
        return accept;
      },
      showInformationMessage: async (_text: string, _detail: object, accept: string) => accept,
      showErrorMessage: vi.fn(),
    },
    workspace: {
      isTrusted: true, workspaceFolders: [folder], textDocuments: empty ? [] : [doc],
      getWorkspaceFolder: () => folder, asRelativePath: () => "handle.cpp",
      openTextDocument: async (uri: { fsPath: string }) => ({ uri, getText: () => readFileSync(uri.fsPath, "utf8"), positionAt: (n: number) => n }),
      onDidChangeWorkspaceFolders: subscribe, onDidGrantWorkspaceTrust: subscribe, onDidSaveTextDocument: subscribe,
      onDidChangeConfiguration: subscribe, onDidChangeTextDocument: subscribe,
      onDidCloseTextDocument: subscribe, onDidOpenTextDocument: subscribe,
      createFileSystemWatcher: () => ({ ...subscribe(), onDidCreate: subscribe, onDidDelete: subscribe, onDidChange: subscribe }),
      getConfiguration: () => ({ get: (key: string, fallback: unknown) => settings[key] ?? fallback, inspect: () => ({}) }),
    },
    languages: { registerHoverProvider: (_languages: string[], provider: { provideHover: typeof hover }) => {
      hover = provider.provideHover;
      return subscribe();
    } },
    Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath, toString: () => fsPath }) },
    env: {}, ViewColumn: { Beside: 2 }, ExtensionMode: { Test: 3 }, DecorationRangeBehavior: { ClosedClosed: 0 },
    TextEditorSelectionChangeKind: { Mouse: 2 }, TextEditorRevealType: { InCenterIfOutsideViewport: 1 },
    RelativePattern: vi.fn(), ThemeColor: vi.fn(), TabInputTextDiff: vi.fn(), Range: vi.fn(), Hover: vi.fn(),
    MarkdownString: class { appendText(text: string) { return text; } },
    Disposable: { from: (...items: { dispose(): void }[]) => ({ dispose: () => items.forEach(it => it.dispose()) }) },
    commands: { executeCommand: async () => undefined }, lm: { selectChatModels: async () => [model] },
    LanguageModelChatMessage: { User: (s: string) => s }, CancellationTokenSource: Cancellation,
  });
  const prefs = new Map<string, unknown>();
  const ctx = { extensionPath, extensionMode: 3, globalState: {
    get: (key: string) => prefs.get(key), update: async (key: string, value: unknown) => { prefs.set(key, value); },
  }, languageModelAccessInformation: { onDidChange: subscribe },
    globalStorageUri: cache ? { scheme: empty ? "vscode-userdata" : "file", fsPath: cache } : undefined };
  const reader = new ReadingController(ctx as unknown as vscode.ExtensionContext,
    { getEngine: async () => engine }, { appendLine: () => {} } as unknown as vscode.OutputChannel);
  return {
    reader, listeners, sources, unblock, inputs, answers, approvals, settings, root, opened, model, doc,
    progress, cancelNotification: () => cancelNotification?.(),
    ready: () => receive({ kind: "request", id: 1, method: "readingReady", params: {} }),
    cursor: () => { editor.selection.active = text.indexOf("save(msg)"); move({ textEditor: editor, kind: 2 }); },
    changeFunction: () => { editor.selection.active = text.indexOf("return handler"); move({ textEditor: editor, kind: 2 }); },
    originalFunction: () => { editor.selection.active = text.indexOf("if (!p.valid"); move({ textEditor: editor, kind: 2 }); },
    hover: () => hover(doc, text.indexOf("handle(const")),
    get decorations() { return decorations; }, get painted() { return painted; }, get requests() { return requests; },
  };
}

it.each(["workspace", "choose", "trust", "remote"] as const)("blocks scanning before workspace setup: %s", async reason => {
  const storage = await mkdtemp(join(tmpdir(), "architecture-target-"));
  const f = panelFixture(storage, storage, true);
  const workspace = api.workspace as typeof vscode.workspace;
  const folder = workspace.workspaceFolders![0]!;
  if (reason === "workspace") Object.assign(workspace, { workspaceFolders: undefined });
  if (reason === "trust") Object.assign(workspace, { isTrusted: false });
  if (reason === "remote") Object.assign(api, { env: { remoteName: "ssh-remote" } });
  if (reason === "choose") Object.assign(workspace, { workspaceFolders: [
    { name: "other", uri: { ...folder.uri, fsPath: storage, toString: () => storage } }, folder,
  ] });
  try {
    await f.reader.start();
    await f.ready();
    const s = f.reader.status()!.snapshot!;
    const stamp = { ...stampOf(s), viewKey: s.viewKey };
    const state = () => f.reader.status()?.ai?.architecture;
    expect(state()?.blocked).toBe(reason);
    expect(state()?.root).toBeUndefined();
    expect(f.reader.ai({ ...stamp, action: "architecture" })).toBe(false);
    if (reason === "choose") {
      expect(f.reader.ai({ ...stamp, action: "architectureSetup" })).toBe(true);
      await wait(() => state()?.root === "reader" && state()?.phase === "idle");
      expect(state()?.blocked).toBeUndefined();
    }
    expect(f.inputs).toHaveLength(0);
  } finally { f.reader.dispose(); }
});

it("scans the workspace on demand, persists a validated report, and keeps it across errors and cancellation", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-cache-"));
  const cache = new AiCache(() => storage);
  const open = async (empty = false) => {
    const f = panelFixture(extension, storage, empty);
    await f.reader.start();
    await f.ready();
    await wait(() => !!f.reader.status()?.ai?.architecture && f.reader.status()?.ai?.architecture?.phase !== "loading");
    const s = f.reader.status()!.snapshot!;
    const scan = () => f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action: "architecture" });
    const report = () => f.reader.status()?.ai?.architecture?.report;
    return { ...f, scan, report, s };
  };
  const graph = { title: "校验与保存", summary: "检查报文后保存", nodes: [
    { id: "first", target: "t0", title: "校验报文", detail: "检查输入" },
    { id: "second", target: "t1", title: "保存报文", detail: "持久化有效报文" },
  ], edges: [{ from: "first", to: "second", label: "通过" }] };
  const good = JSON.stringify({ architecture: graph, mainFlow: { ...graph, title: "从接收到保存" }, flows: [graph, { ...graph, title: "写入流程" }] });
  const f = await open(true);
  try {
    expect(f.s.documentVersion).toBe(0);
    expect(f.reader.status()?.ai?.architecture?.root).toBe("reader");
    const stamp = { ...stampOf(f.s), viewKey: f.s.viewKey };
    expect(f.reader.ai({ ...stamp, action: "architecture", revision: stamp.revision + 1 })).toBe(false);
    expect(f.reader.ai({ ...stamp, action: "generate" })).toBe(false);
    f.settings["ai.excludeGlobs"] = ["store.cpp"];
    f.answers.push(good);
    expect(f.inputs).toHaveLength(0);
    expect(f.scan()).toBe(true);
    await wait(() => !!f.report() || f.reader.status()?.ai?.architecture?.phase === "error");
    expect(f.reader.status()?.ai?.architecture?.message).toBeUndefined();
    expect(f.report()?.diagrams.map(d => d.title)).toEqual(["校验与保存", "校验与保存", "写入流程"]);
    expect(f.report()?.mainFlow?.title).toBe("从接收到保存");
    expect(f.report()?.files).toBe(3);
    expect(f.approvals).toHaveLength(1);
    expect(f.inputs[0]).toContain('"architecture"');
    expect(f.inputs[0]).not.toContain(f.root);
    expect(f.inputs[0]).not.toContain("store.cpp");
    const path = await cache.document(f.root, "zh-CN");
    const md = await readFile(path, "utf8");
    expect(md.match(/flowchart TD/g)).toHaveLength(4);
    expect(md).toContain("全局主流程 · 从接收到保存");
    expect(md).toContain('N0 -->|"通过"| N1');
    expect(md).toContain("写入流程");
    expect(f.reader.ai({ ...stamp, action: "architectureDoc" })).toBe(true);
    await wait(() => f.opened.length === 1);
    expect(f.opened[0]).toBe(path);
    const prior = f.report();
    f.settings["ai.architectureRetries"] = 0;
    f.answers.push(good.replace('"t1"', '"t9999"'));
    expect(f.scan()).toBe(true);
    await wait(() => f.reader.status()?.ai?.architecture?.phase === "error");
    expect(f.report()).toEqual(prior);
    expect(await readFile(path, "utf8")).toEqual(md);
    expect(f.scan()).toBe(true);
    expect(f.reader.ai({ ...stampOf(f.s), viewKey: f.s.viewKey, action: "architectureCancel" })).toBe(true);
    expect(f.report()).toEqual(prior);
    expect(f.inputs).toHaveLength(2);
    f.reader.dispose();
    const next = await open();
    try {
      expect(next.report()).toEqual(prior);
      expect(next.inputs).toHaveLength(0);
      expect(next.reader.status()?.ai?.authorized).toBe(false);
      const stamp = { ...stampOf(next.s), viewKey: next.s.viewKey };
      const node = next.report()!.diagrams[0]!.graph.nodes[0]!;
      const source = { ...stamp, action: "architectureSource" as const, nodeId: node.id };
      expect(next.reader.ai(source)).toBe(true);
      await wait(() => next.opened.length === 1);
      expect(next.opened[0]).toBe(join(f.root, node.detail!.split(":")[0]!));
      expect(next.reader.ai({ ...stamp, action: "architectureDoc" })).toBe(true);
      await wait(() => next.opened.length === 2);
      expect(next.opened[1]).toBe(path);
      next.settings["ai.excludeGlobs"] = ["*.cpp"];
      next.reader.ai(source);
      await wait(() => next.reader.status()?.ai?.architecture?.phase === "error");
      expect(next.opened).toHaveLength(2);
      next.settings["ai.excludeGlobs"] = [];
      next.answers.push(good.replace("校验与保存", "更新架构"));
      expect(next.scan()).toBe(true);
      await wait(() => next.report()?.diagrams[0]?.title === "更新架构" || next.reader.status()?.ai?.architecture?.phase === "error");
      expect(next.report()?.diagrams[0]?.title).toBe("更新架构");
      expect(await readFile(path, "utf8")).toContain("更新架构");
      next.reader.ai(source);
      await wait(() => next.reader.status()?.ai?.architecture?.phase === "error");
      expect(next.opened).toHaveLength(2);
      next.reader.ai({ ...stamp, action: "cache" });
      await wait(() => !next.report() && !existsSync(path));
      expect(next.reader.status()?.ai?.architecture?.root).toBe("reader");
      await expect(readFile(path, "utf8")).rejects.toThrow();
    } finally { next.reader.dispose(); }
  } finally { f.reader.dispose(); }
}, 30_000);

it("upgrades an older report with just one automatic main flow request and keeps prior diagrams on error", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-upgrade-"));
  const cache = new AiCache(() => storage);
  const f = panelFixture(extension, storage, true);
  const graph = { title: "读取配置", summary: "读取并校验", nodes: [
    { id: "a", target: "t0", title: "读取", detail: "解析配置" },
    { id: "b", target: "t1", title: "校验", detail: "检查输入" },
  ], edges: [{ from: "a", to: "b" }] };
  const state = () => f.reader.status()?.ai?.architecture;
  const open = async () => {
    await f.reader.start();
    await f.ready();
    await wait(() => !!state() && state()?.phase !== "loading");
  };
  const act = (action: "architectureMain" | "architecture") => {
    const s = f.reader.status()!.snapshot!;
    return f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action });
  };
  try {
    await open();
    expect(state()?.report).toBeUndefined();
    f.answers.push(JSON.stringify({ architecture: graph, flows: [graph], mainFlow: graph }));
    expect(act("architecture")).toBe(true);
    await wait(() => !!state()?.report);
    const previous = state()?.report;
    const saved = await cache.read(f.root, "architecture-zh-CN.json") as Record<string, unknown>;
    f.reader.closePanel();
    await cache.write(f.root, "architecture-zh-CN.json", { ...saved, mainFlow: undefined }, "legacy");
    const legacy = panelFixture(extension, storage, true);
    const ui = () => legacy.reader.status()?.ai;
    try {
      await legacy.reader.start();
      await legacy.ready();
      await wait(() => !!ui()?.architecture?.report);
      const snapshot = legacy.reader.status()!.snapshot!;
      const send = (action: "visit" | "moduleAuto" | "architectureMain" | "architectureSource", nodeId?: string) =>
        legacy.reader.ai({ ...stampOf(snapshot), viewKey: snapshot.viewKey, action, nodeId,
          module: action === "visit" || action === "moduleAuto" ? "architecture" : undefined });
      expect(ui()?.architecture?.report?.mainFlow).toBeUndefined();
      send("visit");
      expect(legacy.requests).toBe(0);
      send("moduleAuto");
      await wait(() => !!ui()?.moduleAuto);
      legacy.answers.push(JSON.stringify({ mainFlow: { ...graph, title: "项目运行主线" } }));
      send("visit");
      send("visit");
      await wait(() => !!ui()?.architecture?.report?.mainFlow);
      const added = ui()?.architecture?.report;
      expect(added?.diagrams).toEqual(previous?.diagrams);
      expect(added?.mainFlow?.title).toBe("项目运行主线");
      expect(legacy.inputs[0]).toContain('"scope": "mainFlow"');
      expect(legacy.approvals).toHaveLength(1);
      send("visit");
      expect(legacy.requests).toBe(1);
      const source = added!.mainFlow!.graph.nodes[0]!;
      expect(send("architectureSource", source.id)).toBe(true);
      await wait(() => legacy.opened.length === 1);
      expect(legacy.opened[0]).toBe(join(legacy.root, source.detail!.split(":")[0]!));
      const file = await cache.document(legacy.root, "zh-CN");
      const md = await readFile(file, "utf8");
      expect(md).toContain("全局主流程 · 项目运行主线");
      expect(md).toContain("业务流程 1");
      legacy.settings["ai.architectureRetries"] = 0;
      legacy.answers.push(JSON.stringify({ mainFlow: { ...graph, edges: [] } }));
      expect(send("architectureMain")).toBe(true);
      await wait(() => ui()?.architecture?.phase === "error");
      expect(ui()?.architecture?.report).toEqual(added);
      expect(await readFile(file, "utf8")).toBe(md);
    } finally { legacy.reader.dispose(); }
  } finally { f.reader.dispose(); }
}, 30_000);

it("builds a directory, expands on demand, saves each flow, retries only missing items and previews code at level three", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-tiers-"));
  const cache = new AiCache(() => storage);
  const f = panelFixture(extension, storage, true);
  const state = () => f.reader.status()?.ai?.architecture;
  const items = () => state()?.report?.catalog?.items;
  const act = (action: "architecture" | "architectureBatch" | "architectureFlow" | "architectureDrill" | "architectureDoc", nodeId?: string) => {
    const s = f.reader.status()!.snapshot!;
    return f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action, nodeId });
  };
  const graph = { title: "服务", summary: "处理请求", nodes: [{ id: "a", target: "t0", title: "处理", detail: "处理请求" }], edges: [] };
  const catalog = ["读取", "校验", "写入", "响应"].map((title, i) => ({ title, summary: "运行流程", targets: ["t" + i] }));
  const detail = JSON.stringify({ title: "读取数据", summary: "启动读取", steps: [
    { target: "t0", title: "进入", detail: "读取报文", input: "报文", output: "结果" },
  ] });
  const settled = () => wait(() => ["idle", "error"].includes(state()?.phase ?? ""));
  try {
    await f.reader.start();
    await f.ready();
    await wait(() => !!state() && state()?.phase !== "loading");
    f.answers.push(JSON.stringify({ architecture: graph, flows: [graph], catalog }));
    expect(act("architecture")).toBe(true);
    await settled();
    expect(state()?.message).toBeUndefined();
    expect(items()?.map(i => i.title)).toEqual(catalog.map(i => i.title));
    expect(f.requests).toBe(1);
    expect(act("architectureFlow", "bad-id")).toBe(false);
    expect(act("architectureDrill", "bad-step")).toBe(false);
    const first = items()![0]!;
    f.answers.push(detail);
    expect(act("architectureFlow", first.id)).toBe(true);
    await settled();
    expect(state()?.message).toBeUndefined();
    expect(f.requests).toBe(2);
    expect(f.inputs[1]).toContain('"scope": "flowDetail"');
    expect(f.inputs[1]).not.toContain("return false;");
    const event = items()![0]!.detail!.events[0]!;
    const doc = await cache.document(f.root, "zh-CN", first.id);
    const original = readFileSync(doc, "utf8");
    expect(original).toContain("sequenceDiagram");
    expect(original).toContain("flowchart TD");
    expect(readFileSync(await cache.document(f.root, "zh-CN"), "utf8")).toContain("flow-" + first.id + ".md");
    expect(act("architectureDoc", first.id)).toBe(true);
    await wait(() => f.opened.includes(doc));
    const before = f.approvals.length;
    f.settings["ai.architectureRetries"] = 0;
    f.answers.push("{}", detail, detail);
    expect(act("architectureBatch")).toBe(true);
    await settled();
    expect(state()?.phase).toBe("error");
    expect(f.requests).toBe(5);
    expect(f.approvals).toHaveLength(before + 1);
    const missing = items()!.filter(i => !i.detail);
    expect(missing).toHaveLength(1);
    expect(state()?.failedFlows).toEqual([missing[0]!.id]);
    expect(state()?.message).toContain(missing[0]!.title);
    f.answers.push(detail);
    expect(act("architectureBatch")).toBe(true);
    await settled();
    expect(f.requests).toBe(6);
    expect(f.inputs.at(-1)).toContain('"title": "' + missing[0]!.title + '"');
    expect(items()?.every(i => i.detail)).toBe(true);
    expect(act("architectureBatch")).toBe(false);
    expect(readFileSync(doc, "utf8")).toEqual(original);
    expect(act("architectureDrill", event.node)).toBe(true);
    f.answers.push(detail);
    await settled();
    expect(state()?.message).toBeUndefined();
    expect(f.inputs.at(-1)).toContain('"scope": "flowStep"');
    expect(f.approvals.at(-1)).toContain("函数片段");
    expect(f.approvals.at(-1)).toMatch(/return |\{\\n/);
    expect(items()![0]!.drills[0]!.node).toBe(event.node);
    const expanded = readFileSync(doc, "utf8");
    expect(expanded.match(/sequenceDiagram/g)).toHaveLength(2);
    f.answers.push("{}");
    expect(act("architectureFlow", first.id)).toBe(true);
    await settled();
    expect(state()?.phase).toBe("error");
    expect(readFileSync(doc, "utf8")).toEqual(expanded);
    const saved = items();
    f.reader.closePanel();
    const reopened = panelFixture(extension, storage, true);
    try {
      await reopened.reader.start(); await reopened.ready();
      await wait(() => !!reopened.reader.status()?.ai?.architecture?.report);
      expect(reopened.reader.status()?.ai?.architecture?.report?.catalog?.items).toEqual(saved);
      expect(reopened.requests).toBe(0);
    } finally { reopened.reader.dispose(); }
  } finally { f.reader.dispose(); }
}, 45_000);

it("saves verified messages, repairs only links automatically and preserves an older graph during refresh", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-links-"));
  const f = panelFixture(extension, storage, true);
  const state = () => f.reader.status()?.ai?.architecture;
  const item = () => state()?.report?.catalog?.items[0];
  const act = (action: "architectureMain" | "architectureFlow" | "architectureBatch", nodeId?: string) => {
    const s = f.reader.status()!.snapshot!;
    return f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action, nodeId });
  };
  const settle = () => wait(() => ["idle", "error"].includes(state()?.phase ?? ""));
  try {
    await f.reader.start(); await f.ready(); await wait(() => state()?.phase === "idle");
    f.answers.push(JSON.stringify({ catalog: [{ title: "入口", summary: "读取", targets: ["t0"] }] }));
    act("architectureMain"); await settle();
    const steps = ["开始", "读取", "返回"].map((title,i) => ({ title, target: "t0", detail: "已经校验的解释", next: i ? undefined : [3] }));
    const bad = JSON.stringify({ title: "处理", summary: "读取", steps });
    const fixed = JSON.stringify({ edges: [{ from: 1, to: 2 }, { from: 2, to: 3 }] });
    let release!: (value: string) => void;
    f.answers.push(bad, new Promise<string>(r => { release = r; }), fixed);
    act("architectureFlow", item()!.id);
    await wait(() => f.requests === 3);
    expect(state()?.retries).toEqual([{ id: item()!.id, attempt: 0, limit: 2, links: true }]);
    const saved = item()!.detail!;
    expect(saved.events).toHaveLength(3);
    expect(saved.linksPending).toBe(true);
    expect(saved.graph.edges).toHaveLength(0);
    const doc = await new AiCache(() => storage).document(f.root, "zh-CN", item()!.id);
    expect(readFileSync(doc, "utf8")).not.toContain("flowchart TD");
    release(JSON.stringify({ edges: [{ from: 1, to: 9 }] }));
    await wait(() => state()?.retries?.[0]?.attempt === 1);
    expect(state()?.failedFlows).toBeUndefined();
    await settle();
    expect(state()?.phase).toBe("idle");
    expect(f.approvals).toHaveLength(2);
    expect(f.requests).toBe(4);
    expect(f.inputs.filter(input => input.includes('"scope": "flowDetail"'))).toHaveLength(1);
    expect(f.inputs.at(-1)).toContain("Previous reply failed validation");
    expect(f.inputs.at(-1)).toContain('"scope": "flowLinks"');
    expect(f.inputs.at(-1)).not.toContain("已经校验的解释");
    expect(f.inputs.at(-1)).not.toContain('"targets"');
    expect(item()!.detail!.events).toEqual(saved.events);
    expect(item()!.detail!.linksPending).toBeUndefined();
    expect(item()!.detail!.graph.edges).toHaveLength(2);
    expect(readFileSync(doc, "utf8")).toContain("flowchart TD");
    expect(act("architectureBatch")).toBe(false);
    const original = item()!.detail;
    f.answers.push(bad, "{}", "{}", "{}");
    act("architectureFlow", item()!.id); await settle();
    expect(state()?.phase).toBe("error");
    expect(f.requests).toBe(8);
    expect(f.inputs.slice(5).every(i => i.includes('"scope": "flowLinks"'))).toBe(true);
    expect(item()!.detail).toEqual(original);
    expect(act("architectureBatch")).toBe(false);
    const node = original!.events[0]!.node;
    f.answers.push(bad, fixed);
    const s = f.reader.status()!.snapshot!;
    expect(f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action: "architectureDrill", nodeId: node })).toBe(true);
    await settle();
    expect(f.approvals).toHaveLength(4);
    expect(f.inputs.at(-2)).toContain('"scope": "flowStep"');
    expect(f.inputs.at(-1)).toContain('"scope": "flowLinks"');
    expect(f.inputs.at(-1)).not.toContain("return false;");
    expect(item()!.drills[0]!.scene.graph.edges).toHaveLength(2);
    expect(item()!.detail).toEqual(original);
  } finally { f.reader.dispose(); }
}, 30_000);

it("saves independent sections across errors, fills just the gap and merges out-of-order flow replies", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-split-"));
  const f = panelFixture(extension, storage, true);
  const state = () => f.reader.status()?.ai?.architecture;
  const items = () => state()?.report?.catalog?.items;
  const act = (action: "architectureMain" | "architectureFill" | "architectureBatch" | "architectureRefresh" | "architectureCancel") => {
    const s = f.reader.status()!.snapshot!;
    return f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action });
  };
  const graph = { title: "模块", summary: "处理输入", nodes: [{ id: "a", target: "t0", title: "入口", detail: "处理" }] };
  const flow = JSON.stringify({ flows: [{ ...graph, title: "主业务" }] });
  const catalog = ["启动", "接收", "持久化"].map((title, i) => ({ title, summary: "入口", targets: ["t" + i] }));
  const reply = (title: string) => JSON.stringify({ title, summary: "完成", steps: [{ target: "t0", title, detail: "处理输入" }] });
  try {
    await f.reader.start(); await f.ready();
    await wait(() => state()?.phase === "idle");
    f.answers.push(JSON.stringify({ catalog }));
    expect(act("architectureMain")).toBe(true);
    await wait(() => state()?.phase === "idle");
    expect(f.requests).toBe(1);
    expect(f.inputs[0]).not.toContain('"flows":');
    expect(state()?.report?.hasArchitecture).toBe(false);
    expect(state()?.report?.diagrams).toHaveLength(0);
    const original = items();
    f.settings["ai.architectureRetries"] = 0;
    f.answers.push('{"architecture":', flow);
    expect(act("architectureFill")).toBe(true);
    await wait(() => state()?.phase === "error");
    expect(state()?.message).toContain("架构图");
    expect(state()?.message).toContain("JSON");
    expect(f.requests).toBe(3);
    expect(f.approvals).toHaveLength(2);
    expect(items()).toEqual(original);
    expect(state()?.report?.diagrams[0]?.title).toBe("主业务");
    const businessKey = state()?.report?.business?.key;
    delete f.settings["ai.architectureRetries"];
    f.answers.push('{"architecture":', JSON.stringify({ architecture: graph }));
    expect(act("architectureFill")).toBe(true);
    await wait(() => state()?.phase === "idle");
    expect(f.requests).toBe(5);
    expect(f.inputs.slice(3).every(i => i.includes('"scope": "architecture"'))).toBe(true);
    expect(state()?.report?.business?.key).toBe(businessKey);
    expect(state()?.report?.diagrams.map(d => d.title)).toEqual(["模块", "主业务"]);
    expect(act("architectureFill")).toBe(false);
    let release!: (value: string) => void;
    f.answers.push(new Promise<string>(r => { release = r; }), reply("先完成"), reply("随后完成"));
    expect(act("architectureBatch")).toBe(true);
    await wait(() => items()?.filter(i => i.detail).length === 2);
    expect(f.approvals).toHaveLength(4);
    expect(state()?.phase).toBe("generating");
    const prior = items()!.filter(i => i.detail);
    const pending = items()!.find(i => !i.detail)!;
    f.answers.push(reply("较慢完成"));
    release("{}");
    await wait(() => state()?.phase === "idle");
    expect(f.inputs.at(-1)).toContain('"title": "' + pending.title + '"');
    expect(items()!.filter(i => i.id !== pending.id)).toEqual(prior);
    expect(f.requests).toBe(9);
    expect(f.approvals).toHaveLength(4);
    expect(items()!.map(i => i.detail!.title).sort()).toEqual(["先完成", "随后完成", "较慢完成"].sort());
    const saved = items();
    let releaseLate!: (value: string) => void;
    const late = new Promise<string>(r => { releaseLate = r; });
    f.answers.push(late, late, reply("不会发送"));
    expect(act("architectureRefresh")).toBe(true);
    await wait(() => f.requests === 11);
    expect(state()?.activeFlows).toHaveLength(2);
    expect(act("architectureCancel")).toBe(true);
    releaseLate(reply("过期"));
    await wait(() => state()?.phase === "idle");
    expect(f.requests).toBe(11);
    expect(items()).toEqual(saved);
    const cache = new AiCache(() => storage);
    const doc = readFileSync(await cache.document(f.root, "zh-CN"), "utf8");
    expect(doc).toContain("主流程目录");
    expect(doc).toContain("主业务");
    expect(doc).toContain("模块");
  } finally { f.reader.dispose(); }
}, 40_000);

it("resumes pending links from disk on an automatic visit without starting untouched or complete flows", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-resume-"));
  const f = panelFixture(extension, storage, true);
  const graph = { title: "模块", summary: "输入", edges: [], nodes: [{ id: "a", target: "t0", title: "入口", detail: "处理" }] };
  const catalog = ["启动", "接收", "退出"].map((title, i) => ({ title, summary: "入口", targets: ["t" + i] }));
  const steps = ["开始", "返回"].map(title => ({ title, target: "t0", detail: "步骤说明" }));
  const valid = JSON.stringify({ title: "运行", summary: "处理", steps });
  const state = () => f.reader.status()?.ai?.architecture;
  const items = () => state()?.report?.catalog?.items;
  try {
    f.settings["ai.architectureRetries"] = 0;
    await f.reader.start(); await f.ready(); await wait(() => state()?.phase === "idle");
    const s = f.reader.status()!.snapshot!;
    const stamp = { ...stampOf(s), viewKey: s.viewKey };
    f.answers.push(JSON.stringify({ architecture: graph, flows: [graph], catalog }), valid,
      JSON.stringify({ title: "接收", summary: "处理", steps, edges: [{ from: "bad", to: 2 }] }));
    expect(f.reader.ai({ ...stamp, action: "architecture" })).toBe(true);
    await wait(() => state()?.phase === "idle");
    expect(f.reader.ai({ ...stamp, action: "architectureFlow", nodeId: items()![0]!.id })).toBe(true);
    await wait(() => state()?.phase === "idle");
    expect(f.reader.ai({ ...stamp, action: "architectureFlow", nodeId: items()![1]!.id })).toBe(true);
    await wait(() => state()?.phase === "error");
    expect(items()![1]!.detail!.linksPending).toBe(true);
    expect(f.requests).toBe(3);
    const before = items()!;
    f.reader.closePanel();
    const opened = panelFixture(extension, storage, true);
    const ui = () => opened.reader.status()?.ai;
    const current = () => ui()?.architecture?.report?.catalog?.items;
    try {
      await opened.reader.start(); await opened.ready(); await wait(() => !!current());
      const view = opened.reader.status()!.snapshot!;
      const entry = { ...stampOf(view), viewKey: view.viewKey };
      opened.reader.ai({ ...entry, action: "moduleAuto", module: "architecture" });
      await wait(() => !!ui()?.moduleAuto);
      opened.answers.push(JSON.stringify({ edges: [{ from: 1, to: 2 }] }));
      opened.reader.ai({ ...entry, action: "visit", module: "architecture" });
      await wait(() => !!current()?.[1]?.detail?.graph.edges.length && ui()?.architecture?.phase === "idle");
      expect(opened.requests).toBe(1);
      expect(opened.inputs[0]).toContain('"scope": "flowLinks"');
      expect(opened.inputs[0]).not.toContain("步骤说明");
      expect(current()![0]).toEqual(before[0]);
      expect(current()![1]!.detail!.events).toEqual(before[1]!.detail!.events);
      expect(current()![2]!.detail).toBeUndefined();
      opened.reader.ai({ ...entry, action: "visit", module: "architecture" });
      expect(opened.requests).toBe(1);
      const fixed = current()![1];
      opened.answers.push(valid);
      expect(opened.reader.ai({ ...entry, action: "architectureRefresh", nodeId: before[0]!.id })).toBe(true);
      await wait(() => ui()?.architecture?.phase === "idle");
      expect(opened.requests).toBe(2);
      expect(current()![1]).toEqual(fixed);
      expect(current()![2]!.detail).toBeUndefined();
    } finally { opened.reader.dispose(); }
  } finally { f.reader.dispose(); }
}, 30_000);

it("retries provider timeouts, cancels backoff, and stops immediately on rate limits and revoked access", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-retries-"));
  const f = panelFixture(extension, storage, true);
  const state = () => f.reader.status()?.ai?.architecture;
  const act = (action: "architectureMain" | "architectureCancel") => {
    const s = f.reader.status()!.snapshot!;
    return f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action });
  };
  try {
    await f.reader.start(); await f.ready(); await wait(() => state()?.phase === "idle");
    let reject!: (error: Error) => void;
    const fail = async (reason: string, count: number) => {
      f.answers.push(new Promise<string>((_, r) => { reject = r; }));
      expect(act("architectureMain")).toBe(true);
      await wait(() => f.requests === count);
      reject(new Error(reason));
    };
    await fail("Gateway timed out 504", 1);
    f.answers.push(JSON.stringify({ catalog: [{ title: "启动", summary: "启动配置", targets: ["t0"] }] }));
    await wait(() => state()?.phase === "idle");
    expect(f.requests).toBe(2);
    expect(f.approvals).toHaveLength(1);
    const saved = state()?.report?.catalog;
    expect(saved).toBeDefined();
    f.answers.push("{}");
    expect(act("architectureMain")).toBe(true);
    await wait(() => state()?.retries?.[0]?.attempt === 1);
    expect(act("architectureCancel")).toBe(true);
    await wait(() => f.sources.size === 0);
    await sleep(460);
    expect(f.requests).toBe(3);
    for (const [i, error] of ["429 rate limit", "401 unauthorized"].entries()) {
      await fail(error, 4 + i);
      await wait(() => state()?.phase === "error");
      expect(f.requests).toBe(4 + i);
      expect(state()?.report?.catalog).toEqual(saved);
    }
  } finally { f.reader.dispose(); }
}, 30_000);

it.each(["onDemand", "all"])("honors %s automatic main flow scope and prioritizes a selected pending flow", async policy => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-auto-"));
  const f = panelFixture(extension, storage, true);
  const state = () => f.reader.status()?.ai;
  const items = () => state()?.architecture?.report?.catalog?.items;
  const act = (action: "moduleAuto" | "visit" | "architectureVisit", nodeId?: string) => {
    const s = f.reader.status()!.snapshot!;
    return f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action, nodeId, module: nodeId ? undefined : "architecture" });
  };
  const graph = { title: "组件", summary: "处理请求", nodes: [{ id: "a", target: "t0", title: "处理", detail: "处理请求" }], edges: [] };
  const catalog = ["采集", "上报", "退出"].map((title, i) => ({ title, summary: "入口与结果", targets: ["t" + i] }));
  const detail = JSON.stringify({ title: "采集数据", summary: "接收数据", steps: [{ target: "t0", title: "采集", detail: "接收数据" }] });
  try {
    if (policy === "all") {
      f.settings["ai.mainFlowGeneration"] = policy;
      f.settings["ai.mainFlowConcurrency"] = 1;
    }
    await f.reader.start();
    await f.ready();
    await wait(() => state()?.architecture?.phase === "idle");
    act("moduleAuto");
    await wait(() => !!state()?.moduleAuto);
    let release!: (s: string) => void;
    f.answers.push(JSON.stringify({ architecture: graph, flows: [graph], catalog }), new Promise<string>(r => { release = r; }), detail, detail);
    act("visit");
    await wait(() => !!items());
    if (policy === "onDemand") {
      await wait(() => state()?.architecture?.phase === "idle");
      expect(f.requests).toBe(1);
      expect(act("architectureVisit", items()![2]!.id)).toBe(true);
    }
    await wait(() => f.requests === 2);
    if (policy === "all") expect(act("architectureVisit", items()![2]!.id)).toBe(true);
    release(detail);
    await wait(() => state()?.architecture?.phase === "idle");
    expect(f.approvals).toHaveLength(1);
    expect(f.requests).toBe(policy === "all" ? 4 : 2);
    expect(items()!.map(i => !!i.detail)).toEqual(policy === "all" ? [true, true, true] : [false, false, true]);
    expect(f.inputs[policy === "all" ? 2 : 1]).toContain('"title": "退出"');
    act("visit");
    expect(f.requests).toBe(policy === "all" ? 4 : 2);
  } finally { f.reader.dispose(); }
}, 30_000);

it("keeps one architecture request through navigation, panel recreation and an hour of waiting", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "architecture-background-"));
  const f = panelFixture(extension, storage);
  const state = () => f.reader.status()?.ai?.architecture;
  const open = async () => {
    await f.reader.start();
    await f.ready();
    await wait(() => !!state() && state()?.phase !== "loading");
  };
  const act = (action: "architecture" | "architectureCancel" | "cancel") => {
    const s = f.reader.status()!.snapshot!;
    return f.reader.ai({ ...stampOf(s), viewKey: s.viewKey, action });
  };
  const graph = { title: "任务", summary: "检查输入", nodes: [
    { id: "a", target: "t0", title: "检查", detail: "检查报文" },
  ], edges: [] };
  const reply = JSON.stringify({ architecture: graph, mainFlow: graph, flows: [graph] });
  let release!: (answer: string) => void;
  f.answers.push(new Promise<string>(resolve => { release = resolve; }));
  try {
    await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(act("architecture")).toBe(true);
    expect(act("architecture")).toBe(false);
    await wait(() => f.requests === 1);
    const startedAt = state()?.startedAt;
    expect(state()).toMatchObject({ phase: "generating", timeoutMinutes: 0, startedAt: expect.any(Number) });
    const before = f.reader.status()!.snapshot!.viewKey;
    f.cursor();
    f.changeFunction();
    await vi.advanceTimersByTimeAsync(450);
    await wait(() => !!f.reader.status()?.snapshot && f.reader.status()!.snapshot!.viewKey !== before);
    expect(state()?.startedAt).toBe(startedAt);
    expect(act("cancel")).toBe(true); // Cancelling a function job never cancels the folder job.
    expect(state()?.phase).toBe("generating");
    f.reader.closePanel();
    expect(f.reader.status()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_600_000);
    vi.useRealTimers();
    await open();
    expect(state()).toMatchObject({ phase: "generating", startedAt });
    expect(act("architecture")).toBe(false);
    f.reader.closePanel();
    release(reply);
    await wait(() => f.sources.size === 0);
    expect(f.listeners.size).toBe(0);
    await open();
    expect(state()?.report?.diagrams).toHaveLength(2);
    expect(state()?.report?.mainFlow?.title).toBe(graph.title);
    expect(f.requests).toBe(1);
    const key = state()?.report?.key;
    f.settings["ai.architectureTimeoutMinutes"] = 3;
    f.answers.push(new Promise<string>(resolve => { release = resolve; }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(act("architecture")).toBe(true);
    await wait(() => f.requests === 2);
    expect(state()?.timeoutMinutes).toBe(3);
    await vi.advanceTimersByTimeAsync(179_000);
    expect(state()?.phase).toBe("generating");
    await vi.advanceTimersByTimeAsync(1_000);
    await wait(() => state()?.phase === "error");
    expect(state()?.message).toContain("3 分钟");
    expect(state()?.report?.key).toBe(key);
    release(reply);
    vi.useRealTimers();
    f.answers.push(new Promise<string>(resolve => { release = resolve; }));
    expect(act("architecture")).toBe(true);
    await wait(() => f.requests === 3);
    expect(act("architectureCancel")).toBe(true);
    release(reply);
    await wait(() => f.sources.size === 0);
    expect(state()?.phase).toBe("idle");
    expect(state()?.report?.key).toBe(key);
    expect(f.requests).toBe(3);
    expect(f.progress).toContain("正在后台等待 AI 生成");
    f.answers.push(new Promise<string>(resolve => { release = resolve; }));
    expect(act("architecture")).toBe(true);
    await wait(() => f.requests === 4);
    f.reader.closePanel();
    f.cancelNotification();
    release(reply);
    await wait(() => f.sources.size === 0);
    await open();
    expect(state()?.report?.key).toBe(key);
    expect(f.requests).toBe(4);
  } finally {
    vi.useRealTimers();
    release(reply);
    f.reader.dispose();
  }
}, 20_000);

it("fills missing analyses only and binds the automatic switch to the project and chosen model", async () => {
  const storage = await mkdtemp(join(tmpdir(), "modules-"));
  const f = panelFixture(storage, storage);
  const { reader } = f;
  const ui = () => reader.status()?.ai;
  const open = async () => {
    await reader.start();
    await f.ready();
    await wait(() => !!reader.status()?.snapshot?.diagram);
  };
  const act = (action: "visit" | "moduleAuto" | "analyze" | "refreshAnalysis" | "generate" | "stopAnalysis") => {
    const s = reader.status()!.snapshot!;
    return reader.ai({ ...stampOf(s), viewKey: s.viewKey, action, module: action === "generate" ? undefined : "flow" });
  };
  const outline = JSON.stringify({ nodes: [{ id: "first", title: "输入校验", target: "t0" }], edges: [] });
  try {
    await open();
    expect(ui()?.moduleAuto).toBe(false);
    act("visit");
    await new Promise(r => setTimeout(r, 30));
    expect(f.requests).toBe(0);
    act("generate");
    await wait(() => !!ui()?.items.length && !ui()?.functionJob);
    f.answers.push(outline);
    act("analyze");
    await wait(() => !!ui()?.outline);
    expect(f.requests).toBe(2);
    expect(f.inputs[1]).toContain('"scope": "outline"');
    act("moduleAuto");
    await wait(() => !!ui()?.moduleAuto);
    const approvals = f.approvals.length;
    reader.closePanel();
    await open();
    expect(ui()?.moduleAuto).toBe(true);
    act("visit");
    await wait(() => !!ui()?.outline && !!ui()?.items.length);
    expect(f.requests).toBe(2);
    const first = reader.status()!.snapshot!.viewKey;
    f.changeFunction();
    await wait(() => !!ui() && reader.status()?.snapshot?.viewKey !== first);
    f.doc.isDirty = true;
    act("visit");
    await new Promise(r => setTimeout(r, 20));
    expect(f.requests).toBe(2);
    f.doc.isDirty = false;
    let reply!: (answer: string) => void;
    f.answers.push(new Promise<string>(resolve => { reply = resolve; }), outline);
    act("visit");
    act("visit");
    await wait(() => f.requests === 3);
    expect(ui()?.functionJob?.kind).toBe("combined");
    const input = f.inputs[2]!;
    const payload = JSON.parse(input.slice(input.lastIndexOf('\n{\n "scope"')));
    reader.closePanel();
    reply(JSON.stringify({ items: payload.targets.map(({ target }: { target: string }) => ({ target, brief: "调用处理" })),
      function: { brief: "转发", usage: "传入报文", steps: "转交处理", returns: "返回结果" } }));
    await wait(() => f.requests === 4 && f.sources.size === 0);
    await open();
    await wait(() => !!ui()?.outline && !!ui()?.items.length);
    expect(f.approvals).toHaveLength(approvals);
    expect(f.requests).toBe(4);
    act("moduleAuto");
    await wait(() => !ui()?.moduleAuto);
    expect(f.requests).toBe(4);
  } finally { reader.dispose(); }
});

it("restores both graph analyses and refuses to switch automatic providers", async () => {
  const extension = await bundledWorker();
  const storage = await mkdtemp(join(tmpdir(), "graph-jobs-"));
  const f = panelFixture(extension, storage);
  const { reader } = f;
  const ui = () => reader.status()?.ai;
  const open = async () => {
    await reader.start();
    await f.ready();
    await wait(() => !!reader.status()?.snapshot?.diagram);
    const s = reader.status()!.snapshot!;
    expect(await reader.project({ ...stampOf(s), viewKey: s.viewKey, view: "calls", action: "start" })).toBe(true);
  };
  const act = (module: "calls" | "map" | "flow", action: "moduleAuto" | "visit" | "refreshAnalysis") => {
    const s = reader.status()!.snapshot!;
    return reader.ai({ ...stampOf(s), viewKey: s.viewKey, action, module, generation: reader.status()?.project?.generation });
  };
  try {
    await open();
    act("calls", "visit");
    await wait(() => ui()?.callsAnalysis?.loading === false);
    expect(f.requests).toBe(0);
    act("calls", "moduleAuto");
    await wait(() => !!ui()?.moduleAuto);
    f.answers.push(JSON.stringify({ summary: "接收报文", first: "入口", second: "持久化" }),
      JSON.stringify({ summary: "工程结构", first: "存储模块", second: "依赖报文声明" }));
    act("calls", "visit");
    act("calls", "visit");
    await wait(() => !!ui()?.callsAnalysis?.text);
    act("map", "visit");
    await wait(() => !!ui()?.mapAnalysis?.text);
    expect(ui()?.callsAnalysis?.text).toContain("上游调用");
    expect(ui()?.mapAnalysis?.text).toContain("目录职责");
    expect(f.inputs.join(" ")).not.toContain(f.root);
    expect(f.requests).toBe(2);
    expect(f.approvals).toHaveLength(1);
    reader.closePanel();
    await open();
    act("map", "visit");
    act("calls", "visit");
    await wait(() => !!ui()?.mapAnalysis?.text && !!ui()?.callsAnalysis?.text);
    expect(f.requests).toBe(2);
    f.model.version = "changed";
    act("flow", "visit");
    await wait(() => ui()?.phase === "error");
    expect(ui()?.message).toContain("未找到所选模型");
    expect(f.requests).toBe(2);
  } finally { reader.dispose(); }
}, 20_000);

it("isolates concurrent function summaries and outlines, then restores both without another request", async () => {
  const storage = await mkdtemp(join(tmpdir(), "function-jobs-"));
  const f = panelFixture(storage, storage);
  const { reader } = f;
  const ui = () => reader.status()?.ai;
  const view = () => reader.status()?.snapshot?.viewKey;
  const open = async () => {
    await reader.start();
    await f.ready();
    await wait(() => !!reader.status()?.snapshot?.diagram);
  };
  const act = (action: "generate" | "outline" | "regenerate" | "cancel" | "clear") => {
    const s = reader.status()!.snapshot!;
    return reader.ai({ ...stampOf(s), viewKey: s.viewKey, action });
  };
  const hold = () => {
    let release!: (value: string) => void;
    f.answers.push(new Promise<string>(resolve => { release = resolve; }));
    return release;
  };
  const summary = (i: number, brief: string) => {
    const message = f.inputs[i]!;
    const payload = JSON.parse(message.slice(message.lastIndexOf('\n{\n "scope"')));
    return JSON.stringify({ items: payload.targets.map(({ target }: { target: string }) => ({ target, brief })),
      function: { brief, usage: "传入报文", steps: "检查并执行", returns: "是否成功" } });
  };
  const outline = (title: string) => JSON.stringify({ nodes: [{ id: "a", title, target: "t0" }], edges: [] });
  try {
    await open();
    const first = view();
    const finishA = hold();
    expect(act("generate")).toBe(true);
    await wait(() => f.requests === 1);
    expect(ui()?.functionJob).toMatchObject({ kind: "summary", timeoutMinutes: 0 });
    const start = ui()?.functionJob?.startedAt;
    f.changeFunction();
    await wait(() => !!view() && view() !== first && !!ui());
    expect(ui()?.functionJob).toBeUndefined();
    const finishB = hold();
    expect(act("outline")).toBe(true);
    await wait(() => f.requests === 2);
    expect(ui()?.functionJob?.kind).toBe("outline");
    f.originalFunction();
    await wait(() => view() === first && ui()?.functionJob?.startedAt === start);
    expect(act("generate")).toBe(false);
    reader.closePanel();
    finishB(outline("第二个函数"));
    await wait(() => f.sources.size === 1);
    await open();
    expect(ui()?.functionJob?.startedAt).toBe(start);
    expect(ui()?.outline).toBeUndefined();
    f.changeFunction();
    await wait(() => ui()?.outline?.nodes[0]?.title === "第二个函数");
    finishA(summary(0, "第一个函数"));
    await wait(() => f.sources.size === 0);
    expect(ui()?.items).toEqual([]);
    expect(ui()?.outline?.nodes[0]?.title).toBe("第二个函数");
    f.originalFunction();
    await wait(() => !!ui()?.items.length);
    expect(ui()?.items[0]?.brief).toBe("第一个函数");
    expect(ui()?.outline).toBeUndefined();
    const finishFlow = hold();
    expect(act("outline")).toBe(true);
    await wait(() => f.requests === 3);
    reader.closePanel();
    finishFlow(outline("第一条流程"));
    await wait(() => f.sources.size === 0);
    expect(f.listeners.size).toBe(0);
    await open();
    await wait(() => !!ui()?.outline && !!ui()?.items.length);
    expect(ui()?.outline?.nodes[0]?.title).toBe("第一条流程");
    expect(ui()?.items[0]?.brief).toBe("第一个函数");
    expect(ui()?.authorized).toBe(false);
    expect(f.requests).toBe(3);
    const late = hold();
    expect(act("regenerate")).toBe(true);
    await wait(() => f.requests === 4);
    reader.closePanel();
    f.cancelNotification();
    late(summary(3, "已取消"));
    await open();
    await wait(() => !!ui()?.outline && !!ui()?.items.length);
    expect(ui()?.items[0]?.brief).toBe("第一个函数");
    expect(f.requests).toBe(4);
  } finally { f.unblock(); reader.dispose(); }
}, 20_000);

it("releases controller resources for 30 open, hover, playback, index, AI, close cycles", async () => {
  const extension = await bundledWorker();
  const parse = engine.parse.bind(engine);
  let trees = 0;
  let totalTrees = 0;
  engine.parse = async (...args) => {
    const tree = await parse(...args);
    if (!tree) return tree;
    trees++;
    totalTrees++;
    const remove = tree.delete.bind(tree);
    tree.delete = () => { trees--; remove(); };
    return tree;
  };
  const times: number[] = [];
  const stop: number[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (let iteration = 0; iteration < 30; iteration++) {
      const f = panelFixture(extension);
      const { reader } = f;
      try {
        await reader.start();
        await f.ready();
        await wait(() => !!reader.status()?.snapshot);
        const snap = reader.status()!.snapshot!;
        const scope = { ...stampOf(snap), viewKey: snap.viewKey };
        expect(snap.diagram?.nodes.length).toBeGreaterThan(1);
        expect(trees).toBe(1);
        expect(f.decorations).toBe(1);
        expect(f.listeners.size).toBeGreaterThan(5);
        f.cursor();
        expect(reader.status()?.focusEvents).toBe(1);
        for (let j = 0; j < 4; j++) {
          const start = performance.now();
          const result = f.hover();
          times.push(performance.now() - start);
          expect(result).toBeTruthy();
        }
        expect(reader.action({ type: "play" })).toBe(true);
        expect(f.painted).toBeGreaterThan(0);
        expect(await reader.project({ ...scope, action: "start", view: "calls" })).toBe(true);
        const project = reader["projects"]!;
        const signal = project["query"]!.signal;
        expect(signal.aborted).toBe(false);
        expect(reader.ai({ ...scope, action: "generate" })).toBe(true);
        await wait(() => reader.status()?.ai?.phase !== "running");
        const summaries = reader["summaries"]!;
        expect(summaries.status()?.phase).toBe("done");
        expect(summaries["saved"].size).toBeGreaterThan(0);
        expect(reader.ai({ ...scope, action: "regenerate" })).toBe(true);
        await wait(() => f.requests === 2);
        expect(f.sources.size).toBe(1);
        const refresh = reader.project({ ...scope, action: "refresh", generation: project.status().generation });
        expect(signal.aborted).toBe(true);
        const worker = project["worker"];
        const exit = once(worker["active"]!.worker, "exit");
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        const started = performance.now();
        reader.dispose();
        f.unblock();
        await exit;
        expect(await refresh).toBe(false);
        await sleep(0);
        stop.push(performance.now() - started);
        expect(reader.status()).toBeUndefined();
        expect(summaries.status()).toBeUndefined();
        expect(summaries["saved"].size + summaries["grants"].size + summaries["automatic"].size).toBe(0);
        expect(worker.running).toBe(false);
        expect(worker["snapshot"]).toBeUndefined();
        expect(project["views"]).toBeUndefined();
        expect(f.decorations + f.listeners.size + f.sources.size + trees + vi.getTimerCount()).toBe(0);
      } finally { f.unblock(); reader.dispose(); }
    }
    expect(totalTrees).toBe(30);
    console.info("lifecycle", JSON.stringify({ cycles: 30, trees: totalTrees, hoverP95Ms: p95(times), closeP95Ms: p95(stop) }));
  } finally {
    vi.useRealTimers();
    engine.parse = parse;
  }
}, 90_000);

it("measures 200 host-side moves in a full 120-node projection without reparsing or layout", async () => {
  const text = ["int pick(int x) {", ...Array.from({ length: 59 }, (_, i) => "if (x == " + i + ") return " + i + ";"),
    "return -1;", "}"].join("\n");
  const source = { language: "cpp", path: "pick.cpp", uri: "pick.cpp", read: () => text, offset: 5, version: 1 };
  const session = new ReadingSession(s => createReadingDocument(engine, s.path, s.read(), s.language), hostEvent, false);
  try {
    const start = performance.now();
    session.move(source);
    await wait(() => !session.status().busy);
    const firstMs = round(performance.now() - start);
    const first = session.status();
    expect(first.snapshot?.diagram?.nodes.length).toBe(120);
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const offset = text.indexOf("return " + (i % 59) + ";");
      const before = performance.now();
      session.move({ ...source, offset });
      times.push(performance.now() - before);
    }
    expect(session.status()).toMatchObject({ parses: first.parses, layouts: first.layouts, snapshots: 1, focusEvents: 200 });
    console.info("projection", JSON.stringify({ nodes: 120, firstMs, moves: 200, hostMoveP95Ms: p95(times) }));
  } finally { session.dispose(); }
});

it("reports partial semantics and keeps the first page bounded on a 15,000-line function", async () => {
  const text = "void large() {\n" + "  emit();\n".repeat(14_998) + "}";
  const start = performance.now();
  const doc = await createReadingDocument(engine, "large.cpp", text, "cpp");
  try {
    const flow = doc.build(doc.functions[0]!.key);
    const first = flow.pages!.get(0);
    expect(flow.truncated).toBe(true);
    expect(first.page?.truncated).toBe(true);
    expect(first.page!.total).toBeLessThanOrEqual(5000);
    expect(first.diagram.nodes.length).toBeLessThanOrEqual(120);
    console.info("large", JSON.stringify({ lines: 15_000, retained: first.page!.total,
      visible: first.diagram.nodes.length, firstMs: round(performance.now() - start) }));
  } finally { doc.dispose(); }
}, 30_000);
