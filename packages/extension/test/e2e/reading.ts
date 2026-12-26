// NAV01 runs in a fresh extension host. Only mutate the fixtures copied by suite.ts.
import * as assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { previewHeader } from "../../src/reading/projectService";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import type { Params, ReadingFocus, ReadingSnapshot } from "@tracer/core";
import type { ReadingTestApi } from "../../src/reading/controller";

type Test = (name: string, body: () => Promise<void>) => Promise<void>;
type State = NonNullable<ReturnType<ReadingTestApi["status"]>>;
type Painted = State & { snapshot: ReadingSnapshot; focus: ReadingFocus; frame: Params<"readingFrame"> };

const command = (name: string) => vscode.commands.executeCommand(name);
const p95 = (numbers: number[]) => [...numbers].sort((a, b) => a - b)[Math.ceil(numbers.length * 0.95) - 1]!.toFixed(1);

async function until<T>(what: string, get: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = get();
    if (value !== undefined) return value;
    await delay(4);
  }
  throw new Error("Timed out waiting for " + what);
}

function move(editor: vscode.TextEditor, line: number) {
  const pos = new vscode.Position(line - 1, editor.document.lineAt(line - 1).firstNonWhitespaceCharacterIndex);
  editor.selection = new vscode.Selection(pos, pos);
  return pos;
}

// Match the actual painted node and subline, not just completion of the host-side operation.
function painted(api: ReadingTestApi, editor: vscode.TextEditor, pos: vscode.Position, after = -1) {
  const doc = editor.document;
  const offset = doc.offsetAt(pos);
  return until<Painted>("a matching reading frame", () => {
    const s = api.status();
    if (!s?.visible || !s.ready || s.busy || s.frames <= after) return;
    const { snapshot, focus, frame } = s;
    if (!snapshot?.diagram || !focus || !frame?.focus || snapshot.documentVersion !== doc.version) return;
    if (frame.sessionId !== snapshot.sessionId || frame.revision !== snapshot.revision ||
        frame.documentVersion !== snapshot.documentVersion || frame.viewKey !== snapshot.viewKey) return;
    if (frame.focus.nodeId !== focus.nodeId || frame.focus.spanIndex !== focus.spanIndex ||
        frame.focus.callId !== focus.callId || basename(snapshot.fileName) !== basename(doc.fileName)) return;
    const node = snapshot.sources.find(n => n.nodeId === focus.nodeId);
    const span = node?.spans.find(row => row.spanIndex === focus.spanIndex);
    if (span && span.start <= offset && offset < span.end) return { ...s, snapshot, focus, frame };
  });
}

function target({ snapshot, focus }: Painted): Params<"revealNode"> {
  const { sessionId, revision, documentVersion } = snapshot;
  return { sessionId, revision, documentVersion, ...focus };
}

async function start(api: ReadingTestApi, file: vscode.Uri, line: number) {
  const editor = await vscode.window.showTextDocument(file, { viewColumn: vscode.ViewColumn.One, preview: false });
  const pos = move(editor, line);
  await command("codeReader.startReading");
  const first = await painted(api, editor, pos);
  assert.ok(vscode.window.activeTextEditor === editor, "Opening the reader must preserve the source editor's focus");
  assert.ok(vscode.window.tabGroups.all.some(group => group.viewColumn === vscode.ViewColumn.Two));
  assert.equal(first.htmlLoads, 1);
  return { editor, first };
}

