import { resolve } from "node:path";
import type * as vscode from "vscode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostEvent } from "@tracer/core";
import { createReadingDocument, type Engine } from "@tracer/core/engine";
import { ElixirOutline } from "../src/reading/elixir";
import { readProjectFile } from "../src/reading/indexFiles";
import type * as indexFiles from "../src/reading/indexFiles";
import { ReadingSession, stampOf, type Source } from "../src/reading/session";

vi.mock("../src/reading/indexFiles", async importOriginal => ({
  ...await importOriginal<typeof indexFiles>(),
  readProjectFile: vi.fn(async () => "local"),
}));

const lines = ["defmodule Demo do", "  def run, do: save()", "  def save, do: :ok", "  def load, do: run()", "end"];
const text = lines.join("\n");
function uri(path: string) {
  return { scheme: "file", fsPath: resolve(path), toString: () => "file:///" + path };
}
const file = uri("demo/demo.ex");
const foreign = uri("other/demo.ex");
class Position {
  constructor(readonly line: number, readonly character: number) {}
  isEqual(p: Position) { return p.line === this.line && p.character === this.character; }
}
const offsetAt = (p: Position) => Math.min(text.length, lines.slice(0, p.line).join("\n").length +
  Number(p.line > 0) + Math.min(lines[p.line]?.length ?? 0, p.character));
function positionAt(n: number) {
  const rows = text.slice(0, n).split("\n");
  return new Position(rows.length - 1, rows.at(-1)?.length ?? 0);
}
function range(line: number, first: number, last: number, endLine = line) {
  const start = new Position(line, first), end = new Position(endLine, last);
  return { start, end, isEmpty: start.isEqual(end),
    contains: (r: { start: Position; end: Position }) => offsetAt(start) <= offsetAt(r.start) && offsetAt(r.end) <= offsetAt(end) };
}
const callable = (name: string, line: number) => ({ name, kind: 11, children: [],
  range: range(line, 2, lines[line]?.length ?? 0), selectionRange: range(line, 6, 6 + name.length) });
const run = callable("run", 1), save = callable("save", 2), load = callable("load", 3);
const unit = { kind: 1, name: "Demo", range: range(0, 0, 3, 4), selectionRange: range(0, 10, 14), children: [load, run, save] };
const item = (symbol: typeof run, document = file) => ({ uri: document, selectionRange: symbol.selectionRange });
const source: Source = { uri: file.toString(), version: 1, offset: 0, language: "elixir", path: "demo.ex", read: () => text };

