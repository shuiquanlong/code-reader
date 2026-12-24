import type * as vscode from "vscode";
import type { ReadingSnapshot } from "@tracer/core";
import { projectFamily, readProjectFile } from "./indexFiles";
import { isLocal, pathIn, query } from "./projectService";
import type { Source } from "./session";

type Api = typeof vscode;
type SymbolRow = {
  name: string; kind: string; callable: boolean;
  start: number; end: number; line: number; body: vscode.Range;
  details?: string;
};
type Outline = Pick<ReadingSnapshot, "symbols" | "sources" | "notice">;
type Update = (view: Outline) => void;
export type ElixirProvider = (source: Source, en: boolean, update: Update) => ElixirOutline;
export const elixirNotice = (en: boolean) => en ?
  "Function flow is not available for this language." : "当前语言暂不支持函数内控制流图。";

function offsets(doc: vscode.TextDocument, range: vscode.Range) {
  if (!range?.start || !range.end || range.isEmpty) return;
  const start = doc.offsetAt(range.start), end = doc.offsetAt(range.end);
  if (start < end && doc.positionAt(start).isEqual(range.start) && doc.positionAt(end).isEqual(range.end)) return { start, end };
}

/** Elixir has no local function model. Keep service results separate from the
 * project index, flow graph, walkthrough and every model request. */
export class ElixirOutline {
  private readonly pending = new AbortController();
  private calls?: AbortController;
  private rows: SymbolRow[] = [];
  private partial = false;
  private doc?: vscode.TextDocument;
  private timeoutMs = 5000;
  private folder?: vscode.WorkspaceFolder;

  constructor(private api: Api, private source: Source, private en: boolean, private update: Update) {}

  dispose() {
    this.pending.abort();
    this.calls?.abort();
  }

  private valid(doc: vscode.TextDocument) {
    const { workspace, env } = this.api;
    return !this.pending.signal.aborted && workspace.isTrusted && !env.remoteName && !doc.isClosed &&
      doc.version === this.source.version && doc.languageId === "elixir" && doc.uri.toString() === this.source.uri &&
      workspace.getWorkspaceFolder(doc.uri)?.uri.toString() === this.folder?.uri.toString() &&
      workspace.getConfiguration("codeReader", doc.uri).get("calls.providerMode", "lsp-with-static-fallback") === "lsp-with-static-fallback";
  }

