import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Engine, parseProjectFile } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { sourceDigest } from "../src/reading/indexFiles";
import { classBriefing } from "../src/reading/classBriefing";
import type * as vscode from "vscode";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { ReadingSnapshot } from "@tracer/core";
import type { ReadingSession } from "../src/reading/session";
import { ProjectController } from "../src/reading/projectController";
import { WorkspaceIndex } from "../src/reading/workspaceIndex";

it("uses the settled editor buffer when VS Code delivers the first edit before the dirty flag", async () => {
  vi.useFakeTimers();
  const scan = vi.spyOn(WorkspaceIndex.prototype, "scan").mockResolvedValue({ files: [], digests: {}, skipped: 0 });
  const root = resolve("workspace");
  const folder = { uri: { scheme: "file", fsPath: root }, name: "demo" };
  const uri = { scheme: "file", fsPath: resolve(root, "edit.cpp"), path: "/edit.cpp", toString: () => "edit.cpp" };
  const doc = { uri, languageId: "cpp", version: 1, isDirty: false, getText: () => "void f(){}" };
  const snapshot = { viewKey: "edit", sources: [], sessionId: "s", revision: 1, documentVersion: 1 };
  const session = { position: { uri: uri.toString(), version: 1, language: "cpp", offset: 5 },
    accepts: () => true, status: () => ({ snapshot }) } as unknown as ReadingSession;
  const subscribe = () => ({ dispose: vi.fn() });
  type Change = { document: typeof doc; contentChanges: object[] };
  let change!: (event: Change) => void;
  const api = { env: {}, RelativePattern: vi.fn(), workspace: {
    isTrusted: true, getWorkspaceFolder: () => folder, textDocuments: [doc],
    getConfiguration: () => ({ get: (_key: string, val: unknown) => val }),
    createFileSystemWatcher: () => ({ onDidCreate: subscribe, onDidDelete: subscribe, onDidChange: subscribe, dispose: vi.fn() }),
    onDidChangeTextDocument: (fn: typeof change) => { change = fn; return subscribe(); },
    onDidCloseTextDocument: subscribe, onDidOpenTextDocument: subscribe, onDidSaveTextDocument: subscribe,
  } } as unknown as typeof vscode;
  const controller = new ProjectController(api, "", session, vi.fn(), () => 1);
  try {
    controller.attach(snapshot as unknown as ReadingSnapshot);
    const stamp = { viewKey: "edit", sessionId: "s", revision: 1, documentVersion: 1 };
    expect(await controller.action({ ...stamp, action: "start" })).toBe(true);
    change({ document: doc, contentChanges: [{}] });
    doc.isDirty = true;
    change({ document: doc, contentChanges: [] });
    await vi.advanceTimersByTimeAsync(650);
    expect(scan.mock.calls[1]?.[0]).toMatchObject({ changed: ["edit.cpp"], buffers: { "edit.cpp": { text: doc.getText() } } });
    doc.isDirty = false;
    change({ document: doc, contentChanges: [{}] });
    await vi.advanceTimersByTimeAsync(650);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(scan.mock.calls[2]?.[0].changed).toBeUndefined();
  } finally {
    controller.dispose();
    scan.mockRestore();
    vi.useRealTimers();
  }
});

it("approves only visible class declarations and invalidates edited, excluded or stale input", async () => {
  const root = fileURLToPath(new URL("../../../samples/reader", import.meta.url));
  const path = "cpp/handle.hpp";
  const makeUri = (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => fsPath });
  const folder = { uri: makeUri(root), name: "samples" };
  const uri = makeUri(resolve(root, path));
  const text = readFileSync(uri.fsPath, "utf8");
  const file = await parseProjectFile(await Engine.create(nodeWasm), path, text, "cpp");
  const doc = { uri, languageId: "cpp", version: 1, isDirty: false, getText: () => text };
  const stamp = { viewKey: "doc", sessionId: "s", revision: 1, documentVersion: 1 };
  const snapshot = { ...stamp, sources: [] } as unknown as ReadingSnapshot;
  const session = { position: { uri: uri.toString(), version: 1, language: "cpp", offset: text.indexOf("PacketHandler") },
    accepts: () => true, status: () => ({ snapshot }) } as unknown as ReadingSession;
  const subscribe = () => ({ dispose: vi.fn() });
  const excludes: string[] = [];
  const api = { env: {}, RelativePattern: vi.fn(), Uri: { file: makeUri }, workspace: {
    isTrusted: true, getWorkspaceFolder: () => folder, textDocuments: [doc],
    getConfiguration: () => ({ get: (key: string, val: unknown) => key === "ai.excludeGlobs" ? excludes : val }),
    createFileSystemWatcher: () => ({ onDidCreate: subscribe, onDidDelete: subscribe, onDidChange: subscribe, dispose: vi.fn() }),
    onDidChangeTextDocument: subscribe, onDidCloseTextDocument: subscribe, onDidOpenTextDocument: subscribe, onDidSaveTextDocument: subscribe,
  } } as unknown as typeof vscode;
  const scan = vi.spyOn(WorkspaceIndex.prototype, "scan").mockResolvedValue({
    files: [file], digests: { [path]: sourceDigest(text) }, skipped: 0 });
  const controller = new ProjectController(api, "", session, vi.fn(), () => 1);
  try {
    controller.attach(snapshot);
    expect(await controller.action({ ...stamp, action: "start", view: "classes" })).toBe(true);
    const graph = controller.status().classes!;
    const key = graph.classKey!;
    const source = await controller.classSource(key);
    const project = controller.graphSource("map", controller.status().generation);
    expect(await project.valid()).toBe(true);
    expect(() => controller.graphSource("map", -1)).toThrow("unsafe");
    expect(source.names.get(graph.current!)).toBe("PacketHandler");
    const plan = classBriefing(source);
    expect(plan.optional.length).toBeGreaterThan(0);
    expect(plan.optional[0]?.input).toContain("bool handle(const Packet& p)");
    expect(plan.optional[0]?.input).not.toMatch(/@brief|0xff|handle.hpp/);
    await expect(controller.classSource("old")).rejects.toThrow("unsafe");
    await expect(controller.classSource(key, "forged")).rejects.toThrow("unsafe");
    doc.isDirty = true;
    expect(await project.valid()).toBe(false);
    expect(await source.valid()).toBe(false);
    doc.isDirty = false;
    excludes.push("cpp/**");
    await expect(project.valid()).rejects.toThrow("unsafe");
    await expect(source.valid()).rejects.toThrow("unsafe");
    excludes.length = 0;
    expect(await controller.action({ ...stamp, action: "collapse", view: "classes", id: graph.current,
      generation: controller.status().generation })).toBe(true);
    expect(await source.valid()).toBe(true);
    controller.dispose();
    expect(await source.valid()).toBe(true);
  } finally {
    controller.dispose();
    scan.mockRestore();
  }
});
