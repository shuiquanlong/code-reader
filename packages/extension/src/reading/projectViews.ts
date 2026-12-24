import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { ProjectEdge, ProjectGraph, ProjectLink, ProjectNode, ProjectState, ReadingSnapshot } from "@tracer/core";
import type { ProjectCall, ProjectIndex, ProjectSymbol } from "@tracer/core/engine";
import { ClassRelations, type ClassPair } from "./classRelations";

export type Destination = { path: string; start: number; end: number; symbol?: ProjectSymbol; call?: ProjectCall };
export type Evidence = Map<string, Set<string>>;
export type View = "calls" | "map" | "classes";
const token = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const clip = (s: string) => s.length > 1800 ? s.slice(0, 1799) + "…" : s;
const symbolIds = new WeakMap<ProjectSymbol, string>();
function symbolId(s: ProjectSymbol) {
  let id = symbolIds.get(s);
  if (!id) { id = token("symbol:" + s.id); symbolIds.set(s, id); }
  return id;
}
const classId = (s: ProjectSymbol) => "class-" + symbolId(s);
const fileId = (path: string) => token("file:" + path);
const folderId = (path: string) => token("dir:" + path);
const site = (s: ProjectCall | ProjectSymbol) => clip(s.path + ":" + s.line);
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

class Graph {
  readonly data: ProjectGraph = { nodes: [], edges: [], partial: false };
  private ids = new Set<string>();
  private edges = new Map<string, ProjectEdge>();
  constructor(private readonly destinations: Map<string, Destination>) {}
  get full() { return this.ids.size >= 100; }

  add(node: ProjectNode, destination?: Destination) {
    if (this.ids.has(node.id)) return true;
    if (this.full) { this.data.partial = true; return false; }
    this.ids.add(node.id);
    this.data.nodes.push(node);
    if (destination) this.destinations.set(node.id, destination);
    return true;
  }
  connect(from: string, to: string, kind: ProjectEdge["kind"], label?: string) {
    if (!this.ids.has(from) || !this.ids.has(to)) return;
    const id = from + "-" + kind + "-" + to;
    const existing = this.edges.get(id);
    if (existing) return existing;
    if (this.edges.size >= 400) { this.data.partial = true; return; }
    const edge: ProjectEdge = { id, from, to, kind, label };
    this.edges.set(id, edge);
    this.data.edges.push(edge);
    return edge;
  }
  // Only mark back edges in the visible subgraph. Candidate edges aren't proven recursion.
  finish() {
    const adjacent = new Map<string, ProjectEdge[]>();
    for (const edge of this.edges.values()) {
      if (edge.kind === "contains" || edge.kind === "candidate") continue;
      const list = adjacent.get(edge.from) ?? [];
      list.push(edge);
      adjacent.set(edge.from, list);
    }
    const visiting = new Set<string>();
    const done = new Set<string>();
    function visit(id: string) {
      if (done.has(id)) return;
      visiting.add(id);
      for (const edge of adjacent.get(id) ?? []) {
        if (visiting.has(edge.to)) edge.recursive = true;
        else visit(edge.to);
      }
      visiting.delete(id);
      done.add(id);
    }
    for (const id of this.ids) visit(id);
    return this.data;
  }
}

/** Opaque ids are only valid for the nodes and links rendered by this projection. */
export class ProjectViews {
  readonly destinations = new Map<string, Destination>();
  readonly calls = new Map<string, ProjectCall>();
  private relations?: ClassRelations;
  private readonly indexId = randomUUID();
  private readonly toggles = { classes: new Map<string, boolean>(), calls: new Map<string, boolean>(), map: new Map<string, boolean>() };
  private readonly directories = new Map<string, Set<string>>();
  private readonly dependents = new Map<string, Set<string>>();
  private readonly prototypes = new Map<string, ProjectSymbol>();
  private readonly partial: boolean;
  private evidence: Evidence = new Map();
  private confirmed = new Map<string, ProjectCall[]>();
  private counts = new Map<string, string>();
  private en = false;