function fixture() {
  const doc = { uri: file, languageId: "elixir", isClosed: false, version: 1, offsetAt, positionAt };
  const settings: Record<string, unknown> = { "calls.timeoutMs": 1000 };
  const workspace = { isTrusted: true, textDocuments: [doc],
    getWorkspaceFolder: () => ({ uri: uri("demo") }),
    getConfiguration: () => ({ get: (k: string, fallback: unknown) => settings[k] ?? fallback }) };
  const env = { remoteName: undefined as string | undefined };
  const replies: Record<string, unknown> = {
    "vscode.executeDocumentSymbolProvider": [unit],
    "vscode.prepareCallHierarchy": [item(run)],
    "vscode.provideOutgoingCalls": [
      { to: item(save), fromRanges: [range(1, 15, 19)] },
      { to: item(load, foreign), fromRanges: [range(1, 15, 19)] },
      { to: item(run), fromRanges: [range(3, 16, 19)] },
    ],
    "vscode.provideIncomingCalls": [{ from: item(load), fromRanges: [range(3, 16, 19)] }],
  };
  const executeCommand = vi.fn(async (key: string) => replies[key]);
  const api = { workspace, env, SymbolKind: { Function: 11, Method: 5 }, commands: { executeCommand } } as unknown as typeof vscode;
  const update = vi.fn();
  const outline = new ElixirOutline(api, source, false, update);
  const session = new ReadingSession(s => createReadingDocument({} as Engine, s.path, s.read(), s.language),
    hostEvent, false, undefined, (s, en, emit) => new ElixirOutline(api, s, en, emit));
  return { doc, settings, workspace, env, replies, executeCommand, update, outline, session };
}

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe("Elixir file reader", () => {
  it("immediately degrades to file reading, then exposes validated symbol ranges with no AI or flow", async () => {
    const { session, executeCommand } = fixture();
    session.move(source);
    await Promise.resolve();
    await Promise.resolve();
    expect(session.status().snapshot?.notice).toContain("当前语言暂不支持函数内控制流图");
    await vi.waitFor(() => expect(session.status().snapshot?.symbols).toHaveLength(4));
    const snapshot = session.status().snapshot;
    if (!snapshot) throw new Error("Missing snapshot");
    expect(snapshot.symbols.map(s => s.name)).toEqual(["Demo", "run", "save", "load"]);
    expect(snapshot).toMatchObject({ diagram: null, canWalk: false });
    expect(session.summaryContext()).toBeUndefined();
    const node = snapshot.symbols[1];
    if (!node) throw new Error("Missing run()");
    const start = text.indexOf("run");
    const stamp = stampOf(snapshot);
    expect(session.reveal({ ...stamp, nodeId: node.nodeId })).toMatchObject({ start, end: start + 3 });
    expect(session.reveal({ ...stamp, nodeId: "ex-999" })).toBeUndefined();
    session.move({ ...source, offset: start });
    expect(executeCommand).toHaveBeenCalledTimes(1);
    session.move({ ...source, offset: start }, "reveal");
    await vi.waitFor(() => expect(session.summary(start)).toContain("同文件被调用函数 · save L3"));
    expect(session.summary(start)).toContain("同文件调用者 · load L4");
    expect(session.summary(start)).not.toMatch(/被调用函数.*(load|run)/);
    expect(session.summary(start)).toContain("当前语言暂不支持函数内控制流图");
    expect(session.status().snapshot?.symbols[1]?.summary).toBe(session.summary(start));
    expect(executeCommand).toHaveBeenCalledTimes(4);
    session.hide();
    expect(session.reveal({ ...stamp, nodeId: node.nodeId })).toBeUndefined();
    session.dispose();
  });

  it("accepts flat results only from this document and rejects duplicate or clamped selections", async () => {
    const { outline, update, replies } = fixture();
    const flat = { name: "run", kind: 11, location: { uri: file, range: run.selectionRange } };
    replies["vscode.executeDocumentSymbolProvider"] = [
      { ...flat, name: "outside", location: { uri: foreign, range: save.selectionRange } },
      { ...load, selectionRange: range(3, 3, 9999) }, flat, run, { ...save, selectionRange: run.selectionRange },
    ];
    await outline.load();
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      symbols: [expect.objectContaining({ name: "run", line: 2 })],
    }));
    outline.dispose();
  });

  it("does not query language services for untrusted, remote, excluded or static-only documents", async () => {
    const { outline, workspace, env, settings, executeCommand } = fixture();
    workspace.isTrusted = false;
    await outline.load();
    workspace.isTrusted = true;
    env.remoteName = "remote";
    await outline.load();
    env.remoteName = undefined;
    settings["calls.providerMode"] = "static-only";
    await outline.load();
    delete settings["calls.providerMode"];
    expect(readProjectFile).not.toHaveBeenCalled();
    vi.mocked(readProjectFile).mockResolvedValueOnce(undefined);
    await outline.load();
    expect(executeCommand).not.toHaveBeenCalled();
    outline.dispose();
  });

  it("ignores late symbol responses and cancels pending hierarchy requests when the panel closes", async () => {
    vi.useFakeTimers();
    const { replies, outline, update, doc } = fixture();
    replies["vscode.executeDocumentSymbolProvider"] = new Promise(resolve => setTimeout(() => resolve([unit]), 2000));
    const request = outline.load();
    await vi.advanceTimersByTimeAsync(1100);
    await request;
    await vi.advanceTimersByTimeAsync(1000);
    expect(update).not.toHaveBeenCalled();
    replies["vscode.executeDocumentSymbolProvider"] = [unit];
    await outline.load();
    replies["vscode.provideIncomingCalls"] = new Promise(() => undefined);
    const pending = outline.inspect(text.indexOf("run"));
    await vi.advanceTimersByTimeAsync(10);
    outline.dispose();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(update).toHaveBeenCalledTimes(1);
    const another = fixture();
    const late = another.outline.load();
    another.doc.version = doc.version + 1;
    await late;
    expect(another.update).not.toHaveBeenCalled();
  });

  it("declines ambiguous hierarchy roots and does not infer calls from symbol names", async () => {
    const { replies, outline, executeCommand, update } = fixture();
    await outline.load();
    replies["vscode.prepareCallHierarchy"] = [item(run), item(run)];
    await outline.inspect(text.indexOf("run"));
    expect(executeCommand).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);
    expect(outline.hover(text.indexOf("run"))).not.toContain("调用者");
    outline.dispose();
  });
});
