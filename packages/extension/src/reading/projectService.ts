import { randomUUID } from "node:crypto";
import { basename, isAbsolute, relative, sep } from "node:path";
import type * as vscode from "vscode";
import type { ProjectIndex, ProjectSymbol } from "@tracer/core/engine";
import type { Evidence } from "./projectViews";
import { readExternalHeader } from "./workspaceIndex";

type Api = typeof vscode;
type Item = vscode.CallHierarchyItem;
export type Definition = { uri: vscode.Uri; position: vscode.Position };

export function isLocal(uri: vscode.Uri) {
  return uri.scheme === "file" && !uri.authority && !uri.query && !uri.fragment &&
    isAbsolute(uri.fsPath) && !/^[/\\]{2}/.test(uri.fsPath);
}
export function pathIn(root: string, uri: vscode.Uri) {
  if (!isLocal(uri)) return;
  const path = relative(root, uri.fsPath);
  if (path && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)) return path.split(sep).join("/");
}

type QueryOptions = {
  timeoutMs?: number;
  onTimeout?: (method: string) => void;
  signal?: AbortSignal;
};
type HierarchyOptions = QueryOptions & { onUpdate?: (evidence: Evidence) => void };

export async function query<T>(api: Api, options: QueryOptions, name: string, ...args: unknown[]) {
  if (options.signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const timeoutMs = options.timeoutMs ?? 5000;
  try {
    return await Promise.race([
      api.commands.executeCommand<T>(name, ...args),
      new Promise<undefined>(resolve => {
        cancel = () => resolve(undefined);
        options.signal?.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(() => { resolve(undefined); options.onTimeout?.(name); }, timeoutMs);
      }),
    ]);
  } catch { return; }
  finally {
    clearTimeout(timer);
    if (cancel) options.signal?.removeEventListener("abort", cancel);
  }
}

export async function definitions(api: Api, doc: vscode.TextDocument, offset: number, options: QueryOptions = {}) {
  const locations = await query<(vscode.Location | vscode.LocationLink)[]>(api, options,
    "vscode.executeDefinitionProvider", doc.uri, doc.positionAt(offset));
  const unique = new Map<string, Definition>();
  for (const loc of locations?.slice(0, 100) ?? []) {
    const uri = "targetUri" in loc ? loc.targetUri : loc.uri;
    const position = ("targetUri" in loc ? loc.targetSelectionRange ?? loc.targetRange : loc.range).start;
    if (!isLocal(uri)) continue;
    unique.set(JSON.stringify([uri.toString(), position.line, position.character]), { uri, position });
  }
  return [...unique.values()];
}

/** Only associate language-service edges with exact, indexed UTF-16 call sites.
 * Never attribute a whole line of repeated calls to a single hierarchy result. */
export async function hierarchy(api: Api, root: string, doc: vscode.TextDocument, index: ProjectIndex,
  current: ProjectSymbol, valid: () => boolean, options: HierarchyOptions = {}) {
  const evidence: Evidence = new Map();
  const position = doc.positionAt(current.identifierStart);
  const entries = await query<Item[]>(api, options, "vscode.prepareCallHierarchy", doc.uri, position);
  const item = entries?.find(i => i.uri.toString() === doc.uri.toString() && i.selectionRange.contains(position));
  const active = () => !options.signal?.aborted && valid();
  if (!item || !active()) return evidence;
  const symbol = (other: Item) => {
    const path = pathIn(root, other.uri);
    if (!path) return;
    const selection = other.selectionRange;
    // Some providers select the qualified name, some only the identifier.
    // Accept a wider selection only if it contains one unambiguous identifier.
    const symbols = index.files.get(path)?.symbols;
    if (!symbols) return;
    let match: ProjectSymbol | undefined;
    for (const s of symbols) {
      if (s.kind !== "function" || s.identifierLine !== selection.start.line || s.identifierColumn === undefined) continue;
      if (s.identifierColumn === selection.start.character) return s;
      if (selection.start.line !== selection.end.line || s.identifierColumn <= selection.start.character ||
          s.identifierColumn >= selection.end.character) continue;
      if (match) return;
      match = s;
    }
    return match;
  };
  type Site = { id: string; pos: vscode.Position };
  const byCaller = new Map<string, Site[]>();
  let changed = false;
  const record = (from: ProjectSymbol, ranges: vscode.Range[], target?: ProjectSymbol) => {
    let calls = byCaller.get(from.id);
    if (!calls) {
      calls = [];
      for (const c of index.outgoing(from.id)) {
        if (c.path !== from.path || c.calleeLine === undefined || c.calleeColumn === undefined) continue;
        calls.push({ id: c.id, pos: new api.Position(c.calleeLine, c.calleeColumn) });
      }
      calls.sort((a, b) => a.pos.compareTo(b.pos));
      byCaller.set(from.id, calls);
    }
    for (const range of ranges.slice(0, 1000)) {
      let left = 0;
      let right: number = calls.length;
      while (left < right) {
        const mid = (left + right) >>> 1;
        if (calls[mid]?.pos.isBefore(range.start)) left = mid + 1;
        else right = mid;
      }
      const call = calls[left];
      const next = calls[left + 1];
      const inRange = (site: Site) => range.isEmpty ? site.pos.isEqual(range.start) : site.pos.isBefore(range.end);
      if (!call || !inRange(call) || (next && inRange(next))) continue;
      const ids = evidence.get(call.id);
      // Outside the indexed scope the service can disprove a local name match, not create one.
      const id = target?.id ?? "";
      if (ids?.has(id)) continue;
      evidence.set(call.id, new Set(ids).add(id));
      changed = true;
    }
  };
  const publish = () => {
    if (changed && active()) options.onUpdate?.(new Map(evidence));
    changed = false;
  };
  // cpptools can queue both directions on one server. Submit the usually
  // cheaper outgoing query first; either response can update the static graph.
  const outgoing = query<vscode.CallHierarchyOutgoingCall[]>(api, options, "vscode.provideOutgoingCalls", item)
    .then(edges => {
      if (!active()) return;
      for (const edge of edges?.slice(0, 1000) ?? []) record(current, edge.fromRanges, symbol(edge.to));
      publish();
    });
  const incoming = query<vscode.CallHierarchyIncomingCall[]>(api, options, "vscode.provideIncomingCalls", item)
    .then(edges => {
      if (!active()) return;
      for (const edge of edges?.slice(0, 1000) ?? []) {
        const caller = symbol(edge.from);
        if (caller) record(caller, edge.fromRanges, current);
      }
      publish();
    });
  await Promise.allSettled([outgoing, incoming]);
  return evidence;
}

export function outsideWorkspace(api: Api, uri: vscode.Uri) {
  return isLocal(uri) && !api.workspace.getWorkspaceFolder(uri) &&
    !api.workspace.workspaceFolders?.some(f => f.uri.scheme === "file" &&
      (!relative(f.uri.fsPath, uri.fsPath) || pathIn(f.uri.fsPath, uri)));
}

/** A single-use provider. The virtual URI contains no path or source material.
 * Registration and the originating navigation capability expire after opening. */
export async function previewHeader(api: Api, target: Definition, column: vscode.ViewColumn,
  en: boolean, valid: () => boolean) {
  const allowed = () => valid() && api.workspace.isTrusted && !api.env.remoteName && outsideWorkspace(api, target.uri);
  if (!allowed()) return false;
  const scheme = "code-reader-header";
  const uri = api.Uri.from({ scheme, path: "/" + randomUUID() + "/" +
    (en ? "External · read-only · " : "工作区外 · 只读 · ") + basename(target.uri.fsPath) });
  const provider = api.workspace.registerTextDocumentContentProvider(scheme, {
    async provideTextDocumentContent(request) {
      if (request.toString() !== uri.toString() || !allowed()) return;
      const contents = await readExternalHeader(target.uri.fsPath);
      if (allowed()) return contents;
    },
  });
  try {
    const doc = await api.workspace.openTextDocument(uri);
    if (!allowed() || !doc.validatePosition(target.position).isEqual(target.position)) return false;
    await api.window.showTextDocument(doc, { viewColumn: column, preview: true,
      selection: new api.Range(target.position, target.position) });
    return true;
  } catch { return false; }
  finally { provider.dispose(); }
}
