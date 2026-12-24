import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AiOutline } from "@tracer/core";
import type { ControlEdgeMeta, SummaryPlan, SummaryTarget } from "@tracer/core/engine";
import { contextRows } from "./contextEvidence";
import { parseReply, screenPlan, SummaryError, text, type Batch } from "./summary";

type OutlineTask = { batch: Batch; targets: SummaryTarget[]; partial: boolean };

// Keep one anchor per original statement, including separate rows in a
// grouped card. No static stages or diagram edges are supplied to the model.
export function outlineTask(plan: SummaryPlan, control: readonly ControlEdgeMeta[]): OutlineTask {
  screenPlan(plan);
  const rows = contextRows(plan, control);
  if (!rows.length) throw new SummaryError("emptyOutline");
  const targets = rows.map(r => r.target);
  const data = rows.map(({ target, index, guard }) => {
    const fields = ["t" + index, target.line, target.kind, target.code];
    if (guard?.condition !== undefined) fields.push("t" + guard.condition + ":" + guard.branch);
    return JSON.stringify(fields);
  });
  const header = JSON.stringify({ scope: "outline", signature: plan.signature, complete: plan.complete,
    boundaries: plan.boundaries }, null, 1);
  const input = header.slice(0, -2) + ',\n "targets": [\n' + data.join(",\n") + "\n ]\n}";
  if (Buffer.byteLength(input) > 48000) throw new SummaryError("size");
  return { batch: { analysis: "outline", whole: false, indices: [], input }, targets, partial: !plan.complete };
}

const ref = z.union([z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/), z.number().int().nonnegative()]).transform(String);
const anchor = z.string().regex(/^t(0|[1-9]\d{0,4})$/).transform(s => Number(s.slice(1)));
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(
  v => v === null || (typeof v === "string" && !v.trim()) ? undefined : v, schema.optional());
const result = z.object({
  nodes: z.array(z.object({
    id: ref, title: text(48), detail: optional(text(96)), target: anchor, last: optional(anchor),
    kind: z.enum(["step", "decision", "outcome"]).default("step"),
  })).min(1).max(6),
  edges: z.array(z.object({
    from: ref, to: ref, label: optional(text(16)),
  })).max(12),
});

function invalid(): never { throw new SummaryError("invalid", "outline"); }

// The rendered graph belongs to the model. Only the source resolver, safe
// display IDs, layout and bounds are local. Never guess missing connections.
export function readOutline(answer: string, task: OutlineTask, origin: string): AiOutline {
  const parsed = result.safeParse(parseReply(answer, true));
  if (!parsed.success) invalid();
  const ids = new Map<string, string>();
  const nodes = parsed.data.nodes.map((n, index) => {
    const target = task.targets[n.target];
    const end = n.last ?? n.target;
    if (ids.has(n.id) || !target || end < n.target || !task.targets[end]) invalid();
    const id = "ai-" + index;
    ids.set(n.id, id);
    const members = [...new Set(task.targets.slice(n.target, end + 1).map(t => t.nodeId))];
    if (members.length > 1200) invalid();
    return { id, kind: n.kind, title: n.title, detail: n.detail, line: target.line,
      nodeId: target.nodeId, spanIndex: target.spanIndex, members };
  });
  const seen = new Set<string>();
  const edges = parsed.data.edges.map(e => {
    const from = ids.get(e.from), to = ids.get(e.to);
    const key = JSON.stringify([from, to, e.label]);
    if (!from || !to || from === to || seen.has(key)) invalid();
    seen.add(key);
    return { from, to, label: e.label };
  });
  const first = nodes[0];
  if (!first) invalid();
  const reachable = new Set([first.id]);
  for (const id of reachable) for (const edge of edges) if (edge.from === id) reachable.add(edge.to);
  if (reachable.size !== nodes.length) invalid();
  return { key: randomUUID(), origin, partial: task.partial, nodes, edges };
}
