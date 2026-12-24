import type { ControlEdgeMeta, SummaryPlan, SummaryTarget } from "@tracer/core/engine";

// Only project complete, pre-screened targets. Neither the layout nor guard
// text (which can contain comments) is an authorized source of model input.
type Guard = { condition?: number; branch: boolean; outer?: Guard; depth: number };
type Row = { target: SummaryTarget; index: number; join: boolean; guard?: Guard };
const maxRows = 14;

// At a merge inside an outer conditional, both arms keep the same outer
// guard. Share the prefix, dropping only the divergent branch decisions.
function sharedGuard(a?: Guard, b?: Guard) {
  while (a && b && a !== b) {
    if (a.depth > b.depth) a = a.outer;
    else if (b.depth > a.depth) b = b.outer;
    else { a = a.outer; b = b.outer; }
  }
  return a && b;
}

export function contextRows(plan: SummaryPlan, control: readonly ControlEdgeMeta[]) {
  // A grouped plain node has both an aggregate and individual targets. Use
  // its individual rows once, but do not reintroduce incomplete groups.
  const full = new Set(plan.targets.filter(t => t.spanIndex === undefined).map(t => t.nodeId));
  const grouped = new Set(plan.targets.filter(t => t.spanIndex !== undefined).map(t => t.nodeId));
  const targets = plan.targets.filter(t => t.spanIndex === undefined ? !grouped.has(t.nodeId) : full.has(t.nodeId))
    .sort((a, b) => a.line - b.line);
  const byId = new Map(targets.map((t, i) => [t.nodeId, i]));
  const incoming = new Map<string, ControlEdgeMeta[]>();
  for (const edge of control) {
    const all = incoming.get(edge.to);
    if (all) all.push(edge);
    else incoming.set(edge.to, [edge]);
  }
  const rows: Row[] = [];
  const branchAt = (edge: ControlEdgeMeta): Guard | undefined => {
    const condition = byId.get(edge.from);
    const outer = condition === undefined ? undefined : rows[condition]?.guard;
    if (edge.kind === "true" || edge.kind === "false" ||
      edge.kind === "preproc-branch" || edge.kind === "preproc-skip") {
      return { condition, branch: edge.kind === "true" || edge.kind === "preproc-branch",
        outer, depth: (outer?.depth ?? 0) + 1 };
    }
    return edge.kind === "seq" ? outer : undefined;
  };
  for (const [index, target] of targets.entries()) {
    const edges = incoming.get(target.nodeId) ?? [];
    let guard = edges[0] && branchAt(edges[0]);
    for (const edge of edges.slice(1)) guard = sharedGuard(guard, branchAt(edge));
    rows.push({ target, index, join: edges.length > 1, guard });
  }
  return rows;
}

function render(rows: Row[], selected: Set<number>) {
  const output: string[] = [];
  let previous = -1;
  for (const index of [...selected].sort((a, b) => a - b)) {
    const row = rows[index];
    if (!row) continue;
    if (index !== previous + 1) output.push("[...]");
    const { guard, join, target } = row;
    const condition = guard?.condition;
    const context = !guard ? "" : condition === undefined || !selected.has(condition) ?
      " | guard omitted" : " | #" + (condition + 1) + ":" + guard.branch;
    output.push("[#" + (index + 1) + " L" + target.line + context + (join ? " | join" : "") + "] " + target.code);
    previous = index;
  }
  if (previous < rows.length - 1) output.push("[...]");
  return output;
}

// This heuristic affects selection only. Never describe an assignment as
// a confirmed write to the caller based on a parameter name alone.
function possibleWrite(code: string, names: Set<string>) {
  return code.split("\n").some(line => {
    const name = /^\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(line)?.[1];
    return !!name && (names.has(name) || name === "this") && /[^=!<>]=(?!=|>)/.test(line);
  });
}

/** Pick whole statements in a fixed budget. Give a guarded write or early
 * exit its actual branch first, then fill gaps without slicing a statement. */
export function contextEvidence(plan: SummaryPlan, control: readonly ControlEdgeMeta[] = [],
  budget: number, dependencies: readonly string[] = []) {
  const rows = contextRows(plan, control);
  const words = new Set(plan.signature.match(/[a-z_$][\w$]*/gi));
  const writes = rows.filter(r => r.target.kind === "plain" && r.target.code.length <= budget && possibleWrite(r.target.code, words));
  const exits = rows.filter(r => ["return", "co_return", "throw"].includes(r.target.kind));
  const calls = new Set(dependencies.map(name => name.split("::").at(-1)));
  const relevant = rows.filter(r => calls.size && r.target.code.length <= budget &&
    r.target.code.match(/[a-z_$][\w$]*/gi)?.some(w => calls.has(w)));
  let selected = new Set<number>();
  const take = (row?: Row) => {
    if (!row || selected.has(row.index) || row.target.code.length > budget || selected.size >= maxRows) return;
    const next = new Set(selected);
    next.add(row.index);
    const guard = row.guard;
    if (guard?.condition !== undefined) next.add(guard.condition);
    if (next.size > maxRows || render(rows, next).join("\n").length > budget) return;
    selected = next;
  };
  take(exits.at(-1));
  take(writes.at(-1));
  take(exits[0]);
  take(rows.at(-1));
  take(rows[0]);
  take(rows[1]);
  take(relevant[0]);
  // Reserve the key effects above before chasing nested conditions. Long
  // chains of early exits must not consume the whole budget by themselves.
  for (const index of selected) {
    let guard = rows[index]?.guard?.outer;
    while (guard?.condition !== undefined && selected.size < maxRows) {
      take(rows[guard.condition]);
      if (!selected.has(guard.condition)) break;
      guard = guard.outer;
    }
  }
  for (const group of [relevant, writes, exits, rows.filter(r => r.target.kind === "preproc"), rows]) {
    for (const row of group) {
      if (selected.size >= maxRows) break;
      take(row);
    }
  }
  return selected.size ? render(rows, selected) : [];
}
