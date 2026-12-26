import { z } from "zod";
import type { AiItem, ReadingSnapshot } from "@tracer/core";
import { sourceDigest } from "./indexFiles";
import { parseReply, screenPlan, SummaryError, text, type Batch } from "./summary";

type SymbolRow = ReadingSnapshot["symbols"][number];
export type GuideWork = {
  notes: Map<string, AiItem>;
  batches: Batch[];
  scheduled: Set<number>;
  model?: string;
};

export function guideScope(s: ReadingSnapshot) {
  const type = s.fileGuide?.typeId;
  return type ? s.symbols.filter(row => row.nodeId === type || row.ownerId === type) : s.symbols;
}

// Only a projection of host-parsed declarations is eligible for requests.
// Do not include hover text, source comments, initializers, paths or function bodies.
function declaration(value: string) {
  return value.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/.*$/g, " ")
    .replace(/"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\x60[^\x60]*(?:\x60|$)/g, "…")
    .trim().slice(0, 300);
}

export function guidePlan(s: ReadingSnapshot) {
  const names = new Map(s.symbols.map(row => [row.nodeId, declaration(row.name)]));
  const members = new Map<string, string[]>();
  for (const row of s.symbols) {
    if (!row.ownerId) continue;
    const list = members.get(row.ownerId) ?? [];
    if (list.length < 12) list.push(declaration(row.name).slice(0, 48));
    members.set(row.ownerId, list);
  }
  const targets = s.symbols.map((row, i) => ({
    target: "t" + i, kind: row.category, name: names.get(row.nodeId), owner: row.ownerId && names.get(row.ownerId),
    signature: declaration(row.signature ?? row.name), members: members.get(row.nodeId), calls: row.callees,
  }));
  const key = "guide-" + sourceDigest(JSON.stringify([s.viewKey.split("/")[0], s.language, targets])) + ".json";
  return { key, targets, indices: new Map(s.symbols.map((row, i) => [row.nodeId, i])) };
}
export type GuidePlan = ReturnType<typeof guidePlan>;

export function scheduleGuide(plan: GuidePlan, work: GuideWork, scope: SymbolRow[], refresh = false) {
  const batches: Batch[] = [];
  let batch: Batch = { indices: [], input: "", analysis: "guide", whole: false };
  let size = 0;
  for (const row of scope) {
    const i = plan.indices.get(row.nodeId);
    if (i === undefined || work.scheduled.has(i) || (!refresh && work.notes.has(row.nodeId))) continue;
    const target = plan.targets[i];
    if (!target) throw new SummaryError("invalid", "target");
    const code = JSON.stringify(target);
    screenPlan({ signature: code, complete: false, targets: [] });
    if (batch.indices.length >= 12 || size + code.length > 5600) {
      batches.push(batch);
      batch = { indices: [], input: "", analysis: "guide", whole: false };
      size = 0;
    }
    batch.indices.push(i);
    size += code.length;
  }
  if (batch.indices.length) batches.push(batch);
  for (const part of batches) {
    part.input = JSON.stringify({ scope: "declarations", targets: part.indices.map(i => plan.targets[i]) }, null, 1);
    for (const i of part.indices) work.scheduled.add(i);
    work.batches.push(part);
  }
}

const note = z.strictObject({ brief: text(48), detail: text(320).optional() });
const answer = z.strictObject({ items: z.array(note.extend({ target: z.string().max(16) })).max(12) });
const cache = z.strictObject({ model: z.string().min(1).max(200), rows: z.array(note.extend({ nodeId: z.string().max(128) })) });

export function readNotes(plan: GuidePlan, value: unknown) {
  const data = cache.safeParse(value);
  if (!data.success || data.data.rows.some(row => !plan.indices.has(row.nodeId))) return;
  return { model: data.data.model, notes: new Map(data.data.rows.map(row => [row.nodeId, row])) };
}

export function guideReply(s: ReadingSnapshot, batch: Batch, reply: string): AiItem[] {
  const result = answer.safeParse(parseReply(reply, true));
  if (!result.success) throw new SummaryError("invalid", "schema");
  const expected = new Map(batch.indices.map(i => ["t" + i, s.symbols[i]?.nodeId]));
  const rows = result.data.items.map(({ target, ...item }) => {
    const nodeId = expected.get(target);
    if (!nodeId) throw new SummaryError("invalid", "target");
    expected.delete(target);
    return { nodeId, ...item };
  });
  if (expected.size) throw new SummaryError("invalid", "omitted");
  return rows;
}
