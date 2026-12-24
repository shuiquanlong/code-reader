import type { ProjectCall, ProjectSymbol } from "./projectFile";
import type { ProjectResolution } from "./projectIndex";

export interface FunctionGroup {
  first: ProjectSymbol;
  candidates: ProjectSymbol[];
  minArgs: number;
  maxArgs: number;
  virtual: boolean;
}
const container = (qualified: string) => qualified.slice(0, Math.max(0, qualified.lastIndexOf("::")));

/** Compact class graph. Only traverse the ancestors or descendants for a
 * receiver we can name. Cycles, missing headers and ambiguous type names never
 * promote a candidate to a resolved call. */
export function classGraph(types: ProjectSymbol[]) {
  const exact = new Set<string>();
  const short = new Map<string, string | undefined>();
  const bases = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  for (const type of types) {
    exact.add(type.qualified);
    if (!short.has(type.name)) short.set(type.name, type.qualified);
    else if (short.get(type.name) !== type.qualified) short.set(type.name, undefined);
  }
  function identify(spelling: string, scope: string) {
    if (spelling.startsWith("::")) return spelling.slice(2);
    while (scope) {
      const name = scope + "::" + spelling;
      if (exact.has(name)) return name;
      scope = container(scope);
    }
    return exact.has(spelling) ? spelling : short.get(spelling);
  }
  function connect(map: Map<string, Set<string>>, from: string, to: string) {
    let set = map.get(from);
    if (!set) map.set(from, set = new Set());
    set.add(to);
  }
  for (const type of types) for (const spelling of type.bases ?? []) {
    const base = identify(spelling, container(type.qualified));
    if (!base) continue;
    connect(bases, type.qualified, base);
    connect(children, base, type.qualified);
  }
  function distances(name: string, graph: Map<string, Set<string>>) {
    const result = new Map<string, number>([[name, 0]]);
    for (const [current, distance] of result) {
      for (const next of graph.get(current) ?? []) {
        if (!result.has(next)) result.set(next, distance + 1);
        if (result.size >= 512) return result;
      }
    }
    return result;
  }
  return function dispatch(groups: FunctionGroup[], call: ProjectCall, owner?: ProjectSymbol): ProjectResolution | undefined {
    const scope = container(owner?.qualified ?? "");
    const implicit = !call.receiver;
    const name = call.receiver && call.receiver !== "this" ? identify(call.receiver, scope) :
      exact.has(scope) ? scope : undefined;
    if (!name) return implicit ? undefined : { candidates: [], via: "member" };
    const chain = distances(name, bases);
    const viable = groups.filter(group => {
      const s = group.first;
      return !s.isConstructor && (!s.internal || s.path === call.path) &&
        call.arity >= group.minArgs && call.arity <= group.maxArgs;
    });
    let best = Infinity;
    const selected: FunctionGroup[] = [];
    const virtual = new Set<string | undefined>();
    for (const group of viable) {
      const distance = chain.get(container(group.first.qualified));
      if (distance === undefined) continue;
      if (group.virtual) virtual.add(group.first.shape);
      if (distance > best) continue;
      if (distance < best) selected.length = 0;
      selected.push(group);
      best = distance;
    }
    if (!selected.length && implicit) return;
    const signatures = new Set(selected.map(g => g.first.shape).filter(s => virtual.has(s)));
    if (!signatures.size && implicit) return;
    if (signatures.size) {
      const descendants = distances(name, children);
      for (const group of viable) {
        const owner = container(group.first.qualified);
        if (owner !== name && descendants.has(owner) && signatures.has(group.first.shape)) selected.push(group);
      }
    }
    return { candidates: selected.flatMap(g => g.candidates), via: signatures.size ? "virtual" : "member" };
  };
}

interface Forwarded { from: ProjectCall; value: string }
type Resolve = (call: ProjectCall) => ProjectResolution | undefined;

/** Keep the passing site separate from the actual invocation. A function
 * pointer may be overwritten or called along a different control-flow path. */
export function* indirectCalls(calls: Map<string, ProjectCall>, resolutions: Map<string, ProjectResolution>,
  resolve: Resolve, possible: Map<string, ProjectCall[]>) {
  const invoked = new Map<string, Set<number>>();
  const forwarded = new Map<string, Map<number, Forwarded[]>>();
  let steps = 0;
  for (const call of calls.values()) {
    if (++steps % 512 === 0) yield;
    const param = call.indirect?.parameter;
    if (param === undefined) continue;
    let set = invoked.get(call.caller);
    if (!set) invoked.set(call.caller, set = new Set());
    set.add(param);
  }
  for (const source of calls.values()) {
    if (++steps % 512 === 0) yield;
    if (!source.argumentsByName?.length) continue;
    const result = resolutions.get(source.id);
    const target = result?.target ?? (result?.candidates.length === 1 && !result.candidates[0]?.definition ?
      result.candidates[0] : undefined);
    if (!target || !result) continue;
    const params = invoked.get(target.id);
    if (!params && !target.callbackParams) continue;
    const passed = new Set<string>();
    for (const [param, value] of source.argumentsByName) {
      if (!params?.has(param) && !target.callbackParams?.includes(param)) continue;
      passed.add(value);
      if (!params?.has(param)) continue;
      let bindings = forwarded.get(target.id);
      if (!bindings) forwarded.set(target.id, bindings = new Map());
      let entries = bindings.get(param);
      if (!entries) bindings.set(param, entries = []);
      if (entries.length < 128) entries.push({ from: source, value });
    }
    if (passed.size) resolutions.set(source.id, { ...result, callbacks: [...passed] });
  }
  for (const call of calls.values()) {
    if (++steps % 512 === 0) yield;
    if (call.indirect) {
      const known = new Set<ProjectSymbol>();
      const consider = (from: ProjectCall, value: string) => {
        const name = value.slice(value.lastIndexOf("::") >= 0 ? value.lastIndexOf("::") + 2 : 0);
        const found = resolve({ ...from, name, callee: value, dynamic: false, indirect: undefined,
          construction: undefined, receiver: undefined, lookup: undefined, arity: call.arity });
        for (const candidate of found?.candidates ?? []) known.add(candidate);
      };
      for (const value of call.indirect.names ?? []) consider(call, value);
      const param = call.indirect.parameter;
      if (param !== undefined) {
        for (const { from, value } of forwarded.get(call.caller)?.get(param) ?? []) consider(from, value);
      }
      resolutions.set(call.id, { candidates: [...known], via: "callback" });
    }
    const resolution = resolutions.get(call.id);
    if (resolution?.via !== "callback" && resolution?.via !== "virtual") continue;
    for (const s of resolution.candidates) {
      let list = possible.get(s.id);
      if (!list) possible.set(s.id, list = []);
      list.push(call);
    }
  }
}
