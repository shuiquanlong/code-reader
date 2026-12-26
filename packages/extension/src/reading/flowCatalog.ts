import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import type { ReadingAi } from "@tracer/core";
import type { ProjectIndex, ProjectSymbol } from "@tracer/core/engine";
import type { architectureTask } from "./architecture";
import { badFields, problem } from "./architectureIssues";
import { sourceDigest } from "./indexFiles";
import { parseReply, sensitiveExcerpt, SummaryError, text, type Batch } from "./summary";

type Report = NonNullable<NonNullable<ReadingAi["architecture"]>["report"]>;
type Catalog = NonNullable<Report["catalog"]>;
type Scene = NonNullable<Catalog["items"][number]["detail"]>;
type Task = ReturnType<typeof architectureTask>;
const count = z.number().int().nonnegative();
const uuid = z.string().uuid();
const ref = z.string().regex(/^t\d{1,5}$/);
const targetId = z.preprocess(v => typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v)) ? "t" + v : v, ref);
const optional = (n: number) => z.preprocess(v => typeof v === "string" && !v.trim() ? undefined : v, text(n).nullish());
const anchor = z.object({
  path: z.string().min(1).max(1600), digest: z.string().regex(/^[a-f0-9]{64}$/),
  line: count.positive(), start: count, end: count,
});
export type Anchor = z.infer<typeof anchor>;
const metadata = z.object({
  key: uuid, time: count, model: z.string().min(1).max(200),
  files: count, sampled: count, skipped: count, partial: z.boolean(),
});
export const scan = metadata.extend({ anchors: z.record(ref, anchor) });
const point = anchor.extend({ name: text(96), module: text(96) });
type Point = z.infer<typeof point>;
const event = z.object({
  title: text(56), detail: text(300), from: z.preprocess(v => v === "" ? undefined : v, targetId.nullish()), target: targetId,
  kind: z.enum(["call", "async", "return", "local"]).default("call"),
  control: optional(56), input: optional(160), output: optional(160),
});
const summary = z.object({ title: text(56), summary: text(160) });
const stepIndex = z.preprocess(v => typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v, count.positive().max(32));
const path = z.object({ from: stepIndex, to: stepIndex, label: optional(24) });
const timeline = summary.extend({ steps: z.array(event).min(1).max(32), edges: z.array(path).max(64).optional() });
const sequenceReply = timeline.extend({ steps: z.array(event.extend({
  next: z.array(stepIndex).max(32).nullish(),
})).min(1).max(32) });
const scene = metadata.extend({
  linksPending: z.boolean().optional(),
  result: timeline, points: z.record(ref, point), sites: z.record(z.string().regex(/^\d{1,2}$/), anchor),
});
const item = summary.extend({
  id: uuid, seeds: z.array(point).min(1).max(16), detail: scene.optional(),
  drills: z.array(z.object({ step: count.max(31), scene })).max(32).default([]),
});
export const catalogSchema = metadata.extend({ revision: uuid, items: z.array(item).min(1).max(256) });
export type Directory = z.infer<typeof catalogSchema>;
type Item = Directory["items"][number];
function invalid(): never { throw new SummaryError("architecture"); }
const validName = (s: string) => /^[\p{L}\p{N}_$.:~-]{1,96}$/u.test(s) && text(96).safeParse(s).success;
function identify(a: Anchor, symbol?: string, hint?: string): Point {
  const name = symbol || hint || "module";
  const owner = name.replace(/(?:::|\.)[^.:]+$/, "");
  const stem = posix.parse(a.path).name;
  const module = owner !== name && validName(owner) ? owner : validName(stem) ? stem : name;
  return { ...a, name, module };
}

export function readCatalog(raw: unknown, task: Task, model: string, old?: Directory) {
  const value = z.object({ catalog: z.array(summary.extend({
    targets: z.array(targetId).min(1).max(16),
  })).min(1).max(256) }).safeParse(raw);
  if (!value.success) badFields(value.error);
  const rows: string[][] = JSON.parse(task.batch.input).targets;
  const targets = new Map(rows.map(row => [row[0], row]));
  const items: Item[] = [];
  const names = new Set<string>();
  for (const { title, summary, targets: ids } of value.data.catalog) {
    const seeds = [...new Set(ids)].map(id => {
      const row = targets.get(id) ?? problem("target", items.length + 1);
      return identify(task.anchors[id] ?? invalid(), row[3], row[2]?.split(".").at(-1));
    });
    const first = seeds[0] ?? invalid();
    const key = JSON.stringify([title, first.path, first.name]);
    if (names.has(key)) continue;
    names.add(key);
    // Keep completed work on re-discovery only for exactly matching entry points.
    const existing = old?.items.find(i => i.title === title && i.seeds[0]?.path === first.path && i.seeds[0]?.name === first.name);
    items.push({ id: existing?.id ?? randomUUID(), title, summary, seeds,
      detail: existing?.detail, drills: existing?.drills ?? [] });
  }
  return { ...task.meta, time: Date.now(), model, key: randomUUID(), revision: randomUUID(), items };
}

