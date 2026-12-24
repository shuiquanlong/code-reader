import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import type { ProjectGraph, ReadingAi } from "@tracer/core";
import type { ProjectIndex, ProjectSymbol } from "@tracer/core/engine";
import { parseReply, SummaryError, text, type Batch } from "./summary";

export type ArchitectureState = NonNullable<ReadingAi["architecture"]>;
type Report = NonNullable<ArchitectureState["report"]>;
const count = z.number().int().nonnegative();
const target = z.string().regex(/^t\d{1,5}$/);
const ref = z.union([z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/), count]).transform(String);
const diagram = z.object({
  title: text(56), summary: text(160),
  nodes: z.array(z.object({ id: ref, title: text(56), detail: text(160), target })).min(1).max(14),
  edges: z.array(z.object({ from: ref, to: ref, label: text(24).nullish() })).max(24),
});
const answer = z.object({ architecture: diagram, flows: z.array(diagram).min(1).max(5) });
const anchor = z.object({
  path: z.string().min(1).max(1600), digest: z.string().regex(/^[a-f0-9]{64}$/),
  line: count.positive(), start: count, end: count,
});
export type Anchor = z.infer<typeof anchor>;
const record = z.object({
  key: z.string().uuid(), time: count, model: z.string().min(1).max(200),
  files: count, sampled: count, skipped: count, partial: z.boolean(),
  anchors: z.record(target, anchor), result: answer,
});

const nameSchema = text(96);
const safeName = (value: string) => /^[\p{L}\p{N}_$.:~-]{1,96}$/u.test(value) && nameSchema.safeParse(value).success;
const entry = /^(?:main|init|run|start|activate|bootstrap|handle|process|dispatch|execute|on[A-Z])/;
const unique = (refs: Array<string | undefined>) => [...new Set(refs.filter((id): id is string => !!id))];

// Rank entry points and connected definitions within a file. Rotate through
// directories and files before taking more symbols from any single file.
export function architectureTask(index: ProjectIndex, digests: Record<string, string>, skipped: number, budget = 36000) {
  type Candidate = { path: string; symbol?: ProjectSymbol; rank: number };
  const groups = new Map<string, Candidate[][]>();
  let count = 0, partial = skipped > 0;
  for (const file of index.files.values()) {
    const path = file.path;
    if (!digests[path] || path.length > 1600) { partial = true; continue; }
    const dir = posix.dirname(path);
    const rows: Candidate[] = [];
    for (const s of file.symbols) {
      if (!s.definition) continue;
      if (!safeName(s.name)) { partial = true; continue; }
      const rank = (entry.test(s.name) ? 1000 : 0) + Math.min(40, index.outgoing(s.id).length) * 2 +
        Math.min(30, index.incoming(s.id).length) + (s.kind === "type" ? 8 : 0);
      rows.push({ path, symbol: s, rank });
    }
    if (!rows.length) rows.push({ path, rank: 0 });
    rows.sort((a,b) => b.rank - a.rank);
    count += rows.length;
    partial ||= file.partial;
    const group = groups.get(dir) ?? [];
    group.push(rows);
    groups.set(dir, group);
  }
  const rank = (list?: Candidate[]) => list?.[0]?.rank ?? 0;
  const ranked = [...groups.values()].map(files => files.sort((a,b) => rank(b) - rank(a)))
    .sort((a,b) => rank(b[0]) - rank(a[0]));
  const selected: Candidate[] = [];
  const max = Math.min(480, Math.floor(budget / 56));
  // A very large directory must not dominate a polyglot project.
  function* rotate(files: Candidate[][]) {
    for (let i = 0; ; i++) {
      let more = false;
      for (const list of files) {
        const candidate = list[i];
        if (candidate) { more = true; yield candidate; }
      }
      if (!more) return;
    }
  }
  const queue = ranked.map(rotate);
  for (const group of queue) {
    if (selected.length >= max) break;
    const next = group.next();
    if (!next.done) { selected.push(next.value); queue.push(group); }
  }
  while (selected.length) {
    const symbols = new Map<string, string>(), files = new Map<string, string>();
    const anchors: Record<string, Anchor> = {};
    selected.forEach(({ path, symbol: s }, i) => {
      const id = "t" + i;
      if (s) symbols.set(s.id, id);
      if (!files.has(path)) files.set(path, id);
      anchors[id] = { path, digest: digests[path] ?? invalid(), start: s?.identifierStart ?? 0, end: s?.identifierEnd ?? 0, line: s?.line ?? 1 };
    });
    const targets = selected.map(({ path, symbol: s }, i) => {
      const file = index.files.get(path) ?? invalid();
      const hint = [posix.basename(posix.dirname(path)), posix.parse(path).name].filter(n => n !== "." && safeName(n)).join(".");
      const calls = s ? unique(index.outgoing(s.id).map(call => {
        const resolved = index.resolve(call).target;
        return resolved && symbols.get(index.canonical(resolved.id));
      })) : [];
      const includes = files.get(path) === "t" + i ? unique(file.includes.map(inc => files.get(index.include(inc) ?? ""))) : [];
      if (calls.length > 12 || includes.length > 10) partial = true;
      return ["t" + i, file.language, hint, s && safeName(s.qualified) ? s.qualified : s?.name ?? "", s?.kind ?? "file",
        calls.slice(0, 12), includes.slice(0, 10)];
    });
    const meta = { files: index.files.size, sampled: files.size, skipped, partial: partial || selected.length < count };
    const input = '{\n "scope": "architecture",\n "partial": ' + meta.partial + ',\n "targets": [\n' +
      targets.map(row => JSON.stringify(row)).join(",\n") + "\n ]\n}";
    const size = Buffer.byteLength(input);
    if (size <= budget) {
      const batch: Batch = { indices: [], whole: false, analysis: "architecture", input };
      return { batch, anchors, meta, files: [...files.keys()] };
    }
    selected.length = Math.floor(selected.length * budget / size);
  }
  throw new SummaryError("noSources");
}