  constructor(readonly index: ProjectIndex, skipped = 0, previous?: ProjectViews) {
    if (previous) {
      this.toggles.calls = new Map(previous.toggles.calls);
      this.toggles.map = new Map(previous.toggles.map);
      this.toggles.classes = new Map(previous.toggles.classes);
    }
    let partial = !!skipped;
    for (const file of index.files.values()) {
      partial ||= file.partial;
      for (const symbol of file.symbols) {
        if (symbol.definition || symbol.kind !== "function") continue;
        const definition = index.canonical(symbol.id);
        if (definition === symbol.id) continue;
        const previous = this.prototypes.get(definition);
        if (!previous || (!previous.comment && symbol.comment)) this.prototypes.set(definition, symbol);
      }
      for (let path = file.path; path; path = parent(path)) {
        const directory = parent(path);
        const children = this.directories.get(directory) ?? new Set<string>();
        if (children.has(path)) break;
        children.add(path);
        this.directories.set(directory, children);
      }
      for (const inc of file.includes) {
        const to = index.include(inc);
        if (!to) continue;
        const refs = this.dependents.get(to) ?? new Set<string>();
        refs.add(file.path);
        this.dependents.set(to, refs);
      }
    }
    this.partial = partial;
  }

  toggle(view: View, id?: string, expanded = true) {
    if (id) this.toggles[view].set(id, expanded);
    else this.toggles[view].clear();
  }

  targets(call: ProjectCall) {
    const ids = this.evidence.get(call.id);
    if (!ids) return this.index.resolve(call);
    const candidates = Array.from(ids, id => this.index.symbols.get(id)).filter((s): s is ProjectSymbol => !!s);
    return { target: ids.size === 1 ? candidates[0] : undefined, candidates };
  }

  hasVirtualChoices(call: ProjectCall) {
    const inferred = this.index.resolve(call);
    return !this.evidence.has(call.id) && inferred.via === "virtual" && inferred.candidates.length > 1;
  }

  virtualLabel(symbol: ProjectSymbol) {
    return symbol.definition ? (this.en ? "Possible implementation" : "候选实现") :
      (this.en ? "Virtual declaration" : "虚函数声明");
  }

  private incoming(s: ProjectSymbol) {
    const id = this.index.canonical(s.id);
    const refs = this.index.incoming(id);
    if (!this.evidence.size) return refs;
    return refs.filter(c => !this.evidence.has(c.id)).concat(this.confirmed.get(id) ?? []);
  }

  private stats(s: ProjectSymbol) {
    const id = this.index.canonical(s.id);
    // Many links on a page may lead to the same hot function. Its counts are
    // stable for this projection, including the current language-service evidence.
    const cached = this.counts.get(id);
    if (cached) return cached;
    const refs = this.incoming(s);
    const callers = new Set<string>(), files = new Set<string>();
    for (const call of refs) {
      if (call.caller) callers.add(call.caller);
      files.add(call.path);
    }
    const outgoing = this.index.outgoing(s.id);
    let unknown = 0;
    for (const call of outgoing) if (!this.targets(call).target) unknown++;
    const counts = this.en ? `Resolved incoming · ${callers.size} callers · ${refs.length} sites · ${files.size} files · Outgoing ${outgoing.length} (${unknown} unresolved)` :
      `已解析上游 ${callers.size} 个调用者 · ${refs.length} 个调用点 · ${files.size} 个文件 · 下游 ${outgoing.length} 处（出向未解析 ${unknown}）`;
    this.counts.set(id, counts);
    return counts;
  }
  private hint(s: ProjectSymbol) {
    const prototype = this.prototypes.get(s.id);
    const parts = [site(s), s.signature, s.comment, ...(s.members ?? [])];
    if (s.kind === "function") parts.push(this.stats(s));
    if (prototype) {
      parts.push((this.en ? "Declaration · " : "声明 · ") + site(prototype), prototype.signature);
      if (prototype.comment !== s.comment) parts.push(prototype.comment);
    }
    return clip(parts.filter(Boolean).join("\n"));
  }
  private scope() {
    return this.partial ? (this.en ? "Partial" : "部分结果") : (this.en ? "Indexed" : "已索引范围");
  }
  private candidateKind(c: ProjectCall) {
    if (!this.evidence.has(c.id)) {
      switch (this.index.resolve(c).via) {
        case "virtual": return this.en ? "Virtual dispatch candidate" : "虚调用候选";
        case "callback": return this.en ? "Callback candidate" : "回调候选";
        case "member": return this.en ? "Member candidate" : "成员候选";
        case "name": return this.en ? "Name candidate" : "同名候选";
        case "import": return this.en ? "Import candidate" : "导入候选";
      }
    }
    return this.en ? "Candidates" : "候选";
  }
  callHint(c: ProjectCall) {
    const { target, candidates } = this.targets(c);
    const origin = this.evidence.has(c.id) ? (this.en ? "Language service" : "语言服务") : (this.en ? "Inferred" : "语法推断");
    const inferred = this.index.resolve(c);
    const passing = inferred.callbacks && (!this.evidence.has(c.id) || target && target.id === inferred.target?.id) ?
      [(this.en ? "Callback argument only · " : "仅传入回调，未计作调用 · ") + inferred.callbacks.join(", ")] : [];
    return clip([this.scope() + " · " + origin, ...passing, target ? this.hint(target) : candidates.length ?
      [this.candidateKind(c) + " × " + candidates.length,
        ...candidates.slice(0, 6).map(s => (inferred.via === "virtual" ? this.virtualLabel(s) + " · " : "") +
          s.signature + " · " + site(s))].join("\n") :
      this.en ? "Unresolved in this workspace" : "目标未在当前工作区解析"].join("\n"));
  }

