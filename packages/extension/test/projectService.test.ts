import type * as vscode from "vscode";
import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildProjectIndex, Engine, parseProjectFile, type ProjectIndex } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { definitions, hierarchy } from "../src/reading/projectService";

class Position {
  constructor(readonly line: number, readonly character: number) {}
  compareTo(other: Position) { return this.line - other.line || this.character - other.character; }
  isEqual(other: Position) { return this.compareTo(other) === 0; }
  isBefore(other: Position) { return this.compareTo(other) < 0; }
}
function range(line: number, start: number, end: number) {
  return { start: new Position(line, start), end: new Position(line, end), isEmpty: start === end,
    contains: (p: Position) => p.line === line && start <= p.character && p.character <= end };
}
const root = resolve("service-test");
const uri = { scheme: "file", authority: "", fsPath: resolve(root, "sample.cpp"), toString: () => "sample.cpp" };
const text = "void save(){}\nvoid load(){ save(); save(); }\nvoid run(){ load(); }";
const document = { uri, positionAt: (offset: number) => {
  const lines = text.slice(0, offset).split("\n");
  return new Position(lines.length - 1, lines.at(-1)!.length);
} } as unknown as vscode.TextDocument;
const item = (line: number, start = 5) => ({ uri, selectionRange: range(line, start, start + 4) });
let index: ProjectIndex;
beforeAll(async () => {
  const engine = await Engine.create(nodeWasm);
  index = buildProjectIndex([await parseProjectFile(engine, "sample.cpp", text, "cpp")]);
});
afterEach(() => { vi.useRealTimers(); });

function service(incoming: number, outgoing: number, broad = false) {
  vi.useFakeTimers();
  const executeCommand = vi.fn(async (name: string) => {
    if (name === "vscode.prepareCallHierarchy") return [item(1)];
    const up = name === "vscode.provideIncomingCalls";
    await new Promise(resolve => setTimeout(resolve, up ? incoming : outgoing));
    if (name === "vscode.executeDefinitionProvider") return [{ targetUri: uri, targetRange: range(0, 0, 12),
      targetSelectionRange: range(0, 5, 9) }];
    return up ? [{ from: item(2), fromRanges: [range(2, 12, 16)] }] :
      [{ to: item(0), fromRanges: broad ? [range(1, 13, 27)] : [range(1, 13, 17), range(1, 21, 25)] }];
  });
  return { Position, commands: { executeCommand } } as unknown as typeof vscode;
}

describe("C++ language service · late results", () => {
  it("publishes the fast direction first and accepts a slower response after 800 ms", async () => {
    const updates: number[] = [];
    const request = hierarchy(service(1800, 35), root, document, index, index.matches("load")[0]!,
      () => true, { onUpdate: refs => updates.push(refs.size) });
    await vi.advanceTimersByTimeAsync(100);
    expect(updates).toEqual([2]);
    await vi.advanceTimersByTimeAsync(1800);
    const result = await request;
    expect(result.size).toBe(3);
    expect(updates).toEqual([2, 3]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps matching incoming calls when the other direction times out", async () => {
    const slow: string[] = [];
    const request = hierarchy(service(30, 9000), root, document, index, index.matches("load")[0]!,
      () => true, { timeoutMs: 2400, onTimeout: method => slow.push(method) });
    await vi.advanceTimersByTimeAsync(2500);
    const result = await request;
    expect(result.size).toBe(1);
    expect(slow).toEqual(["vscode.provideOutgoingCalls"]);
    await vi.advanceTimersByTimeAsync(9000);
    expect(result.size).toBe(1);
  });
  it("never publishes a late response after switching documents", async () => {
    const updates: number[] = [];
    let current = true;
    const request = hierarchy(service(1250, 50), root, document, index, index.matches("load")[0]!,
      () => current, { onUpdate: refs => updates.push(refs.size) });
    await vi.advanceTimersByTimeAsync(150);
    current = false;
    await vi.advanceTimersByTimeAsync(1300);
    await request;
    expect(updates).toEqual([2]);
  });
  it("does not assign a broad range to multiple same-line calls", async () => {
    const request = hierarchy(service(100, 150, true), root, document, index, index.matches("load")[0]!, () => true);
    await vi.advanceTimersByTimeAsync(200);
    expect((await request).size).toBe(1);
  });
  it("allows slow definition startup and honors the target identifier", async () => {
    const request = definitions(service(0, 3400), document, text.indexOf("save();"));
    await vi.advanceTimersByTimeAsync(3500);
    expect((await request)[0]?.position.character).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
  });
});
