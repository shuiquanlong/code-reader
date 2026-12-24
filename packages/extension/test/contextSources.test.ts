import type * as vscode from "vscode";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ReadingSnapshot } from "@tracer/core";
import { buildProjectIndex, Engine, parseProjectFile } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { contextBriefing, contextCandidates } from "../src/reading/briefings";
import { ProjectController } from "../src/reading/projectController";
import { ProjectViews } from "../src/reading/projectViews";
import type { ReadingSession } from "../src/reading/session";
import { sourceDigest, WorkspaceIndex } from "../src/reading/workspaceIndex";

let engine: Engine;
const controllers = new Set<ProjectController>();
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
afterEach(() => {
  for (const c of controllers) c.dispose();
  controllers.clear();
  vi.restoreAllMocks();
});
const parse = (path: string, text: string) => parseProjectFile(engine, path, text, "cpp");
const stamp = { viewKey: "fixture", sessionId: "context", revision: 1, documentVersion: 1 };

// Only replace the desktop APIs and worker transport. The index, source reads,
// syntax tree, eligibility checks and context projection use production code.
async function fixture(main: string, at: string, others: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rel-context-")));
  const files = [], digests: Record<string, string> = {};
  for (const [path, source] of Object.entries({ "main.cpp": main, ...others })) {
    await writeFile(join(root, path), source);
    files.push(await parse(path, source));
    digests[path] = sourceDigest(source);
  }
  vi.spyOn(WorkspaceIndex.prototype, "scan").mockResolvedValue({ files, digests, skipped: 0 });
  const uri = (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/"), toString: () => fsPath });
  const folder = { name: "demo", uri: uri(root) };
  const document = (path: string, text: string) => ({
    uri: uri(path), version: 1, languageId: "cpp", isDirty: false, getText: () => text,
  });
  const doc = document(join(root, "main.cpp"), main), docs = [doc];
  const snapshot = { ...stamp, sources: [], symbols: [], diagram: null, language: "zh-CN" } as unknown as ReadingSnapshot;
  const position = { uri: doc.uri.toString(), version: 1, language: "cpp", offset: main.indexOf(at) };
  expect(position.offset).toBeGreaterThanOrEqual(0);
  const session = { position, accepts: () => true, status: () => ({ snapshot }) } as unknown as ReadingSession;
  const subscribe = () => ({ dispose: vi.fn() });
  const excludes: string[] = [];
  const open = vi.fn(async (u: ReturnType<typeof uri>) => {
    const target = document(u.fsPath, await readFile(u.fsPath, "utf8"));
    docs.push(target);
    return target;
  });
  const workspace = {
    isTrusted: true, getWorkspaceFolder: () => folder, textDocuments: docs, openTextDocument: open,
    getConfiguration: () => ({ get: (key: string, fallback: unknown) =>
      key === "calls.providerMode" ? "static-only" : key === "ai.excludeGlobs" ? excludes : fallback }),
    createFileSystemWatcher: () => ({ onDidCreate: subscribe, onDidDelete: subscribe, onDidChange: subscribe, dispose: vi.fn() }),
    onDidChangeTextDocument: subscribe, onDidCloseTextDocument: subscribe, onDidOpenTextDocument: subscribe,
    onDidSaveTextDocument: subscribe,
  };
  const api = { env: {}, Uri: { file: uri }, RelativePattern: vi.fn(), workspace } as unknown as typeof vscode;
  const invalidate = vi.fn();
  const controller = new ProjectController(api, "", session, vi.fn(), () => 1, invalidate);
  controllers.add(controller);
  controller.attach(snapshot);
  expect(await controller.action({ ...stamp, action: "start" })).toBe(true);
  invalidate.mockClear();
  return {
    controller, root, position, invalidate, excludes, open, docs, workspace, snapshot,
    context: () => controller.aiContext(async () => engine),
  };
}

describe("Context sources · static identity and ambiguity", () => {
  it("retains a qualified type and direct target once while excluding unrelated names and nested scopes", async () => {
    const main = await parse("main.cpp", [
      "namespace api { int run(const api::Request& req) {",
      '  // Secret comments about Hidden',
      '  const char* label = "Hidden";',
      "  auto local = [](){ Hidden item; };",
      "  save(req); return save(req);",
      "} }",
    ].join("\n"));
    const library = await parse("lib.cpp", [
      "namespace api { struct Request { int id; }; int save(const Request& r){ return r.id; } }",
      "namespace other { struct Request {}; struct api {}; } struct Hidden {};",
    ].join("\n"));
    const index = buildProjectIndex([main, library]);
    const result = contextCandidates(index, new ProjectViews(index), index.matches("api::run")[0]!);
    expect(result.symbols.map(s => s.qualified)).toEqual(["api::save", "api::Request"]);
    expect(result.unknown).toEqual([]);
  });

  it("keeps the exact owning class and receiver type without reading virtual overrides", async () => {
    const host = await parse("host.cpp", "namespace api { void Host::run(api::Base& b){ b.invoke(); } }");
    const api = await parse("api.hpp", [
      "namespace api { struct Base { virtual void invoke() = 0; };",
      "struct Host { void run(Base& b); }; struct Impl : Base { void invoke() override {} }; }",
      "namespace other { struct Host {}; struct Base {}; }",
    ].join("\n"));
    const index = buildProjectIndex([api, host]);
    const current = index.matches("api::Host::run").find(s => s.definition)!;
    expect(index.resolve(host.calls[0]!).via).toBe("virtual");
    const result = contextCandidates(index, new ProjectViews(index), current);
    expect(result.symbols.map(s => s.qualified)).toEqual(["api::Host", "api::Base"]);
    expect(result.unknown).toEqual(["invoke"]);
  });

  it("never treats overloads, a function pointer or a short-name collision as a resolved dependency", async () => {
    const file = await parse("app.cpp", "void use(Request& request){ save(1); auto cb = &notify; cb(); }");
    const lib = await parse("lib.cpp", [
      "namespace red { struct Request {}; } namespace blue { struct Request {}; }",
      "void save(int n) {} void save(double n) {} void notify() {}",
    ].join("\n"));
    const index = buildProjectIndex([file, lib]);
    const current = index.matches("use")[0]!;
    const views = new ProjectViews(index);
    const unknown = contextCandidates(index, views, current);
    expect(unknown.symbols).toEqual([]);
    expect(unknown.unknown).toEqual(["save", "cb"]);
    const save = index.matches("save");
    const snapshot = { sources: [], language: "zh-CN" } as unknown as ReadingSnapshot;
    views.project(snapshot, file.path, current.identifierStart, "fixture",
      new Map([[file.calls[0]!.id, new Set(save.map(s => s.id))]]));
    expect(contextCandidates(index, views, current).symbols).toEqual([]);
    views.project(snapshot, file.path, current.identifierStart, "fixture",
      new Map([[file.calls[0]!.id, new Set([save[0]!.id])]]));
    expect(contextCandidates(index, views, current).symbols).toEqual([save[0]]);
  });
});

describe("ProjectController.aiContext · real sources", () => {
  it("retains the failure exit and guarded output assignment in a long resolved dependency", async () => {
    const host = await fixture("int run(int& value) { return refresh(value); }", "run", {
      "refresh.cpp": [
        "int refresh(int& result) {",
        "  int status = begin();",
        "  if (status < 0) return -1;",
        "  int staged = 0;",
        "  // invisible note",
        "  inspect(staged, status);".repeat(40),
        "  if (!status) {",
        "    result = staged;",
        "  }",
        "  return status;",
        "}",
      ].join("\n"),
    });
    const bundle = await host.context();
    const result = contextBriefing({ signature: "int run(int& value)", complete: false, targets: [] }, bundle);
    expect(result.batch.indices).toEqual([0]);
    const text = result.plan.targets[0]!.code;
    expect(text).toMatch(/if \(status < 0\)\n\[.*:true\] return -1;/);
    expect(text).toMatch(/\[\.\.\.\][\s\S]*if \(!status\)\n\[.*:true\] result = staged;/);
    expect(text).toMatch(/\| join\] return status;$/);
    expect(text).not.toMatch(/invisible|refresh\.cpp/);
    expect(text.length).toBeLessThanOrEqual(1500);
  });

  it("reads the single implementation and type declaration, never the ambiguous overloads or initializer values", async () => {
    const host = await fixture("int run(const Packet& p) { choose(p.code); return save(p.code); }", "run", {
      "api.hpp": "struct Packet { int code; int initial = 737; }; int save(int code);",
      "save.cpp": "int save(int value){ if (value < 0) return 0; return value; }",
      "overloads.cpp": "void choose(int v) { int hidden = 404; } void choose(double v){ int hidden = 405; }",
    });
    const bundle = await host.context();
    expect(bundle.files.sort()).toEqual(["api.hpp", "save.cpp"]);
    expect(bundle.excerpts.map(t => [t.kind, t.name])).toEqual([
      ["function", "save"], ["type", "Packet"], ["unresolved", "choose"],
    ]);
    expect(bundle.excerpts[0]?.evidence.length).toBeGreaterThan(0);
    expect(bundle.excerpts[1]?.evidence).toEqual(["int code;"]);
    expect(bundle.excerpts[2]?.evidence).toEqual([]);
    expect(host.open).toHaveBeenCalledTimes(2);
    const message = contextBriefing({ signature: "int run(const Packet& p)", complete: false, targets: [] }, bundle);
    expect(message.batch.input).not.toMatch(/overloads\.cpp|save\.cpp|api\.hpp|hidden|737|404|405/);
    expect(await bundle.valid()).toBe(true);
    host.excludes.push("save.cpp");
    await expect(bundle.valid()).rejects.toMatchObject({ reason: "unsafe" });
  });

  it("invalidates old type context across A → B → A in the same document version", async () => {
    const text = "struct One { int value; }; struct Two { int count; };";
    const host = await fixture(text, "One");
    expect(host.controller.status().currentType).toBe("One");
    const first = await host.context();
    expect(first.excerpts.map(s => s.name)).toEqual(["One"]);
    host.position.offset = text.indexOf("value");
    host.controller.followType();
    expect(host.invalidate).not.toHaveBeenCalled();
    expect(await first.valid()).toBe(true);
    host.position.offset = text.indexOf("Two");
    host.controller.followType();
    expect(host.invalidate).toHaveBeenCalledTimes(1);
    expect(host.controller.status().currentType).toBe("Two");
    expect(await first.valid()).toBe(false);
    expect((await host.context()).excerpts.map(s => s.name)).toEqual(["Two"]);
    host.position.offset = text.indexOf("One");
    host.controller.followType();
    expect(host.invalidate).toHaveBeenCalledTimes(2);
    expect(await first.valid()).toBe(false);
  });

  it("refuses a changed dependency and honors exclusions before opening a source document", async () => {
    const host = await fixture("int run(){ return save(); }", "run", { "save.cpp": "int save(){return 5;}" });
    host.excludes.push("save.cpp");
    await expect(host.context()).rejects.toMatchObject({ reason: "unsafe" });
    expect(host.open).not.toHaveBeenCalled();
    host.excludes.length = 0;
    const bundle = await host.context();
    const dependency = host.docs.find(d => d.uri.fsPath.endsWith("save.cpp"))!;
    dependency.isDirty = true;
    await expect(bundle.valid()).rejects.toMatchObject({ reason: "unsafe" });
    dependency.isDirty = false;
    await writeFile(join(host.root, "save.cpp"), "int save(){return 7;}");
    await expect(bundle.valid()).rejects.toMatchObject({ reason: "unsafe" });
    host.workspace.isTrusted = false;
    expect(await bundle.valid()).toBe(false);
  });
});
