import type { AiItem } from "@tracer/core";
import type { ControlEdgeMeta, ProjectIndex, ProjectSymbol, SummaryPlan } from "@tracer/core/engine";
import { contextEvidence } from "./contextEvidence";
import type { ProjectViews } from "./projectViews";
import { decodeModel, screenPlan, SummaryError, type Batch } from "./summary";

export type ContextExcerpt = {
  kind: "function" | "type" | "unresolved";
  name: string;
  signature: string;
  evidence: string[];
};
export type ContextBundle = {
  excerpts: ContextExcerpt[];
  files: string[];
  valid: () => Promise<boolean>;
};
export const dependencyBudget = 1500;

/** Follow only resolved, direct calls. Ambiguous receiver types never authorize
 * sending all matching implementations. Unresolved names have no target body. */
export function contextCandidates(index: ProjectIndex, views: Pick<ProjectViews, "targets">,
  current: ProjectSymbol) {
  const functions = new Map<string, ProjectSymbol>(), types = new Map<string, ProjectSymbol>();
  const unknown = new Set<string>();
  const includeOwner = (symbol: ProjectSymbol) => {
    const name = symbol.qualified.split("::").slice(0, -1).join("::");
    if (!name || types.size >= 2) return;
    const matches = index.matches(name).filter(t => t.kind === "type" && t.qualified === name &&
      t.definition && (!t.internal || t.path === symbol.path));
    if (matches.length === 1 && matches[0]) types.set(matches[0].id, matches[0]);
  };
  if (current.kind === "type") types.set(current.id, current);
  else {
    includeOwner(current);
    for (const call of index.outgoing(current.id).slice(0, 256)) {
      const target = views.targets(call).target;
      if (!target?.definition) {
        if (unknown.size < 2 && /^[a-z_]\w{0,79}$/i.test(call.name)) unknown.add(call.name);
        continue;
      }
      if (target.id !== current.id && functions.size < 3) {
        functions.set(target.id, target);
        includeOwner(target);
      }
    }
    const seen = new Set(current.typeRefs ?? []);
    for (const token of seen) {
      if (types.size >= 2) break;
      const defs = index.matches(token).filter(s => s.kind === "type" && s.definition && (!s.internal || s.path === current.path));
      const type = defs[0];
      if (defs.length === 1 && type) types.set(type.id, type);
    }
  }
  return { symbols: [...functions.values(), ...types.values()], unknown: [...unknown] };
}

export type Briefing = {
  batch: Batch; plan: SummaryPlan; names: string[];
};

function structured(signature: string, data: { id: string; name: string; code: string; kind: string; line: number }[],
  kind: "context"): Briefing {
  if (!data.length) throw new SummaryError("emptyContext");
  const targets = data.map(row => ({ nodeId: row.id, line: row.line, kind: row.kind, code: row.code }));
  const plan = { signature, targets, complete: false };
  screenPlan({ ...plan, signature: [signature, ...data.map(row => row.name)].join("\n") });
  const input = JSON.stringify({ scope: kind, signature, targets: data.map((r, i) =>
    ({ target: "t" + i, kind: r.kind, name: r.name, excerpt: r.code })) }, null, 1);
  if (Buffer.byteLength(input) > 48000) throw new SummaryError("size");
  return { batch: { indices: data.map((_, i) => i), input, whole: false, analysis: kind }, plan, names: data.map(r => r.name) };
}

export function contextBriefing(plan: SummaryPlan, bundle: ContextBundle, control?: readonly ControlEdgeMeta[]) {
  const rows = bundle.excerpts.map((part, i) => {
    let code = part.signature;
    if (code.length > dependencyBudget) throw new SummaryError("size");
    for (const line of part.evidence) {
      if (code.length + line.length + 1 > dependencyBudget) break;
      code += "\n" + line;
    }
    return { id: "context-" + i, name: part.name, kind: part.kind, line: 1, code };
  });
  if (!rows.length) throw new SummaryError("emptyContext");
  const excerpts = contextEvidence(plan, control, 1800, rows.map(r => r.name));
  const signature = [plan.signature, ...excerpts].join("\n");
  return structured(signature, rows, "context");
}

export function checkedBriefing(text: string, request: Briefing, en: boolean, origin: string): AiItem[] {
  const { plan, batch, names } = request;
  const result = decodeModel(text, plan, batch, undefined, en);
  if (result.issue || result.failed.length || result.items.length !== batch.indices.length)
    throw new SummaryError("invalid", result.issue ?? "omitted");
  return result.items.map((item, i) => {
    const kind = plan.targets[i]?.kind;
    const label = kind === "type" ? en ? "Type" : "类型" : kind === "unresolved" ? en ? "Hypothesis" : "推测 · 未解析" :
      en ? "Function" : "函数";
    return { ...item, origin: (batch.analysis === "context" ? label + " · " + names[i] + " · " + origin : origin).slice(0, 200) };
  });
}
