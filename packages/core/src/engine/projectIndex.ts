import { projectSiteId, type ProjectCall, type ProjectFile, type ProjectInclude, type ProjectSymbol } from "./projectFile";
import { intervalLookup } from "./sourceMap";
import { family, importPaths } from "./projectLanguage";
import { classGraph, indirectCalls, type FunctionGroup } from "./projectDispatch";

export interface ProjectResolution {
  /** Unique static inference only. This is not language-service evidence. */
  target?: ProjectSymbol;
  candidates: ProjectSymbol[];
  via?: "virtual" | "member" | "callback" | "name" | "import";
  /** Potential callback parameters supplied at the site. Not counted as invocations. */
  callbacks?: string[];
}

export interface ProjectIndex {
  files: Map<string, ProjectFile>;
  symbols: Map<string, ProjectSymbol>;
  calls: Map<string, ProjectCall>;
  at(path: string, offset: number): ProjectSymbol | undefined;
  callAt(path: string, offset: number): ProjectCall | undefined;
  siteAt(path: string, start: number, end: number): ProjectCall | undefined;
  matches(name: string): ProjectSymbol[];
  /** A paired prototype shares its definition's id for call counts only. */
  canonical(id: string): string;
  resolve(call: ProjectCall): ProjectResolution;
  outgoing(id: string): ProjectCall[];
  incoming(id: string): ProjectCall[];
  possibleIncoming(id: string): ProjectCall[];
  /** Resolved incoming callers, sites and files, plus unresolved outgoing sites. */
  stats(id: string): { callers: number; sites: number; files: number; unresolved: number };
  include(inc: ProjectInclude): string | undefined;
  includeKind(inc: ProjectInclude): "relative" | "inferred" | undefined;
}

function relative(dir: string[], specifier: string) {
  for (const segment of specifier.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment !== "..") dir.push(segment);
    else if (dir.pop() === undefined) return;
  }
  return dir.join("/");
}

function includeLookup(paths: Iterable<string>) {
  const files = new Set(paths);
  const suffixes = new Map<string, string | null>();
  for (const path of files) {
    // Null keeps every ambiguous suffix ambiguous, independent of scan order.
    for (let i = 0; i < path.length; ) {
      const suffix = path.slice(i);
      suffixes.set(suffix, suffixes.has(suffix) ? null : path);
      const slash = path.indexOf("/", i);
      if (slash < 0) break;
      i = slash + 1;
    }
  }
  return (inc: ProjectInclude) => {
    const spec = inc.specifier.replace(/\\/g, "/");
    if (!spec || /^(\/|[a-z]:)/i.test(spec) || !files.has(inc.path)) return;
    if (inc.language) {
      const matches = new Set<string>();
      for (const candidate of importPaths(inc.language, spec)) {
        const local = relative(inc.path.split("/").slice(0, -1), candidate);
        if (local && files.has(local)) matches.add(local);
        else if (!candidate.startsWith(".")) {
          const found = suffixes.get(candidate);
          if (found) matches.add(found);
        }
      }
      const [path] = matches;
      if (matches.size === 1 && path) return { path, kind: "inferred" } as const;
      return;
    }
    if (!inc.system) {
      const local = relative(inc.path.split("/").slice(0, -1), spec);
      if (local && files.has(local)) return { path: local, kind: "relative" } as const;
    }
    const normalized = relative([], spec);
    const path = normalized && suffixes.get(normalized);
    if (path) return { path, kind: "inferred" } as const;
  };
}

/** Also usable before the headers are parsed, for language inference in the worker. */
export function buildIncludeResolver(paths: Iterable<string>) {
  const lookup = includeLookup(paths);
  return (inc: ProjectInclude): string | undefined => lookup(inc)?.path;
}

function add<T>(map: Map<string, T[]>, key: string, value: T) {
  const entries = map.get(key);
  if (entries) entries.push(value);
  else map.set(key, [value]);
}

// Collapse repeated prototypes only if their spelled parameter types agree. Keep
// multiple implementations (including preprocessor alternatives) as candidates.
function* groupFunctions(symbols: Iterable<ProjectSymbol>, files: Map<string, ProjectFile>) {
  const pairs = new Map<string, ProjectSymbol[]>();
  const byName = new Map<string, FunctionGroup[]>();
  const foreign = new Map<string, ProjectSymbol[]>();
  const canonical = new Map<string, string>();
  let work = 0;
  for (const s of symbols) {
    if (++work % 512 === 0) yield;
    if (s.kind !== "function") continue;
    const file = files.get(s.path);
    if (!file) continue;
    const scope = family(file.language);
    if (scope !== "native") {
      if (s.definition) add(foreign, scope + ":" + s.name, s);
      continue;
    }
    const key = JSON.stringify([s.qualified, s.shape, s.internal ? s.path : null]);
    add(pairs, key, s);
  }
  for (const group of pairs.values()) {
    if (++work % 512 === 0) yield;
    const first = group[0];
    if (!first) continue;
    // A popular function can have thousands of declarations. Compute these
    // properties once instead of filtering all declarations at each site.
    const entry: FunctionGroup = { first, candidates: [], minArgs: Infinity, maxArgs: 0, virtual: false };
    for (const s of group) {
      entry.minArgs = Math.min(entry.minArgs, s.minArgs ?? 0);
      entry.maxArgs = Math.max(entry.maxArgs, s.maxArgs ?? Infinity);
      entry.virtual ||= !!s.virtual;
      if (s.definition) entry.candidates.push(s);
    }
    const definition = entry.candidates[0];
    if (!definition) entry.candidates.push(first);
    else if (entry.candidates.length === 1) for (const s of group) {
      if (s !== definition) canonical.set(s.id, definition.id);
    }
    add(byName, first.name, entry);
  }
  return { byName, canonical, foreign };
}