function locate(index: ProjectIndex, seed: Point, digests: Record<string, string>) {
  const file = index.files.get(seed.path);
  if (!file || !digests[seed.path]) return;
  const matches = file.symbols.filter(s => s.definition && (s.qualified === seed.name || s.name === seed.name));
  const same = digests[seed.path] === seed.digest;
  if (same) return matches.find(s => s.identifierStart === seed.start) ??
    (seed.start === 0 && seed.end === 0 ? seed : undefined);
  return matches.length === 1 ? matches[0] : undefined;
}

export function stepNumber(item: Item, node: string) {
  const step = item.detail?.result.steps.findIndex((_, i) => node === item.detail?.key + "-step-" + i);
  return step !== undefined && step >= 0 ? step : undefined;
}

// Scope a fresh scan to the entry, its milestones, and their ordered neighbors.
// Neither the webview nor a previous AI answer supplies paths or offsets to read.
export async function flowTask(index: ProjectIndex, digests: Record<string, string>, skipped: number,
  item: Item, step: number | undefined, read: (path: string) => Promise<string | undefined>, budget = 36000) {
  const selected = step === undefined ? undefined : item.detail?.result.steps[step] ?? invalid();
  const seeds = selected ? [item.detail?.points[selected.target] ?? invalid()] : item.seeds;
  const queue = new Map<string, ProjectSymbol | Point>();
  let partial = skipped > 0;
  const add = (s: ProjectSymbol | Point) => {
    if (queue.size >= 180) { partial = true; return; }
    queue.set("id" in s ? s.id : "file:" + s.path, s);
  };
  for (const seed of seeds) {
    const match = locate(index, seed, digests);
    if (!match) {
      if (seed === seeds[0]) throw new SummaryError("flowChanged");
      partial = true;
    } else add(match);
  }
  const points: Record<string, Point> = {};
  const ids = new Map<string, string>();
  const picked: ProjectSymbol[] = [];
  const source: Record<string, string> = {};
  const snippets = new Map<string, string>();
  const max = Math.min(180, Math.max(1, Math.floor(budget / 115)));
  let remaining = Math.floor(budget * 0.55);
  for (const s of queue.values()) {
    if ("id" in s && ids.has(index.canonical(s.id))) continue;
    if (ids.size >= max) { partial = true; break; }
    const t = "t" + ids.size;
    if (!("id" in s)) {
      points[t] = s;
      ids.set("file:" + s.path, t);
      continue;
    }
    const name = validName(s.qualified) ? s.qualified : s.name;
    if (!validName(name) || !digests[s.path] || s.path.length > 1600) { partial = true; continue; }
    points[t] = identify({ path: s.path, digest: digests[s.path] ?? invalid(), line: s.line, start: s.identifierStart, end: s.identifierEnd }, name);
    ids.set(index.canonical(s.id), t);
    picked.push(s);
    partial ||= !!index.files.get(s.path)?.partial;
    if (selected && s.kind === "function" && remaining > 160 && Object.keys(source).length < 6) {
      let contents = snippets.get(s.path);
      if (contents === undefined) {
        contents = await read(s.path);
        if (contents === undefined || sourceDigest(contents) !== digests[s.path]) throw new SummaryError("unsafe");
        snippets.set(s.path, contents);
      }
      if (s.start < 0 || s.end > contents.length || s.start >= s.end) throw new SummaryError("unsafe");
      const body = contents.slice(s.start, s.end);
      let chunk = body.slice(0, t === "t0" ? 7000 : 2000);
      while (chunk.length && Buffer.byteLength(JSON.stringify(chunk)) > remaining) chunk = chunk.slice(0, Math.floor(chunk.length * .85));
      remaining -= Buffer.byteLength(JSON.stringify(chunk));
      if (chunk && !sensitiveExcerpt(body)) source[t] = chunk;
      else partial = true;
      partial ||= chunk.length < body.length;
    }
    for (const call of index.outgoing(s.id)) {
      const resolved = index.resolve(call).target;
      const next = resolved && index.symbols.get(index.canonical(resolved.id));
      if (next?.definition) add(next);
      else partial = true;
    }
    if (picked.length <= seeds.length) {
      for (const call of index.incoming(s.id).slice(0, 6)) {
        const caller = index.symbols.get(call.caller);
        if (caller?.definition) add(caller);
      }
    }
  }
  const sites = new Map<string, Anchor[]>();
  for (const s of picked) {
    const from = ids.get(index.canonical(s.id));
    for (const call of index.outgoing(s.id)) {
      const next = index.resolve(call).target;
      const to = next && ids.get(index.canonical(next.id));
      if (!to || !from) continue;
      const pair = from + "/" + to;
      const matches = sites.get(pair) ?? [];
      matches.push({ path: s.path, digest: digests[s.path] ?? invalid(), start: call.calleeStart, end: call.calleeEnd, line: call.line });
      sites.set(pair, matches);
    }
  }
  if (selected && !source.t0) throw new SummaryError("unsafe");
  const scope = selected ? "flowStep" : "flowDetail";
  const rows = Object.entries(points).map(([t, p]) => [t, p.module, p.name,
    [...sites.keys()].filter(key => key.startsWith(t + "/")).map(key => key.split("/")[1]), ...source[t] ? [source[t]] : []]);
  const title = selected?.title ?? item.title;
  const summary = selected?.detail ?? item.summary;
  const serialize = () => JSON.stringify({ scope, title, summary, partial }, null, 1).slice(0, -2) +
    ',\n "targets": ' + JSON.stringify(rows) + '\n}';
  let input = serialize();
  while (rows.length > 1 && Buffer.byteLength(input) > budget) {
    const last = (rows.pop() ?? invalid())[0] as string;
    Reflect.deleteProperty(points, last);
    partial = true;
    for (const row of rows) row[3] = (row[3] as string[]).filter(id => id !== last);
    input = serialize();
  }
  if (!points.t0 || Buffer.byteLength(input) > budget) throw new SummaryError("size");
  const files = [...new Set(Object.values(points).map(p => p.path))];
  const batch: Batch = { indices: [], whole: false, analysis: scope, input };
  return { batch, files, points, sites, meta: { files: index.files.size, sampled: files.length, skipped, partial }, anchors: points };
}