  hover(path: string, offset: number, word?: string) {
    const call = this.index.callAt(path, offset);
    if (call && call.calleeStart <= offset && offset < call.calleeEnd) return this.callHint(call);
    const s = this.index.at(path, offset);
    if (s && s.identifierStart <= offset && offset < s.identifierEnd) return clip(this.scope() + "\n" + this.hint(s));
    if (word) {
      const types = this.index.matches(word).filter(s => s.kind === "type");
      if (types.length) return clip([this.scope() + (this.en ? " · Type inference" : " · 类型 · 语法推断"),
        ...types.slice(0, 4).map(s => this.hint(s))].join("\n"));
    }
  }

  private addSymbol(graph: Graph, s: ProjectSymbol, expanded?: boolean) {
    return graph.add({
      id: symbolId(s), kind: s.kind, label: clip(s.qualified), detail: site(s), hint: this.hint(s),
      badge: s.definition ? undefined : this.en ? "Declaration" : "声明",
      openable: true, definition: !s.definition, expandable: expanded !== undefined, expanded,
    }, { path: s.path, start: s.identifierStart, end: s.identifierEnd, symbol: s });
  }

  private callGraph(current?: ProjectSymbol) {
    const graph = new Graph(this.destinations);
    if (!current || current.kind !== "function") {
      graph.data.caption = this.en ? "Place the cursor in an indexed function." : "请将光标放入已索引的函数。";
      return graph.data;
    }
    graph.data.current = symbolId(current);
    graph.data.caption = this.scope() + " · " + this.stats(current);
    graph.data.partial = this.partial;
    const queue: ProjectSymbol[] = [];
    const visible = new Set<string>();
    const add = (s: ProjectSymbol) => {
      // Check cheap raw identities before computing display ids, tooltips or
      // statistics. A hub may have thousands of callers outside the viewport.
      if (visible.has(s.id)) return true;
      if (graph.full) { graph.data.partial = true; return false; }
      const expanded = this.toggles.calls.get(symbolId(s)) ?? (s === current);
      if (!this.addSymbol(graph, s, expanded)) return false;
      visible.add(s.id);
      if (expanded) queue.push(s);
      return true;
    };
    add(current);
    const seen = new Set<string>();
    const counts = new Map<string, number>();
    for (const s of queue) {
      const tentative = this.index.possibleIncoming(s.id);
      for (const refs of [this.index.outgoing(s.id), this.incoming(s), tentative]) for (const c of refs) {
        if (refs === tentative && this.evidence.has(c.id)) continue;
        // Continue counting later sites of already displayed callers.
        if (graph.full && !visible.has(c.caller)) { graph.data.partial = true; continue; }
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        const caller = this.index.symbols.get(c.caller);
        if (!caller || !add(caller)) continue;
        const { target, candidates } = this.targets(c);
        const service = this.evidence.has(c.id);
        if (!candidates.length) {
          const node = graph.data.nodes.find(n => n.id === symbolId(caller));
          if (node && (node.links?.length ?? 0) < 100) (node.links ??= []).push(this.link(c, true));
          else graph.data.partial = true;
        }
        for (const candidate of candidates) {
          if (!add(candidate)) continue;
          const kind = !target ? "candidate" : service ? "service" : "call";
          const edge = graph.connect(symbolId(caller), symbolId(candidate), kind);
          if (!edge) break;
          const count = (counts.get(edge.id) ?? 0) + 1;
          counts.set(edge.id, count);
          const origin = service ? (this.en ? "Language service" : "语言服务") : (this.en ? "Inferred" : "语法推断");
          edge.label = origin + (target ? " × " + count : " · " + this.candidateKind(c));
          if (count <= 100) (edge.links ??= []).push(this.link(c));
          else graph.data.partial = true;
        }
      }
    }
    return graph.finish();
  }
  private link(call: ProjectCall, unresolved = false): ProjectLink {
    const id = token("site:" + call.id);
    this.destinations.set(id, { path: call.path, start: call.start, end: call.end, call });
    return { id, label: clip((unresolved ? this.en ? "Unresolved · " : "未解析 · " : "") + call.callee),
      detail: clip(site(call) + (call.calleeColumn === undefined ? "" : ":" + (call.calleeColumn + 1))) };
  }
  get classIndex() { return this.relations ??= new ClassRelations(this.index); }

