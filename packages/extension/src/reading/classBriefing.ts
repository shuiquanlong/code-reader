import type { AiItem, ProjectGraph } from "@tracer/core";
import type { SummaryPlan, SummaryTarget } from "@tracer/core/engine";
import { screenPlan, SummaryError, type Batch } from "./summary";

export type ClassSource = {
  graph: ProjectGraph; names: Map<string, string>; files: string[]; valid: () => Promise<boolean>;
};

const wireLimit = 48000;
const size = (batch: Batch) => Buffer.byteLength(batch.input);
const sum = (batches: Batch[]) => batches.reduce((n, b) => n + size(b), 0);

function split(targets: SummaryTarget[], offset: number) {
  const batches: Batch[] = [];
  for (let start = 0; start < targets.length;) {
    let count = Math.min(16, targets.length - start);
    while (count) {
      const indices = Array.from({ length: count }, (_, i) => start + offset + i);
      const rows = targets.slice(start, start + count).map(({ kind, code }, i) =>
        JSON.stringify({ target: "t" + indices[i], kind, declaration: code }));
      const input = '{\n "scope": "classes",\n "targets": [\n' + rows.join(",\n") + "\n ]\n}";
      if (Buffer.byteLength(input) <= 11000) {
        batches.push({ indices, input, whole: false, classBrief: true });
        start += count;
        break;
      }
      if (!--count) throw new SummaryError("size");
    }
  }
  return batches;
}

/** Never serialize host IDs, source paths, member comments, initializers,
 * function bodies or earlier AI replies. Model text can never add or remove relationships. */
export function classBriefing(source: ClassSource, selected?: string, existing: AiItem[] = []) {
  const { graph, names } = source;
  const nodes = graph.nodes.filter(n => !selected || selected === n.id);
  if (!nodes.length || !graph.classKey) throw new SummaryError("unsafe");
  const top: SummaryTarget[] = [], members: SummaryTarget[] = [];
  const done = new Set(existing.map(r => r.nodeId));
  const name = (id: string) => {
    const value = names.get(id);
    if (!value) throw new SummaryError("unsafe");
    return value;
  };
  if (!selected) {
    const routes = graph.edges.map(e => [name(e.from), e.kind, name(e.to)].join(" "));
    top.push({ nodeId: "overview", kind: "overview", line: 1, code: routes.join("; ") || nodes.map(n => name(n.id)).join(", ") });
    for (const n of nodes) {
      const examples = (n.members ?? []).slice(0, 12).map(m => m.name + (m.kind === "method" ? "()" : ""));
      top.push({ nodeId: n.id, kind: "role", line: 1, code: [n.classKind, name(n.id), ...examples].join(" ") });
    }
    for (const e of graph.edges) {
      const facts = e.links?.slice(0, 4).map(l => l.label).join(", ");
      top.push({ nodeId: e.id, kind: "relation", line: 1, code: [name(e.from), e.kind, name(e.to), facts].filter(Boolean).join(" ") });
    }
  }
  for (const n of nodes) for (const m of n.members ?? []) {
    // Unknown defaults, comments and expressions are never useful as prompt instructions.
    const signature = /["'=#{}/\x60]|…/.test(m.signature) ? m.name : m.signature;
    members.push({ nodeId: m.id, kind: m.kind, line: m.line,
      code: [name(n.id), m.access, signature].filter(Boolean).join(" · ") });
  }
  // A retry reuses successful rows and only asks for the missing ones.
  const pending = (rows: SummaryTarget[]) => {
    const missing = rows.filter(t => !done.has(t.nodeId));
    return missing.length ? missing : rows;
  };
  const main = selected ? [] : pending(top);
  let detail = pending(members);
  const totalMembers = detail.length;
  const overview = split(main, 0);
  const extra = split(detail, main.length);
  if (sum(overview) > wireLimit || overview.length > 8) throw new SummaryError("size");
  const allowed = selected ? 16 : 8;
  let count = overview.length, bytes = sum(overview);
  const optional: Batch[] = [];
  for (const batch of extra) {
    if (count >= allowed || bytes + size(batch) > wireLimit) break;
    optional.push(batch);
    count++;
    bytes += size(batch);
  }
  // Prefer a complete explanation of the current class over a random subset
  // of neighboring fields when the whole diagram exceeds the preview budget.
  if (!selected && optional.length < extra.length) {
    const focus = nodes.find(n => n.id === graph.current) ?? nodes[0];
    const ids = new Set(focus?.members?.map(m => m.id));
    detail = detail.filter(t => ids.has(t.nodeId));
    optional.length = 0;
    const current = split(detail, main.length);
    if (overview.length + current.length <= allowed && sum(overview) + sum(current) <= wireLimit)
      optional.push(...current);
  }
  if (!overview.length && !optional.length) throw new SummaryError("emptyOutline");
  const length = optional.reduce((n, batch) => n + batch.indices.length, 0);
  const plan: SummaryPlan = { signature: "", complete: false, targets: [...main, ...detail.slice(0, length)] };
  screenPlan(plan);
  return { plan, overview, optional, remaining: totalMembers - length };
}