export function linkTask(item: Item, digests: Record<string, string>, budget = 36000, step?: number) {
  const detail = step === undefined ? item.detail : item.drills.find(d => d.step === step)?.scene;
  if (!detail?.linksPending) return;
  const anchors = [...Object.values(detail.points), ...Object.values(detail.sites)];
  if (!anchors.every(a => digests[a.path] === a.digest)) return;
  const steps = detail.result.steps.map((s,i) => [i + 1, s.title, s.control ?? ""]);
  const input = '{\n "scope": "flowLinks",\n "steps": ' + JSON.stringify(steps) + '\n}';
  if (Buffer.byteLength(input) > budget) throw new SummaryError("size");
  const batch: Batch = { indices: [], whole: false, analysis: "flowLinks", input };
  const files = [...new Set(anchors.map(a => a.path))];
  const meta = { files: detail.files, sampled: files.length, skipped: detail.skipped, partial: detail.partial };
  return { batch, files, points: detail.points, sites: new Map<string, Anchor[]>(), meta, anchors: detail.points };
}

export function updateCatalog(directory: Directory, id: string, step: number | undefined, raw: string,
  task: Awaited<ReturnType<typeof flowTask>>, model: string, sequenceOnly = false): Directory {
  const value = parseReply(raw, true);
  if (task.batch.analysis === "flowLinks") {
    const parsed = z.object({ edges: z.array(path).min(1).max(64) }).safeParse(value);
    if (!parsed.success) badFields(parsed.error);
    const items = directory.items.map(item => {
      if (item.id !== id) return item;
      const current = step === undefined ? item.detail : item.drills.find(d => d.step === step)?.scene;
      if (!current?.linksPending) throw new SummaryError("flowChanged");
      const fixed = { ...current, linksPending: undefined, result: { ...current.result, edges: parsed.data.edges } };
      return step === undefined ? { ...item, detail: fixed } :
        { ...item, drills: item.drills.map(d => d.step === step ? { step, scene: fixed } : d) };
    });
    return { ...directory, revision: randomUUID(), items };
  }
  // The fallback validates all original step fields and targets again. Never
  // manufacture a control path for a reply whose explicit links were invalid.
  const checked = sequenceOnly ? timeline.omit({ edges: true }).safeParse(value) : undefined;
  if (checked && !checked.success) badFields(checked.error);
  const parsed = sequenceReply.safeParse(checked?.data ?? value);
  if (!parsed.success) badFields(parsed.error);
  const { steps, edges, ...header } = parsed.data;
  if (!steps.some(e => e.target === "t0" || e.from === "t0")) problem("root");
  // Ordinary transitions come from the approved sequence order. Only explicit
  // branches and jumps need extra model output. Still accept older edge lists.
  const paths = sequenceOnly ? [] : edges?.length ? edges : steps.flatMap((step, i) => {
    const next = step.next ?? (i + 1 < steps.length ? [i + 2] : []);
    return next.map(to => ({ from: i + 1, to, label: next.length > 1 ? steps[to - 1]?.control?.slice(0, 24) : undefined }));
  });
  if (paths.length > 64) problem("edge");
  const result = { ...header, steps: steps.map(s => event.parse(s)), edges: paths };
  const points: Record<string, Point> = {};
  const sites: Record<string, Anchor> = {};
  result.steps.forEach((e, i) => {
    points[e.target] = task.points[e.target] ?? problem("target", i + 1);
    if (!e.from) return;
    points[e.from] = task.points[e.from] ?? problem("target", i + 1);
    const matches = task.sites.get(e.from + "/" + e.target);
    if (e.kind === "call" && matches?.length === 1) sites[i] = matches[0] ?? invalid();
  });
  const scene = { ...task.meta, linksPending: sequenceOnly || undefined, key: randomUUID(), time: Date.now(), model, points, sites, result };
  const items = directory.items.map(item => {
    if (item.id !== id) return item;
    if (step === undefined) return { ...item, detail: scene, drills: [] };
    return { ...item, drills: [...item.drills.filter(d => d.step !== step), { step, scene }] };
  });
  return { ...directory, revision: randomUUID(), items };
}