function invalid(): never { throw new SummaryError("architecture"); }

export function restoreArchitecture(value: unknown) {
  const check = record.safeParse(value);
  if (!check.success) invalid();
  const data = check.data;
  const { result, anchors, key, time, model, files, sampled, skipped } = data;
  const destinations = new Map<string, Anchor>();
  const diagrams = [result.architecture, ...result.flows].map((d, i) => {
    const ids = new Map<string, string>();
    const graph: ProjectGraph = { nodes: [], edges: [], partial: data.partial, caption: d.summary };
    for (const n of d.nodes) {
      const source = anchors[n.target];
      if (!source || ids.has(n.id) || source.end < source.start) invalid();
      const id = key + "-" + i + "-" + ids.size;
      ids.set(n.id, id);
      destinations.set(id, source);
      graph.nodes.push({ id, kind: i ? "step" : "module", label: n.title, hint: n.detail,
        detail: source.path + ":" + source.line, openable: true });
    }
    const seen = new Set<string>();
    for (const e of d.edges) {
      const from = ids.get(e.from), to = ids.get(e.to);
      if (!from || !to || from === to || seen.has(from + "/" + to)) invalid();
      seen.add(from + "/" + to);
      graph.edges.push({ id: key + "-" + i + "-e" + seen.size, from, to, kind: i ? "flow" : "depends", label: e.label ?? undefined });
    }
    if (i) {
      const reached = new Set([graph.nodes[0]?.id ?? invalid()]);
      for (const id of reached) for (const edge of graph.edges) if (edge.from === id) reached.add(edge.to);
      if (reached.size !== graph.nodes.length) invalid();
    }
    return { title: d.title, graph };
  });
  const report: Report = { key, time, model, files, sampled, skipped, diagrams };
  return { report, destinations, data };
}

export function readArchitecture(raw: string, task: ReturnType<typeof architectureTask>, model: string) {
  const parsed = answer.safeParse(parseReply(raw, true));
  if (!parsed.success) invalid();
  const anchors: Record<string, Anchor> = {};
  for (const d of [parsed.data.architecture, ...parsed.data.flows]) for (const n of d.nodes) {
    const a = task.anchors[n.target];
    if (!a) invalid();
    anchors[n.target] = a;
  }
  return restoreArchitecture({ ...task.meta, anchors, result: parsed.data, model, time: Date.now(), key: randomUUID() });
}

// Neither model text nor file names can create Markdown links, Mermaid directives,
// HTML or unquoted Mermaid identifiers. Source locations remain useful offline.
const plain = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/([\\\x60*_{}[\]()<>#+.!|~-])/g, "\\$1");
const label = (s: string) => s.replace(/[^\p{L}\p{N} ,，。·_：:.-]/gu, c => "#" + c.codePointAt(0) + ";");
export function architectureMarkdown(report: Report, en: boolean) {
  const lines = [en ? "# Project architecture & business flows" : "# 全局架构与主要业务流程", "",
    new Date(report.time).toISOString() + " · " + plain(report.model), "",
    en ? "AI inference from saved code. Check against source." : "AI 根据已保存代码推断，请结合源码核对。",
    en ? "Files represented / indexed: " + report.sampled + " / " + report.files + ". Skipped: " + report.skipped :
      "提供结构线索的文件 " + report.sampled + " / 已索引 " + report.files + "，跳过 " + report.skipped, ""];
  if (report.diagrams[0]?.graph.partial) lines.push(en ? "Partial evidence." : "仅覆盖部分结构线索。", "");
  report.diagrams.forEach(({ title, graph }, i) => {
    const ids = new Map(graph.nodes.map((n,j) => [n.id, "N" + j]));
    lines.push("## " + (i ? (en ? "Flow " : "业务流程 ") + i : en ? "Architecture" : "架构图") + " · " + plain(title),
      "", plain(graph.caption ?? ""), "", "\x60\x60\x60mermaid", "flowchart TD");
    for (const n of graph.nodes) lines.push('  ' + ids.get(n.id) + '["' + label(n.label) + '"]');
    for (const e of graph.edges) lines.push("  " + ids.get(e.from) + " -->" + (e.label ? '|"' + label(e.label) + '"|' : "") + " " + ids.get(e.to));
    lines.push("\x60\x60\x60", "");
    for (const n of graph.nodes) lines.push("- **" + plain(n.label) + "**　" + plain(n.hint ?? "") + "　" + plain(n.detail ?? ""));
    lines.push("");
  });
  return lines.join("\n");
}
