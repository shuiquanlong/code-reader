import type { ClassRef, ProjectIndex, ProjectSymbol } from "@tracer/core/engine";

export type ClassPair = { from: ProjectSymbol; to: ProjectSymbol; sites: [ClassRef, ...ClassRef[]] };
const scopeOf = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("::")));
const priority: Record<ClassRef["kind"], number> = {
  inherits: 0, implements: 1, composes: 2, associates: 3, depends: 4,
};

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** One instance per immutable workspace index. A source/target pair owns
 * one arrow, even when several fields and method signatures refer to it. */
export class ClassRelations {
  readonly types: ProjectSymbol[] = [];
  private readonly named = new Map<string, ProjectSymbol[]>();
  private readonly byFile = new Map<string, ProjectSymbol[]>();
  private readonly adjacency = new Map<string, ClassPair[]>();
  private readonly incomplete = new Set<string>();
  private readonly native = new Set<string>();
  private readonly imports = new Map<string, Set<string>>();

  constructor(index: ProjectIndex) {
    for (const file of index.files.values()) {
      if (file.language === "cpp" || file.language === "c") this.native.add(file.path);
      else this.imports.set(file.path, new Set(file.includes.flatMap(inc => index.include(inc) ?? [])));
      for (const type of file.symbols) {
        if (type.kind !== "type" || !type.definition) continue;
        // A typedef or enum can shadow a class in an enclosing namespace.
        append(this.named, type.qualified, type);
        if (!type.classInfo) continue;
        this.types.push(type);
        append(this.byFile, type.path, type);
      }
    }
    for (const from of this.types) {
      if (from.classInfo?.partial) this.incomplete.add(from.id);
      const grouped = new Map<string, ClassPair>();
      for (const site of from.classInfo?.refs ?? []) {
        const scope = site.kind === "inherits" || site.kind === "implements" ? scopeOf(from.qualified) : from.qualified;
        const to = this.resolve(site.name, scope, from.path);
        if (!to || to.id === from.id) continue;
        const pair = grouped.get(to.id);
        if (pair) pair.sites.push(site);
        else grouped.set(to.id, { from, to, sites: [site] });
      }
      for (const pair of grouped.values()) {
        pair.sites.sort((a, b) => priority[a.kind] - priority[b.kind] || a.start - b.start);
        append(this.adjacency, from.id, pair);
        append(this.adjacency, pair.to.id, pair);
      }
    }
    for (const list of this.adjacency.values()) list.sort((a, b) =>
      priority[a.sites[0].kind] - priority[b.sites[0].kind] || a.from.qualified.localeCompare(b.from.qualified) ||
      a.to.qualified.localeCompare(b.to.qualified));
  }

  private resolve(name: string, scope: string, path: string) {
    if (name.startsWith("::")) { scope = ""; name = name.slice(2); }
    for (let depth = 0; depth < 32; depth++) {
      const candidates = this.named.get(scope ? scope + "::" + name : name);
      if (candidates) {
        // Limit work for extremely common spellings and never resolve a tie by scan order.
        if (candidates.length > 128) return;
        const local = candidates.filter(s => s.path === path);
        const visible = this.native.has(path) ? candidates.filter(s => !s.internal || s.path === path) :
          local.length ? local : candidates.filter(s => this.imports.get(path)?.has(s.path));
        const one = visible.length === 1 ? visible[0] : undefined;
        if (visible.length) return one?.classInfo ? one : undefined;
      }
      if (!scope) return;
      scope = scopeOf(scope);
    }
  }

  focus(path: string, cursor?: ProjectSymbol) {
    if (cursor?.classInfo) return cursor;
    if (cursor) {
      const name = cursor.kind === "type" ? cursor.qualified : scopeOf(cursor.qualified);
      const type = name && this.resolve("::" + name, "", path);
      if (type) return type;
    }
  }

  seeds(path: string, cursor?: ProjectSymbol) {
    // In a free function prefer types mentioned by this function. Else use
    // the file's declarations, then the best connected project type.
    const types = new Set<ProjectSymbol>();
    const add = (type?: ProjectSymbol) => { if (type && types.size < 4) types.add(type); };
    if (cursor?.kind === "function") {
      for (const name of cursor.typeRefs ?? []) add(this.resolve(name, scopeOf(cursor.qualified), path));
    }
    if (!types.size) for (const type of this.byFile.get(path)?.slice(0, 4) ?? []) add(type);
    if (!types.size) {
      let best: ProjectSymbol | undefined;
      for (const type of this.types) {
        if (!best || this.neighbors(type).length > this.neighbors(best).length) best = type;
      }
      add(best);
    }
    return [...types];
  }

  neighbors(type: ProjectSymbol) { return this.adjacency.get(type.id) ?? []; }
  partial(type: ProjectSymbol) { return this.incomplete.has(type.id); }
}