export function renderCatalog(directory: Directory, destinations: Map<string, Anchor>): Catalog {
  const keys = new Set<string>();
  const unique = (id: string) => {
    if (keys.has(id)) invalid();
    keys.add(id);
  };
  function render(value: z.infer<typeof scene>): Scene {
    const { key, time, model, files, sampled, skipped, partial, result, points, sites } = value;
    unique(key);
    const nodes = result.steps.map((e, i) => {
      const id = key + "-step-" + i;
      const p = points[e.target] ?? invalid();
      destinations.set(id, p);
      return { id, kind: "step" as const, label: e.title, hint: e.detail, detail: p.path + ":" + p.line, openable: true };
    });
    const links = result.edges ?? nodes.slice(1).map((_, i) => ({ from: i + 1, to: i + 2, label: undefined }));
    const seen = new Set<string>();
    const edges = links.map((e, i) => {
      const from = nodes[e.from - 1]?.id ?? problem("edge", i + 1), to = nodes[e.to - 1]?.id ?? problem("edge", i + 1);
      if (from === to) problem("edge", i + 1);
      if (seen.has(from + to)) problem("duplicate", i + 1);
      seen.add(from + to);
      return { id: key + "-path-" + i, kind: "flow" as const, from, to, label: e.label ?? undefined };
    });
    const reached = new Set([nodes[0]?.id ?? invalid()]);
    for (const id of reached) for (const edge of edges) if (edge.from === id) reached.add(edge.to);
    if (value.linksPending && edges.length) invalid();
    if (!value.linksPending && reached.size !== nodes.length) problem("disconnected", 1 + nodes.findIndex(n => !reached.has(n.id)));
    const graph: Scene["graph"] = { partial, caption: result.summary, edges, nodes: nodes.map((n,i) => {
      const exits = edges.filter(e => e.from === n.id);
      return { ...n, stage: exits.length > 1 ? "branch" : !i ? "entry" : exits.length ? "step" : "outcome" };
    }) };
    const participant = (p: Point) => ({ module: p.module, name: p.name });
    const events = result.steps.map((e, i) => {
      const to = participant(points[e.target] ?? invalid());
      const from = e.from ? participant(points[e.from] ?? invalid()) : to;
      const node = nodes[i]?.id ?? invalid();
      const source = sites[i] ? node + "-call" : undefined;
      if (source) destinations.set(source, sites[i] ?? invalid());
      return { node, from, to, source, kind: e.from ? e.kind : "local" as const, control: e.control ?? undefined,
        input: e.input ?? undefined, output: e.output ?? undefined };
    });
    return { key, time, model, files, sampled, skipped, linksPending: value.linksPending, title: result.title, graph, events };
  }
  const { key, revision, time, model, files, sampled, skipped, partial } = directory;
  const items = directory.items.map(({ id, title, summary, seeds, detail, drills }) => {
    unique(id);
    const view = detail && render(detail);
    const seen = new Set<number>();
    return { id, title, summary, entry: seeds[0]?.name ?? invalid(), detail: view, drills: drills.map(d => {
      if (seen.has(d.step)) invalid();
      seen.add(d.step);
      return { node: view?.events[d.step]?.node ?? invalid(), scene: render(d.scene) };
    }) };
  });
  return { key, time, model, files, sampled, skipped, partial, revision, items };
}