export async function runReadingTests(test: Test, reader: vscode.Uri, api: ReadingTestApi): Promise<void> {
  const cpp = vscode.Uri.joinPath(reader, "cpp", "handle.cpp");
  const c = vscode.Uri.joinPath(reader, "c", "scan.c");
  const check = (title: string, run: () => Promise<void>) => test("NAV01 " + title, async () => {
    try {
      await run();
    } finally {
      if (api.status()) await command("codeReader.stopReading");
      await command("workbench.action.closeAllEditors");
    }
  });

  await check("architecture resolves workspace or trust status with no editor open", async () => {
    await command("workbench.action.closeAllEditors");
    await command("codeReader.startReading");
    const state = await until("architecture status in empty reader", () => {
      const s = api.status();
      if (s?.ready && s.snapshot && s.ai && s.ai.architecture?.phase !== "loading") return s;
    });
    assert.ok(state.ai?.architecture, "Desktop extension storage must enable the architecture service");
    const { sessionId, documentVersion, revision, viewKey } = state.snapshot!;
    assert.equal(documentVersion, 0);
    const stamp = { sessionId, documentVersion, revision, viewKey };
    assert.equal(api.ai({ ...stamp, action: "generate" }), false);
    if (!vscode.workspace.isTrusted) {
      assert.equal(state.ai?.architecture?.blocked, "trust");
      assert.equal(api.ai({ ...stamp, action: "architecture" }), false);
      return;
    }
    assert.equal(state.ai?.architecture?.root, vscode.workspace.workspaceFolders![0]!.name);
    assert.equal(state.ai?.architecture?.blocked, undefined);
    assert.equal(state.ai?.architecture?.phase, "idle");
  });

  await check("M3 CALL01 MAP01 HOV02 opt-in, cancel, resume, static definition and back", async () => {
    const { editor, first } = await start(api, cpp, 19);
    const { sessionId, revision, documentVersion, viewKey } = first.snapshot;
    const stamp = { sessionId, revision, documentVersion, viewKey };
    const begin = { ...stamp, action: "start" as const, view: "calls" as const };
    const generation = () => api.status()?.project?.generation;
    const call = first.snapshot.sources.flatMap(s => s.calls).find(c =>
      editor.document.getText().slice(c.start, c.end) === "save(msg)");
    assert.ok(call);
    if (!vscode.workspace.isTrusted) {
      assert.equal(first.project?.phase, "unavailable");
      assert.equal(await api.project(begin), false);
      assert.equal(await api.project({ ...stamp, action: "definition", callId: call.callId, generation: generation() }), false);
      return;
    }
    assert.equal(first.project?.phase, "idle");
    assert.equal(await api.project({ ...begin, viewKey: "forged" }), false);
    assert.equal(await api.project({ ...stamp, action: "definition", callId: "forged", generation: generation() }), false);
    const pending = api.project(begin);
    assert.equal(api.status()?.project?.phase, "indexing");
    assert.equal(await api.project({ ...stamp, action: "cancel", generation: generation() }), true);
    assert.equal(await pending, false);
    assert.equal(api.status()?.project?.phase, "cancelled");
    assert.equal(await api.project(begin), true, JSON.stringify(api.status()?.project?.message));
    const project = api.status()?.project;
    assert.equal(project?.phase, "ready");
    assert.ok(project.calls?.nodes.some(node => node.label.endsWith("::save")));
    assert.ok(project.map?.edges.some(edge => edge.kind === "include"));
    const hint = project.hints?.find(h => h.callId === call.callId)?.text;
    assert.ok(hint && hint.includes("store.cpp"));
    const hover = api.hover(editor.document, editor.document.positionAt(call.start));
    const markdown = hover?.contents[0] as vscode.MarkdownString | undefined;
    assert.equal(markdown?.value, new vscode.MarkdownString().appendText(hint).value);
    const node = project.calls!.nodes.find(n => n.id === project.calls?.current)!;
    const collapse = { ...stamp, action: "collapse" as const, view: "calls" as const, id: node.id, generation: generation() };
    assert.equal(await api.project(collapse), true);
    assert.equal(api.status()?.project?.calls?.nodes.length, 1);
    assert.equal(await api.project(collapse), false, "old graph id must expire");
    const refresh = api.project({ ...stamp, action: "refresh", generation: generation() });
    assert.equal(await api.project({ ...stamp, action: "cancel", generation: generation() }), true);
    assert.equal(await refresh, false);
    assert.equal(api.status()?.project?.calls?.current, node.id);
    assert.equal(await api.project(begin), true);
    assert.equal(api.status()?.project?.calls?.nodes.length, 1, "refresh preserves collapsed nodes");
    assert.equal(await api.project({ ...collapse, action: "open", id: "../forged.h", generation: generation() }), false);
    assert.equal(await api.project({ ...stamp, action: "definition", callId: call.callId, generation: generation() }), true);
    const next = await until("definition in store.cpp", () => {
      const s = api.status();
      if (s?.snapshot?.fileName === "store.cpp" && s.project?.back && !s.busy) return s.snapshot;
    });
    assert.equal(vscode.window.activeTextEditor?.selection.start.line, 7);
    assert.equal(await api.project({ ...stamp, action: "back", generation: generation() }), false);
    assert.equal(await api.project({ sessionId: next.sessionId, revision: next.revision, documentVersion: next.documentVersion,
      viewKey: next.viewKey, action: "back", generation: generation() }), true);
    await until("return to original call site", () => {
      const s = api.status();
      return s?.snapshot?.fileName === "handle.cpp" && !s.busy && !s.project?.back ? s : undefined;
    });
    assert.equal(vscode.window.activeTextEditor?.selection.active.line, 18);
    assert.equal(api.status()?.htmlLoads, 1);
    const previous = generation();
    const returned = vscode.window.activeTextEditor;
    assert.ok(returned && returned.document.uri.toString() === cpp.toString());
    try {
      assert.ok(await returned.edit(edit => edit.replace(new vscode.Range(18, 4, 18, 8), "missing_call")));
      await until("reindex an unsaved call", () => {
        const state = api.status()?.project;
        return state?.phase === "ready" && state.generation !== previous &&
          state.hints?.some(h => h.text.includes("目标未在当前工作区解析")) &&
          !state.hints.some(h => h.text.includes("::save(")) ? state : undefined;
      });
    } finally { await command("workbench.action.files.revert"); }
  });

  await check("LANG01 Python and TypeScript use the shared flow, walk and isolated project indexes", async () => {
    const py = vscode.Uri.joinPath(reader, "sample.py");
    const ts = vscode.Uri.joinPath(reader, "business.ts");
    writeFileSync(py.fsPath, "def price(n):\n    if n < 1:\n        return 0\n    return calculate(n)\n");
    writeFileSync(ts.fsPath, "function clamp(n: number) {\n  if (n < 1) return 0;\n  return n;\n}\n");
    const { first } = await start(api, py, 3);
    assert.equal(first.snapshot.canWalk, true);
    assert.equal(first.ai?.mode, "off");
    assert.equal(first.ai?.phase, vscode.workspace.isTrusted ? "idle" : "unavailable");
    assert.ok(first.snapshot.sources.some(s => s.spans.some(p => p.text.includes("return 0"))));
    await command("codeReader.next");
    await until("Python walkthrough", () => api.status()?.snapshot?.walk ?? undefined);
    await command("codeReader.stop");
    const begin = (snapshot: ReadingSnapshot) => {
      const { sessionId, revision, viewKey, documentVersion } = snapshot;
      return api.project({ sessionId, revision, viewKey, documentVersion, action: "start", view: "calls" });
    };
    if (vscode.workspace.isTrusted) {
      assert.equal(await begin(first.snapshot), true);
      // Six Python sources in samples/polyglot plus the new fixture. No C++ or TypeScript files.
      assert.equal(api.status()?.project?.done, 7);
    }
    const editor = await vscode.window.showTextDocument(ts, { viewColumn: vscode.ViewColumn.One });
    const next = await painted(api, editor, move(editor, 3));
    assert.equal(next.snapshot.canWalk, true);
    assert.equal(next.project?.phase, vscode.workspace.isTrusted ? "idle" : "unavailable");
    if (vscode.workspace.isTrusted) {
      assert.equal(await begin(next.snapshot), true);
      assert.ok(api.status()?.project?.calls?.nodes.some(n => n.label.endsWith("clamp")));
    }
    assert.equal(api.status()?.htmlLoads, 1);
  });

  await check("LANG02 Kotlin, Scala, Zig and Elixir work without third-party language packs", async () => {
    const cases = [
      ["Grade.kt", "kotlin", "fun score(x: Int): Int {\n  if (x < 0) return 0\n  return x\n}"],
      ["Grade.scala", "scala", "object Grade {\n def score(x: Int): Int = {\n  if (x < 0) reject(x)\n  x\n }\n}"],
      ["score.zig", "zig", "fn score(x:i32) i32 {\n  if (x < 0) return 0;\n  return x;\n}"],
      ["grade.ex", "elixir", "defmodule Grade do\n  def score(x), do: x\nend"],
    ] as const;
    for (const [file, language, text] of cases) {
      const target = vscode.Uri.joinPath(reader, file);
      writeFileSync(target.fsPath, text);
      if (language === "elixir") {
        const editor = await vscode.window.showTextDocument(target, { viewColumn: vscode.ViewColumn.One });
        assert.equal(editor.document.languageId, language);
        move(editor, 2);
        await command("codeReader.startReading");
        const outline = await until("Elixir file-level fallback", () => {
          const state = api.status();
          if (!state?.busy && state?.snapshot?.fileName === file && state.snapshot.notice) return state.snapshot;
        });
        assert.equal(outline.diagram, null);
        assert.equal(outline.title, "Elixir");
        assert.match(outline.notice ?? "", /不支持函数内控制流图|Function flow is not available/);
        continue;
      }
      const { first } = await start(api, target, language === "scala" ? 3 : 2);
      assert.equal(vscode.window.activeTextEditor?.document.languageId, language);
      assert.ok(first.snapshot.diagram);
      assert.ok(first.snapshot.canWalk);
    }
  });

  await check("CLASSES01 follows a method to the class and opens a cross-file relationship", async () => {
    const owner = vscode.Uri.joinPath(reader, "cpp", "viewer.cpp");
    const header = vscode.Uri.joinPath(reader, "cpp", "view_types.hpp");
    writeFileSync(header.fsPath, "struct BaseView {};\nstruct DataView {};\nclass Viewer : public BaseView {\n  DataView view;\n  void refresh();\n};\n");
    writeFileSync(owner.fsPath, '#include "view_types.hpp"\nvoid Viewer::refresh() {\n  return;\n}\n');
    const { first } = await start(api, owner, 3);
    const { sessionId, revision, documentVersion, viewKey } = first.snapshot;
    const stamp = { sessionId, revision, documentVersion, viewKey, view: "classes" as const };
    const trusted = vscode.workspace.isTrusted;
    assert.equal(await api.project({ ...stamp, action: "start" }), trusted);
    const state = api.status()?.project;
    if (!trusted) {
      assert.equal(state?.classes, undefined);
      assert.equal(await api.project({ ...stamp, action: "findClass", generation: state?.generation }), false);
      return;
    }
    const graph = state?.classes;
    assert.ok(graph?.current);
    const viewer = graph.nodes.find(n => n.id === graph.current);
    assert.equal(viewer?.label, "Viewer");
    assert.ok(graph.classKey);
    assert.deepEqual(viewer.members?.map(m => [m.kind, m.name]), [["field", "view"], ["method", "refresh"]]);
    assert.deepEqual(graph.edges.map(e => e.kind), ["inherits", "composes"]);
    const link = graph.edges[1]?.links?.[0];
    assert.ok(link);
    const request = { ...stamp, action: "open" as const, generation: state?.generation };
    assert.equal(await api.project({ ...request, id: "../view_types.hpp" }), false);
    assert.equal(await api.project({ ...request, id: link.id }), true);
    const editor = vscode.window.activeTextEditor;
    assert.equal(editor?.document.uri.toString(), header.toString());
    assert.equal(editor?.document.getText(editor.selection), "DataView");
    assert.equal(editor?.selection.start.line, 3);
    const next = await until("class source navigation", () => {
      const status = api.status();
      return status?.snapshot?.fileName === "view_types.hpp" && status.project?.back && !status.busy ? status : undefined;
    });
    assert.equal(next.htmlLoads, 1);
    assert.equal(await api.project({ ...request, id: link.id }), false);
    assert.ok(next.snapshot);
    assert.equal(await api.project({ sessionId: next.snapshot.sessionId, revision: next.snapshot.revision,
      documentVersion: next.snapshot.documentVersion, viewKey: next.snapshot.viewKey, action: "back",
      generation: next.project?.generation }), true);
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), owner.toString());
    const back = await until("class member navigation", () => {
      const status = api.status();
      return status?.snapshot?.fileName === "viewer.cpp" && !status.busy && !status.project?.back ? status : undefined;
    });
    const method = back.project?.classes?.nodes.find(n => n.label === "Viewer")?.members?.find(m => m.kind === "method");
    assert.ok(method && back.snapshot);
    assert.equal(await api.project({ sessionId: back.snapshot.sessionId, revision: back.snapshot.revision,
      documentVersion: back.snapshot.documentVersion, viewKey: back.snapshot.viewKey, action: "open",
      view: "classes", id: method.id, generation: back.project?.generation }), true);
    const active = vscode.window.activeTextEditor;
    assert.equal(active?.document.uri.toString(), header.toString());
    assert.equal(active?.document.getText(active.selection), "refresh");
    assert.equal(active?.selection.start.line, 4);
  });

  await check("M3 CPP03 resolves direct initialization across files and rejects invented call ids", async () => {
    if (!vscode.workspace.isTrusted) return;
    const caller = vscode.Uri.joinPath(reader, "cpp", "construct.cpp");
    const impl = vscode.Uri.joinPath(reader, "cpp", "widget.cpp");
    writeFileSync(caller.fsPath, "void create(){\n  Widget obj(1);\n}\n");
    writeFileSync(impl.fsPath, "Widget::Widget(int n) {}\n");
    const { first } = await start(api, caller, 2);
    const { sessionId, revision, documentVersion, viewKey } = first.snapshot;
    const stamp = { sessionId, revision, documentVersion, viewKey };
    assert.equal(await api.project({ ...stamp, action: "start", view: "calls" }), true);
    const graph = api.status()?.project;
    const init = graph?.hints?.find(h => h.initializer?.line === 2);
    assert.ok(init && graph);
    const req = { ...stamp, action: "definition" as const, generation: graph.generation };
    assert.equal(await api.project({ ...req, callId: "invented" }), false);
    assert.equal(await api.project({ ...req, callId: init.callId }), true);
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), impl.toString());
  });

  await check("M3 CPP02 consumes VS Code call hierarchy and LocationLink at the exact identifier", async () => {
    if (!vscode.workspace.isTrusted) return;
    const store = vscode.Uri.joinPath(reader, "cpp", "store.cpp");
    const from = new vscode.Range(13, 20, 13, 26);
    const to = new vscode.Range(7, 20, 7, 24);
    const site = new vscode.Range(18, 4, 18, 8);
    const item = new vscode.CallHierarchyItem(vscode.SymbolKind.Method, "handle", "", cpp, from, from);
    const save = new vscode.CallHierarchyItem(vscode.SymbolKind.Method, "save", "", store, to, to);
    let prepared = false, used = false;
    const calls = vscode.languages.registerCallHierarchyProvider("cpp", {
      prepareCallHierarchy(doc, pos) {
        prepared = doc.uri.toString() === cpp.toString() && pos.isEqual(from.start);
        return prepared ? item : undefined;
      },
      provideCallHierarchyIncomingCalls() { return []; },
      provideCallHierarchyOutgoingCalls() { return [new vscode.CallHierarchyOutgoingCall(save, [site])]; },
    });
    const provider = vscode.languages.registerDefinitionProvider("cpp", {
      provideDefinition(doc, pos) {
        used = doc.uri.toString() === cpp.toString() && pos.isEqual(site.start);
        return used ? [{ targetUri: store, targetRange: to, targetSelectionRange: to }] : undefined;
      },
    });
    try {
      const { first, editor } = await start(api, cpp, 19);
      const { sessionId, revision, documentVersion, viewKey } = first.snapshot;
      const stamp = { sessionId, revision, documentVersion, viewKey };
      assert.equal(await api.project({ ...stamp, action: "start" }), true);
      const graph = await until("language service evidence", () => {
        const project = api.status()?.project;
        return project?.calls?.edges.some(e => e.kind === "service") ? project : undefined;
      });
      assert.equal(prepared, true);
      const call = first.snapshot.sources.flatMap(s => s.calls).find(c => c.start === editor.document.offsetAt(site.start));
      assert.ok(call);
      assert.equal(await api.project({ ...stamp, action: "definition", generation: graph.generation, callId: call.callId }), true);
      assert.equal(used, true);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), store.toString());
    } finally { provider.dispose(); calls.dispose(); }
  });

  await check("M3 CPP02 external header uses a virtual document, rejects expired grants and workspace paths", async () => {
    const header = vscode.Uri.file(join(tmpdir(), "sample-external.hpp"));
    const text = "int external_symbol();\n";
    writeFileSync(header.fsPath, text);
    const position = new vscode.Position(0, 4);
    const preview = (uri: vscode.Uri, valid: boolean) => previewHeader(vscode, { uri, position },
      vscode.ViewColumn.One, false, () => valid);
    assert.equal(await preview(header, false), false);
    assert.equal(await preview(vscode.Uri.joinPath(reader, "cpp", "handle.hpp"), true), false);
    assert.equal(await preview(header.with({ scheme: "https" }), true), false);
    assert.equal(await preview(header, true), vscode.workspace.isTrusted);
    if (!vscode.workspace.isTrusted) return;
    const shown = vscode.window.activeTextEditor?.document;
    assert.equal(shown?.uri.scheme, "code-reader-header");
    assert.equal(shown?.getText(), text);
    assert.equal(shown?.uri.path.includes(header.fsPath), false);
    assert.notEqual(vscode.workspace.fs.isWritableFileSystem("code-reader-header"), true);
  });

  await check("A01 A02 B03 entry-only definition and isolated AI preferences", async () => {
    const { first } = await start(api, cpp, 19);
    const s = first.snapshot;
    const definitions = s.sources.filter(source => source.summary);
    assert.equal(definitions.length, 1);
    assert.match(definitions[0]!.summary!, /PacketHandler::handle/);
    assert.equal(s.diagram?.nodes.find(n => n.id === definitions[0]!.nodeId)?.kind, "start");
    assert.equal(first.ai?.mode, "off");
    assert.equal(first.ai?.skipConfirmation, false);
    assert.equal(first.ai?.phase, vscode.workspace.isTrusted ? "idle" : "unavailable");
    const { sessionId, revision, documentVersion, viewKey } = s;
    const request = { sessionId, revision, documentVersion, viewKey, action: "generate" as const };
    assert.equal(api.ai({ ...request, viewKey: viewKey + "-stale" }), false);
    if (!vscode.workspace.isTrusted) {
      assert.equal(api.ai(request), false);
      for (const action of ["local", "copy", "paste", "file", "copyFailed", "confirmation", "architecture", "architectureDoc"] as const) {
        assert.equal(api.ai({ ...request, action }), false);
      }
      return;
    }
    await command("codeReader.next");
    await command("codeReader.next");
    const before = api.status()!;
    assert.equal(before.snapshot?.walk?.status, "choice");
    const config = vscode.workspace.getConfiguration("codeReader");
    const old = config.inspect<string>("ai.mode")?.globalValue;
    const skip = config.inspect<boolean>("ai.skipConfirmation")?.globalValue;
    assert.equal(config.inspect<string>("ai.cacheDirectory")?.defaultValue, "");
    assert.equal(config.inspect<number>("ai.architectureTimeoutMinutes")?.defaultValue, 0);
    assert.equal(config.inspect<number>("ai.architectureRetries")?.defaultValue, 2);
    assert.equal(config.inspect<number>("ai.readingTimeoutMinutes")?.defaultValue, 0);
    assert.equal(config.inspect<boolean>("ai.skipConfirmation")?.defaultValue, false);
    try {
      await config.update("ai.mode", "manual", vscode.ConfigurationTarget.Global);
      await until("manual with no model access", () => api.status()?.ai?.mode === "manual" ? true : undefined);
      await config.update("ai.skipConfirmation", true, vscode.ConfigurationTarget.Global);
      await until("skip confirmation enabled", () => api.status()?.ai?.skipConfirmation === true ? true : undefined);
      assert.equal(api.status()?.ai?.authorized, false);
    } finally {
      await config.update("ai.skipConfirmation", skip, vscode.ConfigurationTarget.Global);
      await until("skip confirmation disabled", () => api.status()?.ai?.skipConfirmation === false ? true : undefined);
      await config.update("ai.mode", old, vscode.ConfigurationTarget.Global);
    }
    await until("off without a diagram refresh", () => api.status()?.ai?.mode === "off" ? true : undefined);
    const after = api.status()!;
    assert.equal(after.ai?.skipConfirmation, false);
    assert.equal(after.snapshots, before.snapshots);
    assert.equal(after.layouts, before.layouts);
    assert.equal(after.htmlLoads, 1);
    assert.deepEqual(after.snapshot?.walk, before.snapshot?.walk);
    await command("codeReader.back");
    assert.equal(api.status()?.snapshot?.walk?.nodeId, "n1");
  });

  await check("M2 C01 keyboard stepping, reselecting, pause on unsaved edit and undo", async () => {
    const { editor, first } = await start(api, cpp, 19);
    assert.equal(first.snapshot.language, "zh-CN");
    assert.ok(first.snapshot.canWalk && !first.snapshot.walk);
    const selection = editor.selection;
    const walk = () => api.status()?.snapshot?.walk;
    await command("codeReader.next");
    assert.equal(walk()?.nodeId, "n1");
    await command("codeReader.next");
    assert.equal(walk()?.status, "choice");
    const choices = walk()!.choices;
    assert.equal(choices.length, 2);
    assert.equal(api.action({ type: "choose", edgeId: "unknown" }), false);
    assert.ok(api.action({ type: "choose", edgeId: choices[0]!.edgeId }));
    assert.equal(walk()?.nodeId, "n3");
    assert.equal(walk()?.status, "stopped");
    await command("codeReader.reselect");
    assert.equal(walk()?.status, "choice");
    assert.ok(api.action({ type: "choose", edgeId: choices[1]!.edgeId }));
    await command("codeReader.next");
    assert.equal(walk()?.nodeId, "n5");
    await command("codeReader.next");
    assert.equal(walk()?.nodeId, "n6");
    await command("codeReader.back");
    assert.equal(walk()?.nodeId, "n5");
    assert.ok(editor.selection.isEqual(selection) && vscode.window.activeTextEditor === editor);
    assert.equal(api.status()?.layouts, first.layouts);
    const times: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t = performance.now();
      const card = api.hover(editor.document, selection.active);
      times.push(performance.now() - t);
      assert.ok(card && card.contents.length);
    }
    console.log("  HOV01 provider body x100 p95Ms=" + p95(times));
    await command("codeReader.play");
    assert.equal(walk()?.status, "playing");
    try {
      assert.ok(await editor.edit(edit => edit.insert(new vscode.Position(0, 0), "// edited\n")));
      await until("invalidating old frame", () => api.status()?.busy ? true : undefined);
      assert.ok(!walk());
      assert.equal(await api.reveal(target(first)), false);
      await command("undo");
      const restored = await painted(api, editor, move(editor, 19), first.frames);
      assert.ok(!restored.snapshot.walk);
    } finally {
      if (editor.document.isDirty) await command("workbench.action.files.revert");
    }
  });

  await check("M2 BIG01 cross a display boundary, walk back, reject an old page", async () => {
    const file = vscode.Uri.joinPath(reader, "wide.c");
    writeFileSync(file.fsPath, "void run(void){\n" + "  next();\n".repeat(310) + "}\n");
    const { editor, first } = await start(api, file, 250);
    assert.equal(first.focus.nodeId, "n250");
    assert.equal(first.snapshot.page?.index, 2);
    assert.ok(first.snapshot.diagram!.nodes.length <= 120);
    assert.ok(!first.snapshot.page?.truncated);
    const second = await painted(api, editor, move(editor, 200), first.frames);
    assert.equal(second.focus.nodeId, "n200");
    assert.equal(await api.reveal(target(first)), false);
    assert.ok(api.action({ type: "start", nodeId: "n200" }));
    await command("codeReader.next");
    assert.equal(api.status()?.snapshot?.walk?.nodeId, "n201");
    assert.equal(api.status()?.snapshot?.page?.index, 2);
    await command("codeReader.back");
    assert.equal(api.status()?.snapshot?.page?.index, 1);
    assert.equal(api.status()?.parses, first.parses);
    assert.equal(api.status()?.layouts, second.layouts);
  });

  if (process.env.CODE_READER_RESTRICTED === "1") return;

  await check("M2 selection, pinned edit, language switch and stale command rejection", async () => {
    const { editor, first } = await start(api, cpp, 19);
    const doc = editor.document;
    const end = doc.lineAt(18).range.end;
    editor.selection = new vscode.Selection(new vscode.Position(17, 4), end);
    await command("codeReader.readSelection");
    const region = await until("selection projection", () => {
      const snap = api.status()?.snapshot;
      return snap?.viewKey.includes("@") && snap.diagram ? snap : undefined;
    });
    assert.ok(region.diagram?.nodes.some(n => n.title === "离开选区"));
    assert.ok(region.sources.flatMap(s => s.spans).every(s => s.line >= 18 && s.line <= 19));
    assert.equal(await api.reveal(target(first)), false);
    await command("codeReader.next");
    assert.equal(api.status()?.snapshot?.walk?.step, 1);
    await command("codeReader.returnToFunction");
    await until("function after selection", () => api.status()?.snapshot?.viewKey === first.snapshot.viewKey ? true : undefined);
    api.pin(true);
    try {
      assert.ok(await editor.edit(edit => edit.insert(new vscode.Position(0, 0), "// refresh\n")));
      await until("locked stale notice", () => api.status()?.snapshot?.notice?.includes("源码已变化") ? true : undefined);
      assert.ok(!api.status()?.snapshot?.diagram);
      assert.equal(api.action({ type: "play" }), false);
      await command("undo");
      api.pin(false);
      const restored = await painted(api, editor, move(editor, 19), first.frames);
      const cfg = vscode.workspace.getConfiguration("codeReader");
      try {
        await cfg.update("language", "en", vscode.ConfigurationTarget.Global);
        await until("English view", () => api.status()?.snapshot?.language === "en" ? true : undefined);
        assert.equal(await api.reveal(target(restored)), false);
        await command("codeReader.next");
        assert.match(api.status()?.snapshot?.walk?.explanation ?? "", /entry/);
      } finally {
        await cfg.update("language", undefined, vscode.ConfigurationTarget.Global);
      }
      await until("Chinese view", () => api.status()?.snapshot?.language === "zh-CN" ? true : undefined);
    } finally {
      if (editor.document.isDirty) await command("workbench.action.files.revert");
    }
  });

  await check("M2 EDIT01 decoded GBK, mode change, rename and incomplete condition", async () => {
    const file = vscode.Uri.joinPath(reader, "encoding.c");
    const renamed = vscode.Uri.joinPath(reader, "renamed.cpp");
    const data = Buffer.concat([Buffer.from("// "), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
      Buffer.from("\r\nint f(int x) {\r\n  if (x) return 1;\r\n  return 0;\r\n}\r\n")]);
    writeFileSync(file.fsPath, data, { flag: "wx" });
    const cfg = vscode.workspace.getConfiguration("files");
    await cfg.update("encoding", "gbk", vscode.ConfigurationTarget.Global);
    try {
      const { editor, first } = await start(api, file, 3);
      assert.equal(editor.document.lineAt(0).text, "// 中文");
      await vscode.languages.setTextDocumentLanguage(editor.document, "cpp");
      await until("language mode change", () => {
        const snap = api.status()?.snapshot;
        return snap?.diagram && snap.sessionId !== first.snapshot.sessionId ? true : undefined;
      });
      assert.equal(await api.reveal(target(first)), false);
      await command("codeReader.play");
      const edit = new vscode.WorkspaceEdit();
      edit.renameFile(file, renamed, { overwrite: false });
      assert.equal(await vscode.workspace.applyEdit(edit), true);
      const active = await vscode.window.showTextDocument(renamed, { viewColumn: vscode.ViewColumn.One });
      const ready = await painted(api, active, move(active, 3));
      assert.ok(!ready.snapshot.walk);
      assert.equal(await api.reveal(target(first)), false);
      try {
        await command("codeReader.play");
        assert.ok(await active.edit(e => e.delete(new vscode.Range(2, 6, 2, 7))));
        const broken = await until("syntax warning", () => {
          const now = api.status();
          if (now?.snapshot?.notice && now.snapshot.documentVersion === active.document.version && !now.busy) return now.snapshot;
        });
        assert.ok(!broken.walk);
        assert.equal(await api.reveal(target(ready)), false);
        const damagedFrame = api.status()?.frames ?? ready.frames;
        await command("undo");
        await until("editor to undo deletion", () => active.document.version !== broken.documentVersion &&
          active.document.lineAt(2).text === "  if (x) return 1;" ? true : undefined);
        const restored = await painted(api, active, move(active, 3), damagedFrame);
        assert.ok(!restored.snapshot.notice, restored.snapshot.notice);
      } finally {
        if (active.document.isDirty) await command("workbench.action.files.revert");
      }
    } finally {
      await cfg.update("encoding", undefined, vscode.ConfigurationTarget.Global);
    }
  });

  await check("200 C++ cursor changes only update focus and preserve zoom", async () => {
    const { editor } = await start(api, cpp, 16);
    await delay(200); // Let the initial fit settle before taking the reference viewport.
    const before = await painted(api, editor, editor.selection.active);
    let last = before;
    for (let i = 0; i < 200; i++) {
      const next = await painted(api, editor, move(editor, i % 2 === 0 ? 19 : 16), last.frames);
      assert.notEqual(next.focus.nodeId, last.focus.nodeId);
      assert.equal(next.frame.zoom, before.frame.zoom);
      assert.equal(next.frame.fitCount, before.frame.fitCount);
      last = next;
    }
    assert.equal(last.focusEvents - before.focusEvents, 200);
    assert.equal(last.parses, before.parses);
    assert.equal(last.layouts, before.layouts);
    assert.equal(last.snapshots, before.snapshots);
    assert.equal(last.htmlLoads, before.htmlLoads);
    assert.ok(last.times.length >= 200);
    console.log(`  NAV01 moves=200 frameP95Ms=${p95(last.times.slice(-200))} parses=0 layouts=0 snapshotChanges=0 htmlReloads=0 zoomChanges=0`);
    move(editor, 16);
    await delay(180);
    assert.equal(api.status()?.focusEvents, last.focusEvents);
    assert.equal(api.status()?.snapshots, before.snapshots);
    await command("codeReader.stopReading");
    move(editor, 19);
    await delay(180);
    assert.ok(!api.status(), "A closed reading panel must not resume on the next cursor movement");
  });

  await check("C/C++ switching, pinning and resuming a hidden panel", async () => {
    const { editor, first } = await start(api, cpp, 19);
    api.pin(true);
    const other = await vscode.window.showTextDocument(c, { viewColumn: vscode.ViewColumn.One, preview: false });
    const chosen = move(other, 15);
    await delay(300);
    assert.equal(api.status()?.pinned, true);
    assert.equal(api.status()?.snapshot?.viewKey, first.snapshot.viewKey);
    api.pin(false);
    const scanned = await painted(api, other, chosen);
    assert.equal(scanned.snapshot.title, "CountAccepted");
    assert.equal(scanned.htmlLoads, first.htmlLoads);
    assert.equal(await api.reveal(target(first)), false);

    await vscode.window.showTextDocument(vscode.Uri.joinPath(reader, "README.md"), {
      viewColumn: vscode.ViewColumn.Two, preserveFocus: true, preview: false,
    });
    const hidden = await until("panel to hide", () => api.status()?.visible === false ? api.status() : undefined);
    const left = await vscode.window.showTextDocument(editor.document, { viewColumn: vscode.ViewColumn.One });
    const restoredPos = move(left, 7);
    await delay(300);
    assert.equal(api.status()?.snapshots, hidden.snapshots);
    await command("codeReader.startReading");
    const restored = await painted(api, left, restoredPos, hidden.frames);
    assert.equal(restored.snapshot.title, "ReadPacket");
    assert.equal(restored.htmlLoads, first.htmlLoads);
  });

  await check("code guide follows file, type, and member function without a project index", async () => {
    const header = vscode.Uri.joinPath(reader, "cpp", "handle.hpp");
    const { editor, first } = await start(api, header, 25);
    assert.equal(first.snapshot.parentType?.name, "Packet");
    const next = async (type?: string) => until("painted code guide", () => {
      const state = api.status();
      const snap = state?.snapshot;
      if (state?.busy || !snap?.fileGuide || snap.diagram || state?.frame?.revision !== snap.revision) return;
      if (type ? snap.title === type : !snap.fileGuide.typeId) return snap;
    });
    move(editor, 1);
    const file = await next();
    assert.equal(file.symbols.filter(row => row.category === "type").length, 2);
    move(editor, 10);
    const type = await next("Packet");
    const members = type.symbols.filter(row => row.ownerId === type.fileGuide?.typeId);
    assert.ok(members.some(row => row.category === "field" && row.name === "m_raw"));
    assert.ok(!members.some(row => row.name === "LastValue"));
    const valid = members.find(row => row.name === "valid");
    assert.ok(valid);
    const { sessionId, revision, documentVersion } = type;
    assert.equal(await api.reveal({ sessionId, revision, documentVersion, nodeId: valid.nodeId }), true);
    const flow = await painted(api, editor, editor.selection.active, first.frames);
    assert.equal(flow.snapshot.title, "valid");
    assert.equal(flow.parses, first.parses);
    assert.equal(flow.project?.phase, vscode.workspace.isTrusted ? "idle" : "unavailable");
  });

  await check("reading a file outline and its declarations uses only the open editor buffer", async () => {
    const { editor, first } = await start(api, cpp, 19);
    move(editor, 1);
    const outline = await until("file outline", () => {
      const s = api.status();
      if (!s?.busy && s?.snapshot?.symbols.length && !s.snapshot.diagram) return s.snapshot;
    });
    const fn = outline.symbols.find(symbol => symbol.name === "ReadPacket");
    assert.ok(fn);
    const { sessionId, revision, documentVersion } = outline;
    assert.equal(await api.reveal({ sessionId, revision, documentVersion, nodeId: fn.nodeId }), true);
    const next = await painted(api, editor, editor.selection.active, first.frames);
    assert.equal(next.snapshot.title, "ReadPacket");
    assert.equal(next.parses, first.parses);
    assert.equal(next.htmlLoads, first.htmlLoads);
  });

  await check("same-position navigation, call-site reveal and stale actions after edits", async () => {
    const { editor, first } = await start(api, cpp, 19);
    const save = target(first);
    assert.ok(save.callId, "The save expression must have a call ID");
    assert.equal(await api.reveal(save), true);
    await until("select the exact call", () => editor.selection.isEqual(new vscode.Selection(18, 13, 18, 4)) || undefined);
    assert.equal(await api.reveal(save), true); // Same selection, so no matching selection event is required.
    await painted(api, editor, move(editor, 16), first.frames);
    assert.equal(await api.reveal({ ...save, nodeId: "missing-node" }), false);
    assert.equal(await api.reveal(save), true);
    await until("jump to the save call", () => editor.selection.start.isEqual(new vscode.Position(18, 4)) || undefined);
    assert.equal(api.status()?.snapshots, first.snapshots);

    // This editor always points at a disposable fixture. Never edit the optional external file.
    assert.equal(editor.document.uri.toString(), cpp.toString());
    try {
      assert.ok(await editor.edit(edit => edit.insert(new vscode.Position(0, 0), "// M1\n")));
      const shifted = move(editor, 20);
      assert.equal(await api.reveal(save), false);
      const updated = await painted(api, editor, shifted);
      assert.ok(updated.snapshot.documentVersion > first.snapshot.documentVersion);
      assert.equal(await api.reveal(save), false);
      await painted(api, editor, move(editor, 17), updated.frames);
      assert.equal(await api.reveal(target(updated)), true);
      await until("jump to the updated line", () => editor.selection.start.isEqual(new vscode.Position(19, 4)) || undefined);
    } finally {
      if (editor.document.isDirty) await editor.document.save();
    }
  });

  await check("50 cross-function switches and 30 rapid A-B-C transitions", async () => {
    const generated = vscode.Uri.joinPath(reader, "cpp", "switches.cpp");
    const lines = Array.from({ length: 100 }, (_, n) => [
      `int step${n}(int value)`, "{",
      ...Array.from({ length: 6 }, (_, i) => `    value += ${n + i};`),
      "    return value;", "}",
    ]).flat();
    writeFileSync(generated.fsPath, lines.join("\n"), { flag: "wx" });
    const { editor, first } = await start(api, generated, 3);
    // A collapsed sixth statement belongs to the same node, but has an independent hit target.
    const sixth = await painted(api, editor, move(editor, 8), first.frames);
    assert.equal(sixth.focus.nodeId, first.focus.nodeId);
    assert.equal(sixth.focus.spanIndex, 5);
    assert.equal(sixth.snapshots, first.snapshots);
    assert.equal(sixth.layouts, first.layouts);
    assert.equal(sixth.frame.zoom, first.frame.zoom);
    const latencies: number[] = [];
    let last = sixth;
    for (let i = 0; i < 50; i++) {
      const begin = performance.now();
      const next = await painted(api, editor, move(editor, i % 2 === 0 ? 998 : 3), last.frames);
      latencies.push(performance.now() - begin);
      assert.notEqual(next.snapshot.viewKey, last.snapshot.viewKey);
      last = next;
    }
    const baseline = last.snapshots;
    for (let i = 0; i < 30; i++) {
      // The previous round's destination is the first function of this round.
      move(editor, 503);
      await delay(20);
      const final = i % 2 === 0 ? 998 : 3;
      last = await painted(api, editor, move(editor, final), last.frames);
      await delay(50);
      assert.equal(api.status()?.snapshot?.viewKey, last.snapshot.viewKey);
    }
    assert.equal(last.snapshots - baseline, 30);
    assert.equal(last.htmlLoads, first.htmlLoads);
    console.log(`  NAV01 switches=50 selectionToReceiptP95Ms=${p95(latencies)} rapidTransitions=30 intermediateSnapshots=0 htmlReloads=0`);
  });

  const external = process.env.CODE_READER_TEST_FILE;
  if (external) await check("optional local C/C++ source, read only", async () => {
    try {
      const lines = (process.env.CODE_READER_TEST_LINES ?? "").split(",").map(Number);
      assert.ok(lines.length >= 2 && lines.every(n => Number.isSafeInteger(n) && n > 0));
      const { editor, first } = await start(api, vscode.Uri.file(external), lines[0]!);
      const views = new Set([first.snapshot.viewKey]);
      for (const line of lines.slice(1)) {
        const next = await painted(api, editor, move(editor, line));
        assert.equal(next.htmlLoads, first.htmlLoads);
        views.add(next.snapshot.viewKey);
      }
      const selection = editor.selection;
      assert.ok(api.action({ type: "start" }));
      assert.ok(api.action({ type: "next" }));
      assert.ok(api.action({ type: "back" }));
      assert.equal(api.status()?.snapshot?.walk?.step, 1);
      assert.ok(editor.selection.isEqual(selection));
      assert.equal(editor.document.isDirty, false);
      console.log(`  NAV01 readOnlySource positions=${lines.length} views=${views.size} htmlReloads=0`);
    } catch {
      // The host can include local paths and identifiers in an exception. Do not log it.
      throw new Error("Read-only source did not yield the requested reading frames");
    }
  });
}