  classFocus(path: string, cursor?: ProjectSymbol) {
    const focus = this.classIndex.focus(path, cursor);
    return focus && classId(focus);
  }

  private classDiagram(path: string, cursor?: ProjectSymbol) {
    const graph = new Graph(this.destinations);
    if (!path) return graph.data;
    const model = this.classIndex;
    const focus = model.focus(path, cursor);
    const seeds = focus ? [focus] : model.seeds(path, cursor);
    const roots = new Set(seeds.map(s => s.id));
    const seen = new Set<string>(), edges = new Set<ClassPair>();
    const queue: ProjectSymbol[] = [];
    const limit = 32;
    const labels = this.en ?
      { inherits: "Inherits", implements: "Implements", composes: "Composition", associates: "Association", depends: "Uses" } :
      { inherits: "继承", implements: "实现", composes: "组合", associates: "关联", depends: "依赖" };
    graph.data.current = focus && classId(focus);
    graph.data.partial = this.partial;
    const add = (s: ProjectSymbol) => {
      if (seen.has(s.id)) return true;
      if (seen.size >= limit) { graph.data.partial = true; return false; }
      const id = classId(s), neighbors = model.neighbors(s);
      const expanded = !!neighbors.length && (this.toggles.classes.get(id) ?? roots.has(s.id));
      const detail = posix.basename(s.path) + " · L" + s.line;
      const badge = neighbors.length + (this.en ? " links" : " 条关系");
      graph.add({ id, kind: "type", classKind: s.classInfo?.kind, label: clip(s.name),
        declaration: clip(s.signature), classComment: s.comment || undefined,
        detail: clip(detail), badge, hint: clip([s.qualified, site(s), s.signature, ...(s.members ?? [])].join("\n")),
        openable: true, expandable: !!neighbors.length, expanded },
      { path: s.path, start: s.identifierStart, end: s.identifierEnd, symbol: s });
      seen.add(s.id);
      if (model.partial(s)) graph.data.partial = true;
      if (expanded) queue.push(s);
      return true;
    };
    for (const seed of seeds) add(seed);
    for (const owner of queue) {
      for (const pair of model.neighbors(owner)) {
        if (edges.has(pair)) continue;
        if (!add(pair.from) || !add(pair.to)) break;
        edges.add(pair);
        const first = pair.sites[0];
        const edge = graph.connect(classId(pair.from), classId(pair.to), first.kind);
        if (!edge) break;
        const kinds = [...new Set(pair.sites.map(r => labels[r.kind]))];
        if (kinds.length > 1) edge.label = kinds.join(" / ");
        if (pair.sites.length > 32) graph.data.partial = true;
        edge.links = pair.sites.slice(0, 32).map((ref, i) => {
          const id = token("relation:" + edge.id + ":" + ref.start + ":" + i);
          this.destinations.set(id, { path: pair.from.path, start: ref.start, end: ref.end });
          return { id, label: clip([labels[ref.kind], ref.member, ref.name].filter(Boolean).join(" · ")),
            detail: clip(pair.from.path + ":" + ref.line) };
        });
      }
    }
    const duplicates = new Set<string>(), names = new Set<string>();
    for (const node of graph.data.nodes) {
      if (names.has(node.label)) duplicates.add(node.label);
      names.add(node.label);
    }
    let remaining = 1200;
    for (const node of graph.data.nodes) {
      const type = this.destinations.get(node.id)?.symbol;
      if (!type) continue;
      const info = type.classInfo;
      if (info) {
        node.members = info.members.slice(0, remaining).map(({ start, end, ...member }) => {
          const id = token(node.id + ":member:" + start);
          this.destinations.set(id, { path: type.path, start, end });
          return { id, ...member };
        });
        remaining -= node.members.length;
        node.truncated = info.truncated || node.members.length < info.members.length;
        if (node.truncated) graph.data.partial = true;
      }
      if (duplicates.has(node.label)) node.label = clip(type.qualified);
      if (!node.expanded && !roots.has(type.id)) {
        node.expandable = model.neighbors(type).some(pair => !edges.has(pair));
      }
    }
    graph.data.classKey = token(JSON.stringify([this.indexId, this.en, graph.data.current,
      graph.data.nodes.map(n => n.id), graph.data.edges.map(e => e.id)]));
    const where = focus ? focus.qualified : this.en ? "Type overview" : "类型概览";
    graph.data.caption = clip(where + (this.en ?
      " · " + seen.size + " of " + model.types.length + " types · Static inference. Select a link for source." :
      " · " + seen.size + "/" + model.types.length + " 个类型 · 静态推断，点击连线查看依据"));
    // A circular association is not a recursive call.
    return graph.data;
  }

