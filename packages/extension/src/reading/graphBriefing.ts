import { z } from "zod";
import type { ProjectGraph } from "@tracer/core";
import { sourceDigest } from "./indexFiles";
import { parseReply, screenPlan, SummaryError, text, type Batch } from "./summary";

export type GraphView = "calls" | "map";
export type GraphSource = { graph: ProjectGraph; valid: () => Promise<boolean> };
export const graphResult = z.object({ text: z.string().min(1).max(2400), model: z.string().min(1).max(200) });

// Never serialize source paths, comments, signatures, editor hints or internal identifiers.
export function graphBriefing(view: GraphView, graph: ProjectGraph, en: boolean) {
  const ids = new Map(graph.nodes.map((n, i) => [n.id, i]));
  const nodes = graph.nodes.map((node, i) => {
    const name = node.kind === "root" ? "project" : node.label.trim().slice(0, 120);
    if (!name || /[\p{Cc}\p{Cf}]/u.test(name)) throw new SummaryError("unsafe");
    screenPlan({ signature: name, complete: false, targets: [] });
    return [i, node.kind, name];
  });
  if (!nodes.length || (view === "calls" && !graph.current)) throw new SummaryError("emptyContext");
  const edges = graph.edges.map(e => [ids.get(e.from), e.kind, ids.get(e.to)]);
  const input = JSON.stringify({ scope: view, current: graph.current && ids.get(graph.current), partial: graph.partial,
    nodes, edges }, null, 1);
  if (Buffer.byteLength(input) > 48000) throw new SummaryError("size");
  const key = view + "-" + sourceDigest(JSON.stringify([en, input, graph.nodes.map(n => n.id)])) + ".json";
  const batch: Batch = { whole: false, indices: [], analysis: view, input };
  return { key, batch };
}

export function readGraphBriefing(reply: string, view: GraphView, en: boolean) {
  const parsed = z.object({ summary: text(320), first: text(320), second: text(320) }).safeParse(parseReply(reply, true));
  if (!parsed.success) throw new SummaryError("invalid", "schema");
  const { summary, first, second } = parsed.data;
  const labels = view === "calls" ? en ? ["Upstream", "Downstream"] : ["上游调用", "下游调用"] :
    en ? ["Directory roles", "Dependencies"] : ["目录职责", "模块关系"];
  return [summary, labels[0] + " · " + first, labels[1] + " · " + second].join("\n");
}