function select(groups: FunctionGroup[], call: ProjectCall, owner: ProjectSymbol | undefined,
  dispatch: ReturnType<typeof classGraph>): ProjectResolution {
  const raw = call.callee.replace(/\s*::\s*/g, "::");
  const member = call.dynamic && /[.]|->/.test(raw);
  if (call.dynamic && !member) return { candidates: [] };
  if (call.receiver || (!call.dynamic && !call.construction && !raw.includes("::") && owner?.qualified.includes("::"))) {
    const result = dispatch(groups, call, owner);
    if (result) return result;
  }
  // Try nearest named scope first. Never turn a bare f() into unrelated::f().
  const scope = owner?.qualified.split("::").slice(0, -1) ?? [];
  const spelling = raw.replace(/<.*>$/s, "").replace(/^::/, "");
  const names = new Map<string, number>();
  const suffix = call.construction ? "::" + call.name : "";
  if (raw.startsWith("::")) scope.length = 0;
  for (;;) {
    const qualified = [...scope, spelling].join("::") + suffix;
    names.set(qualified, scope.length);
    if (!scope.length) break;
    scope.pop();
  }
  for (const [imported, rank] of call.lookup ?? []) {
    const qualified = imported + suffix;
    names.set(qualified, Math.max(rank, names.get(qualified) ?? -1));
  }

  let best = -1;
  let virtual = false;
  const candidates: ProjectSymbol[] = [];
  for (const group of groups) {
    const s = group.first;
    if (s.internal && s.path !== call.path) continue;
    if (call.construction && !s.isConstructor) continue;
    const rank = member && s.qualified.includes("::") ? 0 : names.get(s.qualified);
    if (rank === undefined || rank < best) continue;
    if (rank > best) {
      candidates.length = 0;
      virtual = false;
      best = rank;
    }
    if (call.arity < group.minArgs || call.arity > group.maxArgs) continue;
    virtual ||= group.virtual;
    for (const d of group.candidates) candidates.push(d);
  }
  const only = candidates.length === 1 ? candidates[0] : undefined;
  if (only?.definition && !virtual && !call.dynamic) return { target: only, candidates };
  return { candidates, via: virtual ? "virtual" : member ? "member" : undefined };
}