  private structure(path: string, root: string) {
    const graph = new Graph(this.destinations);
    const queue: string[] = [];
    const queued = new Set<string>();
    const ancestors = new Set<string>([""]);
    for (let p = path; p; p = parent(p)) ancestors.add(p);
    const idOf = (p: string) => this.directories.has(p) || !p ? folderId(p) : fileId(p);
    const add = (p: string) => {
      if (queued.has(p)) return true;
      if (graph.full) { graph.data.partial = true; return false; }
      const file = this.index.files.get(p);
      const id = idOf(p);
      const expanded = this.toggles.map.get(id) ?? ancestors.has(p);
      const count = this.directories.get(p)?.size ?? 0;
      const detail = file ? (this.en ? `${file.symbols.length} symbols · ${file.includes.length} dependencies · ${this.dependents.get(p)?.size ?? 0} dependents` :
        `${file.symbols.length} 个符号 · ${file.includes.length} 个依赖 · 被引用 ${this.dependents.get(p)?.size ?? 0}`) :
        (this.en ? `${count} items` : `${count} 项`);
      const missing = file?.includes.filter(i => !this.index.include(i)).map(i => i.specifier) ?? [];
      if (!graph.add({ id, kind: file ? "file" : p ? "folder" : "root",
        label: clip(p ? posix.basename(p) : root), detail, hint: clip([p, ...missing.slice(0, 20)].join("\n")),
        badge: missing.length ? (this.en ? "Unresolved " : "未解析 ") + missing.length : undefined,
        openable: !!file, expandable: !!count || !!file, expanded },
      file ? { path: p, start: 0, end: 0 } : undefined)) return false;
      queued.add(p);
      if (expanded) queue.push(p);
      return true;
    };
    graph.data.partial = this.partial;
    const language = this.index.files.get(path)?.language;
    graph.data.caption = language === "cpp" || language === "c" ?
      this.en ? "Contains · #include dependencies" : "目录与符号 · #include 依赖" :
      this.en ? "Contains · Imports" : "目录与符号 · 导入依赖";
    add("");
    // Prioritize the cursor's branch and its dependencies over unrelated siblings.
    // An explicit collapse still hides everything below that directory.
    if (this.index.files.has(path)) {
      const branch = [...ancestors].slice(1).reverse();
      for (const child of branch) {
        const parentId = idOf(parent(child));
        if (this.toggles.map.get(parentId) === false || !add(child)) break;
        graph.connect(parentId, idOf(child), "contains");
      }
      if (queued.has(path)) graph.data.current = fileId(path);
      queue.reverse();
    }
    for (const p of queue) {
      const file = this.index.files.get(p);
      if (!file) {
        const children = [...(this.directories.get(p) ?? [])].sort((a, b) =>
          Number(ancestors.has(b)) - Number(ancestors.has(a)) || a.localeCompare(b));
        for (const child of children) {
          if (!add(child)) break;
          graph.connect(idOf(p), idOf(child), "contains");
        }
      } else {
        for (const inc of file.includes) {
          const target = this.index.include(inc);
          if (!target || !add(target)) continue;
          const inferred = this.index.includeKind(inc) === "inferred";
          graph.connect(idOf(p), idOf(target), "include", inferred ?
            this.en ? "Path inference" : "路径推断" : this.en ? "Relative path" : "相对路径");
        }
        for (const s of file.symbols) {
          if (!this.addSymbol(graph, s)) break;
          graph.connect(idOf(p), symbolId(s), "contains");
        }
      }
    }
    return graph.finish();
  }

