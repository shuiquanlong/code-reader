import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import type { ProjectGraph, ReadingAi } from "@tracer/core";
import type { ProjectIndex, ProjectSymbol } from "@tracer/core/engine";
import { badFields, problem } from "./architectureIssues";
import { catalogSchema, readCatalog, renderCatalog, scan, type Anchor } from "./flowCatalog";
export type { Anchor } from "./flowCatalog";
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
// A main-flow-only refresh can have a different model, sample and t0 than the
// saved architecture. Keep its evidence separate, also when opening old reports.
const record = scan.extend({
  result: z.object({ architecture: diagram.optional(), flows: z.array(diagram).max(5) }),
  business: scan.extend({ flows: z.array(diagram).min(1).max(5) }).optional(),
  catalog: catalogSchema.optional(),
  mainFlow: scan.extend({ diagram }).optional(),
});

const nameSchema = text(96);
const safeName = (value: string) => /^[\p{L}\p{N}_$.:~-]{1,96}$/u.test(value) && nameSchema.safeParse(value).success;
const primaryEntry = /^(?:main|wmain|WinMain|wWinMain|Main|activate|bootstrap|app_main)$/;
const entry = /^(?:init|run|start|stop|handle|process|dispatch|execute|listen|receive|connect|recover|retry|shutdown|close|exit|worker|thread|callback|on[_a-z])|(?:Thread|Handler|Callback|Worker|Loop|Task)$/i;
const unique = (refs: Array<string | undefined>) => [...new Set(refs.filter((id): id is string => !!id))];