  async load() {
    const { workspace, SymbolKind } = this.api;
    const doc = workspace.textDocuments.find(d => d.uri.toString() === this.source.uri);
    if (!doc || !isLocal(doc.uri)) return;
    const folder = this.folder = workspace.getWorkspaceFolder(doc.uri);
    if (!folder || !isLocal(folder.uri) || !this.valid(doc)) return;
    const root = folder.uri.fsPath, path = pathIn(root, doc.uri);
    if (!path || projectFamily(path) !== "elixir") return;
    const config = workspace.getConfiguration("codeReader", doc.uri);
    const duration = config.get<number>("calls.timeoutMs", 5000);
    if (Number.isInteger(duration)) this.timeoutMs = Math.max(1000, Math.min(15000, duration));
    const excluded = config.get<string[]>("index.excludeGlobs", []);
    if (await readProjectFile(root, path, excluded) === undefined || !this.valid(doc)) return;
    const result = await query<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(this.api,
      { signal: this.pending.signal, timeoutMs: this.timeoutMs }, "vscode.executeDocumentSymbolProvider", doc.uri);
    if (!Array.isArray(result) || !this.valid(doc)) return;

    // Some providers expose both shapes. Prefer the precise selection but
    // check any supplied URI, and never trust clamped out-of-document ranges.
    const stack = result.slice(0, 1000).reverse();
    this.partial = result.length > stack.length;
    const seen = new Set<number>();
    let budget = 1000;
    while (stack.length && budget-- > 0 && this.rows.length < 300) {
      const item = stack.pop();
      if (!item || ("location" in item && item.location?.uri?.toString() !== this.source.uri)) continue;
      if ("children" in item && Array.isArray(item.children)) {
        const take = Math.min(item.children.length, budget - stack.length);
        if (item.children.length > take) this.partial = true;
        stack.push(...item.children.slice(0, take).reverse());
      }
      const body = "range" in item ? item.range : item.location.range;
      const range = "selectionRange" in item ? item.selectionRange : body;
      const span = offsets(doc, range);
      if (!span || !offsets(doc, body) || !body.contains(range) || seen.has(span.start)) continue;
      if (typeof item.name !== "string") continue;
      const name = item.name.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 120);
      if (!name) continue;
      seen.add(span.start);
      const callable = item.kind === SymbolKind.Function || item.kind === SymbolKind.Method;
      const kind = callable ? this.en ? "Function" : "函数" : this.en ? "Symbol" : "符号";
      // Flat providers often supply a whole function as the location.
      const end = range.start.line === range.end.line && span.end - span.start <= 160 ? span.end : span.start;
      this.rows.push({ ...span, end, name, kind, callable, line: range.start.line + 1, body });
    }
    this.partial ||= stack.length > 0;
    if (!this.rows.length || !this.valid(doc)) return;
    this.doc = doc;
    this.rows.sort((a, b) => a.start - b.start);
    this.publish();
  }

  private summary(row: SymbolRow) {
    return [row.name + " · L" + row.line, row.details, elixirNotice(this.en)].filter(Boolean).join("\n");
  }

  hover(offset: number) {
    const row = this.rows.find(r => r.start <= offset && offset < Math.max(r.end, r.start + 1));
    return row ? this.summary(row) : elixirNotice(this.en);
  }

  private publish() {
    const note = this.en ? "Select a function for same-file service hints." : "点击函数可查看语言服务返回的同文件调用提示。";
    const nodeId = (row: SymbolRow) => "ex-" + row.start;
    this.update({
      notice: [elixirNotice(this.en), this.partial ? this.en ? "Partial list." : "仅显示部分符号。" : "", note].join(" "),
      symbols: this.rows.map(row => ({ nodeId: nodeId(row), name: row.name, kind: row.kind, line: row.line, summary: this.summary(row) })),
      sources: this.rows.map(row => ({ nodeId: nodeId(row), calls: [],
        spans: [{ spanIndex: 0, start: row.start, end: row.end, line: row.line, text: row.name }] })),
    });
  }

  /** Only an explicit jump from the outline requests a hierarchy. No guessed
   * name matches, cross-file jumps, additional document opens or call counts. */
  async inspect(offset: number) {
    this.calls?.abort();
    const doc = this.doc, current = this.rows.find(r => r.start === offset);
    if (!doc || !current?.callable || current.details || !this.valid(doc)) return;
    this.calls = new AbortController();
    const options = { signal: this.calls.signal, timeoutMs: this.timeoutMs };
    const active = () => !options.signal.aborted && this.valid(doc);
    const match = (item: vscode.CallHierarchyItem) => {
      if (item?.uri?.toString() !== this.source.uri) return;
      const span = offsets(doc, item.selectionRange);
      return span && this.rows.find(r => r.callable && r.start === span.start && r.end === span.end);
    };
    const candidates = await query<vscode.CallHierarchyItem[]>(this.api, options, "vscode.prepareCallHierarchy",
      doc.uri, doc.positionAt(offset));
    if (!active() || !Array.isArray(candidates) || candidates.length > 100) return;
    const entry = candidates.filter(item => match(item) === current);
    if (entry.length !== 1) return;
    const [outgoing, incoming] = await Promise.all([
      query<vscode.CallHierarchyOutgoingCall[]>(this.api, options, "vscode.provideOutgoingCalls", entry[0]),
      query<vscode.CallHierarchyIncomingCall[]>(this.api, options, "vscode.provideIncomingCalls", entry[0]),
    ]);
    if (!active()) return;
    const inside = (caller: SymbolRow, ranges: vscode.Range[]) => Array.isArray(ranges) &&
      ranges.slice(0, 100).some(r => offsets(doc, r) && caller.body.contains(r));
    const callers = new Set<string>(), callees = new Set<string>();
    for (const edge of outgoing?.slice(0, 100) ?? []) {
      const target = match(edge.to);
      if (target && inside(current, edge.fromRanges)) callees.add(target.name + " L" + target.line);
    }
    for (const edge of incoming?.slice(0, 100) ?? []) {
      const caller = match(edge.from);
      if (caller && inside(caller, edge.fromRanges)) callers.add(caller.name + " L" + caller.line);
    }
    const hint = (list: Set<string>, label: string) => list.size ? label + " · " + [...list].slice(0, 5).join(", ") : "";
    const details = [hint(callers, this.en ? "Same-file callers" : "同文件调用者"),
      hint(callees, this.en ? "Same-file callees" : "同文件被调用函数")].filter(Boolean).join("\n");
    if (details) {
      current.details = details;
      this.publish();
    }
  }
}