  project(snapshot: ReadingSnapshot, path: string, offset: number, root: string, evidence: Evidence = new Map()) {
    this.en = snapshot.language === "en";
    this.destinations.clear();
    this.calls.clear();
    this.evidence.clear();
    this.confirmed.clear();
    this.counts.clear();
    for (const [id, targets] of evidence) {
      const call = this.index.calls.get(id);
      if (!call) continue;
      // Providers may return the prototype, the definition or both. Merge
      // only uniquely paired symbols. Genuine overloads remain ambiguous.
      const canonical = new Set(Array.from(targets, target => this.index.canonical(target)));
      // A declaration returned by a language service identifies the virtual
      // slot, not the runtime receiver. Keep the forward and reverse candidates.
      // Conflicting evidence (including an external target) still takes priority.
      if (this.hasVirtualChoices(call)) {
        const possible = new Set(this.index.resolve(call).candidates.map(s => this.index.canonical(s.id)));
        if ([...canonical].every(target => possible.has(target))) continue;
      }
      this.evidence.set(id, canonical);
      const target = canonical.size === 1 ? [...canonical][0] : undefined;
      if (!target) continue;
      const entries = this.confirmed.get(target) ?? [];
      entries.push(call);
      this.confirmed.set(target, entries);
    }
    const hints: NonNullable<ProjectState["hints"]> = [];
    for (const source of snapshot.sources) for (const entry of source.calls) {
      const call = this.index.siteAt(path, entry.start, entry.end);
      if (call?.start !== entry.start || call.end !== entry.end) continue;
      this.calls.set(entry.callId, call);
      hints.push({ callId: entry.callId, text: this.callHint(call) });
    }
    const cursor = this.index.at(path, offset);
    const current = cursor && this.index.symbols.get(this.index.canonical(cursor.id));
    if (current?.kind === "function" && current.path === path) {
      const sources = snapshot.sources.filter(source => source.spans.length);
      const existing = new Set(this.calls.values());
      for (const c of this.index.outgoing(current.id)) {
        if (!c.construction || existing.has(c)) continue;
        const owner = sources.find(src => src.spans.some(span => span.start <= c.start && c.end <= span.end));
        if (!owner) continue;
        // Keep project-only ids separate from flow call ids and the AI snapshot.
        const callId = token("initializer:" + c.id);
        this.calls.set(callId, c);
        hints.push({ callId, text: this.callHint(c), initializer: { nodeId: owner.nodeId, line: c.line,
          label: (this.en ? "Construct " : "构造 ") + c.callee } });
      }
    }
    return { calls: this.callGraph(current), map: this.structure(path, root), classes: this.classDiagram(path, cursor), hints };
  }
}