// Rank entry points and connected definitions within a file. Rotate through
// directories and files before taking more symbols from any single file.
export function architectureTask(index: ProjectIndex, digests: Record<string, string>, skipped: number, budget = 36000, mainOnly = false) {
  type Candidate = { path: string; symbol?: ProjectSymbol; rank: number };
  const groups = new Map<string, Candidate[][]>();
  const definitions = new Map<string, Candidate>();
  let start: Candidate | undefined;
  let count = 0, partial = skipped > 0;
  for (const file of index.files.values()) {
    const path = file.path;
    if (!digests[path] || path.length > 1600) { partial = true; continue; }
    const dir = posix.dirname(path);
    const rows: Candidate[] = [];
    for (const s of file.symbols) {
      if (!s.definition) continue;
      if (!safeName(s.name)) { partial = true; continue; }
      const rank = (primaryEntry.test(s.name) ? 2000 : entry.test(s.name) ? 1000 : 0) + Math.min(40, index.outgoing(s.id).length) * 2 +
        Math.min(30, index.incoming(s.id).length) + (s.kind === "type" ? 8 : 0);
      const row = { path, symbol: s, rank };
      rows.push(row);
      if (s.kind === "function") {
        definitions.set(index.canonical(s.id), row);
        if (!start || rank > start.rank) start = row;
      }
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
  // Leave room for resolved downstream calls, even when many directories
  // would otherwise fill the sample before a second function from one file.
  const trace = new Set<Candidate>();
  const limit = Math.min(48, Math.floor(max / 3));
  if (start && limit > 0) trace.add(start);
  // Reserve part of the trace budget for independent triggers. A busy main()
  // should not crowd out event callbacks, workers and shutdown paths.
  const roots = Math.floor(limit / 3);
  if (roots > 1) {
    const candidates = [...definitions.values()].filter(row => row.rank >= 1000 ||
      (row.symbol && !index.incoming(row.symbol.id).length && index.outgoing(row.symbol.id).length > 1));
    candidates.sort((a,b) => b.rank - a.rank);
    const used = new Set([start?.path]);
    for (const distinctFiles of [true, false]) {
      for (const candidate of candidates) {
        if (trace.size >= roots) break;
        if (distinctFiles && used.has(candidate.path)) continue;
        trace.add(candidate);
        used.add(candidate.path);
      }
    }
  }
  for (const row of trace) {
    if (trace.size >= limit) break;
    if (!row.symbol) continue;
    for (const call of index.outgoing(row.symbol.id)) {
      const callee = index.resolve(call).target;
      const next = callee && definitions.get(index.canonical(callee.id));
      if (next) trace.add(next);
      if (trace.size >= limit) break;
    }
  }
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
  const path = trace.values();
  for (const group of queue) {
    if (selected.length >= max) break;
    if (selected.length % 3 === 0) {
      const step = path.next();
      if (!step.done) selected.push(step.value);
    }
    const next = group.next();
    if (!next.done) {
      if (!trace.has(next.value) && selected.length < max) selected.push(next.value);
      queue.push(group);
    }
  }
  for (const row of path) if (selected.length < max) selected.push(row);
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
    const scope = mainOnly ? "mainFlow" : "architecture";
    const input = '{\n "scope": "' + scope + '",\n "partial": ' + meta.partial + ',\n "targets": [\n' +
      targets.map(row => JSON.stringify(row)).join(",\n") + "\n ]\n}";
    const size = Buffer.byteLength(input);
    if (size <= budget) {
      const batch: Batch = { indices: [], whole: false, analysis: scope, input };
      return { batch, anchors, meta, files: [...files.keys()] };
    }
    selected.length = Math.floor(selected.length * budget / size);
  }
  throw new SummaryError("noSources");
}

type FlowItem = NonNullable<Report["catalog"]>["items"][number];
export function flowMarkdown(item: FlowItem, en: boolean) {
  const lines = ["# " + plain(item.title), "", plain(item.summary), "",
    en ? "Static inference. Check against the saved source." : "静态推断，请结合已保存的源码核对。", ""];
  function append(scene: NonNullable<FlowItem["detail"]>, heading: string) {
    const { graph, events } = scene;
    lines.push("## " + plain(heading), "", new Date(scene.time).toISOString() + " · " + plain(scene.model), "",
      plain(graph.caption ?? ""), "");
    if (graph.partial) lines.push(en ? "Partial evidence." : "仅覆盖部分线索。", "");
    const actors = new Map<string, string>();
    for (const e of events) for (const p of [e.from, e.to]) if (!actors.has(p.module)) actors.set(p.module, "P" + actors.size);
    lines.push("```mermaid", "sequenceDiagram", "  autonumber");
    for (const [name, id] of actors) lines.push("  participant " + id + " as " + label(name));
    events.forEach((e, i) => {
      const from = actors.get(e.from.module), to = actors.get(e.to.module);
      const arrow = e.kind === "return" ? "-->>" : e.kind === "async" ? "-)" : "->>";
      if (e.control) lines.push("  Note over " + from + ": " + label(e.control));
      lines.push("  " + from + arrow + to + ": " + label((graph.nodes[i] ?? invalid()).label) + " · " + label(e.to.name));
    });
    if (scene.linksPending) {
      lines.push("```", "", en ? "Flowchart links pending." : "流程图连线待补齐。", "");
    } else {
      lines.push("```", "", "```mermaid", "flowchart TD");
      const ids = new Map(graph.nodes.map((n, i) => [n.id, "S" + (i + 1)]));
      for (const n of graph.nodes) {
        const branch = n.stage === "branch";
        lines.push("  " + ids.get(n.id) + (branch ? '{"' : '["') + label(n.label) + (branch ? '"}' : '"]'));
      }
      for (const e of graph.edges) lines.push("  " + ids.get(e.from) + " -->" +
        (e.label ? '|"' + label(e.label) + '"|' : "") + " " + ids.get(e.to));
      lines.push("```", "");
    }
    events.forEach((e, i) => {
      const n = graph.nodes[i] ?? invalid();
      lines.push("### " + (i + 1) + " · " + plain(n.label), "",
        plain(e.from.name) + " → " + plain(e.to.name) + " · " + plain(n.detail ?? "") +
          (e.source ? en ? " · static call" : " · 静态调用" : en ? " · inferred" : " · AI 推断"), "",
        plain(n.hint ?? ""), "");
      if (e.control) lines.push(plain(e.control), "");
      if (e.input) lines.push((en ? "Input · " : "输入 · ") + plain(e.input), "");
      if (e.output) lines.push((en ? "Output · " : "输出 · ") + plain(e.output), "");
    });
  }
  if (item.detail) append(item.detail, item.detail.title);
  for (const drill of item.drills) {
    const index = (item.detail ?? invalid()).events.findIndex(e => e.node === drill.node);
    append(drill.scene, (en ? "Step " : "步骤 ") + (index + 1) + " · " + drill.scene.title);
  }
  return lines.join("\n");
}

function invalid(): never { throw new SummaryError("architecture"); }

export function restoreArchitecture(value: unknown) {
  const check = record.safeParse(value);
  if (!check.success) invalid();
  const data = check.data;
  const { result, mainFlow, key, time, model, files, sampled, skipped } = data;
  const destinations = new Map<string, Anchor>();
  function render(d: z.infer<typeof diagram>, sourceScan: z.infer<typeof scan>, i: number | "main") {
    const { anchors, key, partial } = sourceScan;
    const ids = new Map<string, string>();
    const graph: ProjectGraph = { nodes: [], edges: [], partial, caption: d.summary };
    for (const n of d.nodes) {
      const source = anchors[n.target];
      if (!source || source.end < source.start) problem("target", ids.size + 1);
      if (ids.has(n.id)) problem("duplicate", ids.size + 1);
      const id = key + "-" + i + "-" + ids.size;
      ids.set(n.id, id);
      destinations.set(id, source);
      graph.nodes.push({ id, kind: i ? "step" : "module", label: n.title, hint: n.detail,
        detail: source.path + ":" + source.line, openable: true });
    }
    const seen = new Set<string>();
    for (const e of d.edges) {
      const from = ids.get(e.from), to = ids.get(e.to);
      if (!from || !to || from === to) problem("edge", seen.size + 1);
      if (seen.has(from + "/" + to)) problem("duplicate", seen.size + 1);
      seen.add(from + "/" + to);
      graph.edges.push({ id: key + "-" + i + "-e" + seen.size, from, to, kind: i ? "flow" : "depends", label: e.label ?? undefined });
    }
    if (i) {
      const reached = new Set([graph.nodes[0]?.id ?? invalid()]);
      for (const id of reached) for (const edge of graph.edges) if (edge.from === id) reached.add(edge.to);
      if (reached.size !== graph.nodes.length) problem("disconnected", graph.nodes.findIndex(n => !reached.has(n.id)) + 1);
    }
    if (i === "main") graph.nodes.forEach((node, index) => {
      const outputs = graph.edges.filter(edge => edge.from === node.id).length;
      node.stage = !index ? "entry" : outputs > 1 ? "branch" : outputs ? "step" : "outcome";
    });
    return { title: d.title, graph };
  }
  const business = data.business;
  const diagrams = result.architecture ? [render(result.architecture, data, 0)] : [];
  const flows = business?.flows ?? result.flows;
  if (!diagrams.length && !flows.length && !mainFlow && !data.catalog) invalid();
  diagrams.push(...flows.map((d, i) => render(d, business ?? data, i + 1)));
  const report: Report = { key, time, model, files, sampled, skipped, diagrams, hasArchitecture: !!result.architecture };
  if (business) {
    const { key, time, model, files, sampled, skipped } = business;
    report.business = { key, time, model, files, sampled, skipped };
  }
  if (mainFlow) {
    const { key, time, model, files, sampled, skipped, diagram } = mainFlow;
    report.mainFlow = { key, time, model, files, sampled, skipped, ...render(diagram, mainFlow, "main") };
  }
  if (data.catalog) report.catalog = renderCatalog(data.catalog, destinations);
  return { report, destinations, data };
}

export function readArchitecture(raw: string, task: ReturnType<typeof architectureTask>, model: string,
  previous?: ReturnType<typeof restoreArchitecture>["data"], priorCatalog = previous?.catalog) {
  const value = parseReply(raw, true);
  const metadata = { ...task.meta, model, time: Date.now(), key: randomUUID() };
  function references(graphs: z.infer<typeof diagram>[]) {
    const anchors: Record<string, Anchor> = {};
    for (const d of graphs) for (const n of d.nodes) {
      const a = task.anchors[n.target];
      if (!a) invalid();
      anchors[n.target] = a;
    }
    return anchors;
  }
  const parsed = z.object({ mainFlow: diagram }).safeParse(value);
  const catalog = value && typeof value === "object" && "catalog" in value ?
    readCatalog(value, task, model, priorCatalog) : undefined;
  if (!catalog && (!parsed.success || priorCatalog)) invalid();
  const mainFlow = parsed.success ? { ...metadata, anchors: references([parsed.data.mainFlow]), diagram: parsed.data.mainFlow } : undefined;
  if (task.batch.analysis === "mainFlow") {
    if (!previous) invalid();
    return restoreArchitecture({ ...previous, mainFlow: mainFlow ?? previous.mainFlow, catalog: catalog ?? previous.catalog });
  }
  const full = answer.safeParse(value);
  if (!full.success) invalid();
  return restoreArchitecture({ ...metadata, anchors: references([full.data.architecture, ...full.data.flows]),
    result: full.data, mainFlow, catalog });
}

export type Section = "architecture" | "mainFlow" | "business";
type Data = ReturnType<typeof restoreArchitecture>["data"];

export function missingSections(data?: Data): Section[] {
  const list: Section[] = [];
  if (!data?.result.architecture) list.push("architecture");
  if (!data?.catalog) list.push("mainFlow");
  if (!data?.business && !data?.result.flows.length) list.push("business");
  return list;
}

export function sectionTask(base: ReturnType<typeof architectureTask>, section: Section) {
  const input = base.batch.input.replace(/^\{\n "scope": "\w+"/, '{\n "scope": "' + section + '"');
  return { ...base, batch: { ...base.batch, input, analysis: section } };
}

const compactGraph = diagram.extend({
  edges: z.array(z.object({ from: ref, to: ref, label: z.preprocess(v => v === "" ? undefined : v, text(24).nullish()) })).max(24).default([]),
  nodes: z.array(z.object({ id: ref, title: text(56), detail: text(160),
    target: z.preprocess(v => typeof v === "number" || typeof v === "string" && /^\d+$/.test(v) ? "t" + v : v, target),
  })).min(1).max(14),
});

export function readSection(raw: string, task: ReturnType<typeof architectureTask>, model: string, old?: Data) {
  const value = parseReply(raw, true);
  const section = task.batch.analysis;
  const meta = { ...task.meta, key: randomUUID(), time: Date.now(), model };
  const base: Data = old ?? { ...meta, result: { flows: [] }, anchors: {} };
  if (!value || typeof value !== "object") problem("field");
  if (section === "mainFlow") {
    if ("catalog" in value) return restoreArchitecture({ ...base, catalog: readCatalog(value, task, model, old?.catalog) });
    if ("mainFlow" in value && old) return readArchitecture(raw, task, model, old);
    problem("catalog");
  }
  const anchors: Record<string, Anchor> = {};
  function graph(raw: unknown, linear: boolean) {
    const parsed = compactGraph.safeParse(raw);
    if (!parsed.success) badFields(parsed.error);
    const d = parsed.data;
    d.nodes.forEach((n, i) => { anchors[n.target] = task.anchors[n.target] ?? problem("target", i + 1); });
    if (linear && !d.edges.length) d.edges = d.nodes.slice(1).map((n, i) => ({ from: d.nodes[i]?.id ?? invalid(), to: n.id }));
    return d;
  }
  if (section === "business") {
    if (!("flows" in value) || !Array.isArray(value.flows) || !value.flows.length) problem("business");
    if (value.flows.length > 5) problem("length");
    const flows = value.flows.map(d => graph(d, true));
    return restoreArchitecture({ ...base, result: { ...base.result, flows: [] }, business: { ...meta, anchors, flows } });
  }
  if (!("architecture" in value)) problem("architecture");
  // Some providers still return the previous combined schema. Reuse valid
  // extra sections on first load without letting them invalidate this graph.
  if (!old && "flows" in value && ("catalog" in value || "mainFlow" in value)) {
    try { return readArchitecture(raw, task, model); } catch { /* validate this part independently below */ }
  }
  const architecture = graph(value.architecture, false);
  const business = base.business ?? (base.result.flows.length ? {
    key: base.key, model: base.model, time: base.time, files: base.files, sampled: base.sampled,
    skipped: base.skipped, partial: base.partial, anchors: base.anchors, flows: base.result.flows,
  } : undefined);
  return restoreArchitecture({ ...base, ...meta, anchors, business, result: { architecture, flows: [] } });
}

// Neither model text nor file names can create Markdown links, Mermaid directives,
// HTML or unquoted Mermaid identifiers. Source locations remain useful offline.
const plain = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/([\\\x60*_{}[\]()<>#+.!|~-])/g, "\\$1");
const label = (s: string) => s.replace(/[^\p{L}\p{N} ,，。·_：:.-]/gu, c => "#" + c.codePointAt(0) + ";");
export function architectureMarkdown(report: Report, en: boolean) {
  const lines = [en ? "# Project architecture and flows" : "# 全局架构与流程", "",
    new Date(report.time).toISOString() + " · " + plain(report.model), "",
    en ? "AI inference from saved code. Check against source." : "AI 根据已保存代码推断，请结合源码核对。",
    en ? "Files represented / indexed: " + report.sampled + " / " + report.files + ". Skipped: " + report.skipped :
      "提供结构线索的文件 " + report.sampled + " / 已索引 " + report.files + "，跳过 " + report.skipped, ""];
  if (report.diagrams[0]?.graph.partial) lines.push(en ? "Partial evidence." : "仅覆盖部分结构线索。", "");
  if (report.catalog) {
    const directory = report.catalog;
    lines.push(en ? "## Main flow directory" : "## 全局主流程目录", "",
      new Date(directory.time).toISOString() + " · " + plain(directory.model) + " · " + directory.sampled + "/" + directory.files, "");
    if (directory.partial) lines.push(en ? "Sampled evidence." : "仅覆盖部分结构线索。", "");
    directory.items.forEach((item, i) => {
      const title = plain(item.title);
      lines.push((i + 1) + ". " + (item.detail ? "[" + title + "](flow-" + item.id + ".md)" :
        title + (en ? " (pending)" : "（待生成）")) + " · " + plain(item.summary));
    });
    lines.push("");
  }
  const main = report.mainFlow;
  const offset = report.hasArchitecture === false ? 1 : 0;
  const diagrams = report.diagrams.map(({ title, graph }, i) => ({
    title, graph, main: false, section: i + offset ? (en ? "Flow " : "业务流程 ") + (i + offset) : en ? "Architecture" : "架构图",
  }));
  if (main) diagrams.splice(1, 0, { title: main.title, graph: main.graph, main: true,
    section: en ? "Global main flow" : "全局主流程" });
  for (const d of diagrams) {
    const { title, graph } = d;
    const ids = new Map(graph.nodes.map((n,j) => [n.id, "N" + j]));
    lines.push("## " + d.section + " · " + plain(title), "");
    if (!d.main && report.business && (offset || graph !== report.diagrams[0]?.graph)) {
      const b = report.business;
      lines.push(new Date(b.time).toISOString() + " · " + plain(b.model) + " · " + b.sampled + "/" + b.files, "");
      if (graph.partial) lines.push(en ? "Partial evidence." : "仅覆盖部分结构线索。", "");
    }
    if (d.main && main && main.key !== report.key) {
      lines.push(new Date(main.time).toISOString() + " · " + plain(main.model), "",
        (en ? "Files represented / indexed " : "提供线索 / 已索引 ") + main.sampled + "/" + main.files +
        (en ? " · Skipped " : " · 跳过 ") + main.skipped, "");
      if (graph.partial) lines.push(en ? "Partial evidence." : "仅覆盖部分结构线索。", "");
    }
    lines.push(plain(graph.caption ?? ""), "", "\x60\x60\x60mermaid", "flowchart TD");
    for (const n of graph.nodes) {
      const [open, close] = n.stage === "branch" ? ["{", "}"] :
        n.stage === "entry" || n.stage === "outcome" ? ["([", "])"] : ["[", "]"];
      lines.push("  " + ids.get(n.id) + open + '"' + label(n.label) + '"' + close);
    }
    for (const e of graph.edges) lines.push("  " + ids.get(e.from) + " -->" + (e.label ? '|"' + label(e.label) + '"|' : "") + " " + ids.get(e.to));
    lines.push("\x60\x60\x60", "");
    for (const n of graph.nodes) lines.push("- **" + plain(n.label) + "**　" + plain(n.hint ?? "") + "　" + plain(n.detail ?? ""));
    lines.push("");
  }
  return lines.join("\n");
}