/** Stage immutable per-root indexes privately. Only a finished generation is published. */
function* indexSteps(input: Iterable<ProjectFile>): Generator<void, ProjectIndex> {
  const files = new Map<string, ProjectFile>();
  for (const file of input) files.set(file.path, file);
  const symbols = new Map<string, ProjectSymbol>();
  const calls = new Map<string, ProjectCall>();
  const byName = new Map<string, ProjectSymbol[]>();
  const outgoing = new Map<string, ProjectCall[]>();
  const incoming = new Map<string, ProjectCall[]>();
  const possible = new Map<string, ProjectCall[]>();
  const types: ProjectSymbol[] = [];
  const symbolAt = new Map<string, (offset: number) => ProjectSymbol | undefined>();
  const callAt = new Map<string, (offset: number) => ProjectCall | undefined>();
  let work = 0;
  const lookup = includeLookup(files.keys());

  // Most files are never opened during a session. Build cursor indexes only
  // for files actually queried, after constructor sites have been resolved.
  function at(path: string, offset: number) {
    const cached = symbolAt.get(path);
    if (cached) return cached(offset);
    const file = files.get(path);
    if (!file) return;
    // Several declarators may share one declaration (int f(), g();).
    const lookupSymbol = intervalLookup(file.symbols);
    const lookupName = intervalLookup(file.symbols.map(symbol => ({
      start: symbol.identifierStart, end: symbol.identifierEnd, symbol,
    })));
    const find = (pos: number) => lookupName(pos)?.symbol ?? lookupSymbol(pos);
    symbolAt.set(path, find);
    return find(offset);
  }
  function findCall(path: string, offset: number) {
    let find = callAt.get(path);
    if (!find) {
      const file = files.get(path);
      if (!file) return;
      find = intervalLookup(file.calls);
      callAt.set(path, find);
    }
    return find(offset);
  }
  for (const file of files.values()) {
    if (++work % 512 === 0) yield;
    for (const s of file.symbols) {
      if (++work % 512 === 0) yield;
      if (symbols.has(s.id)) continue;
      symbols.set(s.id, s);
      if (s.kind === "type" && file.language === "cpp") types.push(s);
      add(byName, s.name, s);
      if (s.qualified !== s.name) add(byName, s.qualified, s);
    }
  }

  const functions = yield* groupFunctions(symbols.values(), files);
  const dispatch = classGraph(types);
  const resolutions = new Map<string, ProjectResolution>();
  const unresolved = new Map<string, number>();
  // Do not materialize a separate copy of large overload sets at each call.
  const cache = new Map<string, ProjectResolution>();
  function resolve(call: ProjectCall): ProjectResolution | undefined {
    const file = files.get(call.path);
    if (!file) return;
    const scope = family(file.language);
    if (scope !== "native") {
      if (call.imported) {
        const inc = file.includes[call.imported.include];
        if (!inc) return;
        const key = JSON.stringify([call.path, inc.start, call.imported.name]);
        const known = cache.get(key);
        if (known) return known;
        const path = lookup(inc)?.path;
        const matches = functions.foreign.get(scope + ":" + call.imported.name);
        const result = { candidates: path ? matches?.filter(s => s.path === path) ?? [] : [], via: "import" as const };
        cache.set(key, result);
        return result;
      }
      const candidates = functions.foreign.get(scope + ":" + call.name);
      return candidates && { candidates, via: "name" };
    }
    const groups = functions.byName.get(call.name);
    let result: ProjectResolution | undefined;
    if (groups) {
      const owner = symbols.get(call.caller);
      const key = JSON.stringify([call.path, owner?.qualified, call.callee, call.name, call.arity, call.dynamic,
        call.construction, call.lookup, call.receiver]);
      result = cache.get(key);
      if (!result) {
        result = select(groups, call, owner, dispatch);
        cache.set(key, result);
      }
    }
    return result;
  }
  for (const file of files.values()) {
    if (++work % 512 === 0) yield;
    // A braced aggregate or a type alias may look like a constructor call in
    // isolation. Only admit a direct initializer with a visible constructor.
    const extra = file.initializers?.filter(c => c.caller && resolve(c)?.candidates.length);
    let sites = file.calls;
    if (extra?.length) {
      sites = sites.concat(extra).sort((a, b) => a.start - b.start || b.end - a.end);
      const partial = file.partial || sites.length > 20_000;
      if (sites.length > 20_000) sites.length = 20_000;
      files.set(file.path, { ...file, calls: sites, initializers: undefined, partial });
    }
    for (const call of sites) calls.set(call.id, call);
  }
  for (const call of calls.values()) {
    if (++work % 512 === 0) yield;
    const result = resolve(call);
    if (result) resolutions.set(call.id, result);
    if (call.caller) add(outgoing, call.caller, call);
    if (result?.target) add(incoming, result.target.id, call);
    else unresolved.set(call.caller, (unresolved.get(call.caller) ?? 0) + 1);
  }
  yield* indirectCalls(calls, resolutions, resolve, possible);
  const canonical = (id: string) => functions.canonical.get(id) ?? id;
  return {
    files, symbols, calls, canonical,
    at, callAt: findCall,
    siteAt: (path, start, end) => calls.get(projectSiteId(path, start, end)),
    matches: name => byName.get(name) ?? [],
    resolve: call => resolutions.get(call.id) ?? { candidates: [] },
    outgoing: id => outgoing.get(canonical(id)) ?? [],
    incoming: id => incoming.get(canonical(id)) ?? [],
    possibleIncoming: id => possible.get(canonical(id)) ?? [],
    stats(id) {
      const refs = incoming.get(canonical(id)) ?? [];
      return {
        callers: new Set(refs.map(r => r.caller).filter(Boolean)).size, sites: refs.length,
        files: new Set(refs.map(r => r.path)).size, unresolved: unresolved.get(canonical(id)) ?? 0,
      };
    },
    include: inc => lookup(inc)?.path,
    includeKind: inc => lookup(inc)?.kind,
  };
}

export function buildProjectIndex(input: Iterable<ProjectFile>): ProjectIndex {
  const steps = indexSteps(input);
  let result = steps.next();
  while (!result.done) result = steps.next();
  return result.value;
}

/** Bound extension-host work between event-loop turns. The synchronous API
 * consumes the same stages, so cancellation cannot expose a different index. */
export async function buildProjectIndexAsync(input: Iterable<ProjectFile>, current: () => boolean,
  yieldToHost: () => Promise<void>, sliceMs = 8): Promise<ProjectIndex | undefined> {
  const steps = indexSteps(input);
  let deadline = performance.now() + sliceMs;
  while (current()) {
    const result = steps.next();
    if (result.done) return result.value;
    if (performance.now() >= deadline) {
      await yieldToHost();
      deadline = performance.now() + sliceMs;
    }
  }
  return undefined;
}
