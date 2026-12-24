import { z } from "zod";
import { diagramSchema } from "../schema/diagram";

const id = z.string().min(1);
const index = z.number().int().nonnegative();
const line = z.number().int().positive();
const range = z.object({ start: index, end: index });
const span = range.extend({ spanIndex: index, line, text: z.string() });
const call = range.extend({ callId: id, summary: z.string().optional(), spanIndex: index });
// Local entry documentation. These fields never belong to a model request.
const usage = z.object({
  signature: id, description: z.string().optional(), pattern: id.optional(),
  parameters: z.array(z.object({ declaration: id, doc: id.optional(), hint: id.optional(), example: id.optional() })),
  returnType: id.optional(), returns: z.array(id), notes: z.array(id),
  exits: z.array(id), calls: z.array(id), partial: z.boolean(),
});
const source = z.object({
  nodeId: id, spans: z.array(span), calls: z.array(call),
  usage: usage.optional(),
  summary: z.string().optional(), identifierSpan: range.optional(), functionSpan: range.optional(),
});
const stamp = { sessionId: id, revision: index, documentVersion: index };
const target = { nodeId: id, spanIndex: index.optional(), callId: id.optional() };
const focus = z.strictObject(target);
const event = { kind: z.literal("event"), ...stamp };
const walkAction = z.strictObject({
  type: z.enum(["start", "play", "pause", "next", "back", "choose", "reselect", "stop", "tick"]),
  nodeId: id.optional(), spanIndex: index.optional(), edgeId: id.optional(),
});
const speed = z.union([z.literal(0.5), z.literal(1), z.literal(1.5), z.literal(2)]);
const walkState = z.object({
  nodeId: id, spanIndex: index, step: index,
  status: z.enum(["playing", "paused", "choice", "stopped", "guard"]),
  explanation: z.string(), choices: z.array(z.object({ edgeId: id, label: z.string() })),
  viaEdgeId: id.optional(), canBack: z.boolean(), canReselect: z.boolean(),
  loopCount: index.optional(), reason: z.string().optional(),
});
export type WalkAction = z.infer<typeof walkAction>;
export type WalkState = z.infer<typeof walkState>;
const aiAction = z.enum(["generate", "cancel", "continue", "retry", "regenerate", "hide", "show", "clear", "revoke", "model",
  "local", "copy", "copyFailed", "paste", "file", "confirmation", "whole"]);
const aiItem = z.strictObject({
  nodeId: id, spanIndex: index.optional(), brief: id.max(96), detail: id.max(5400).optional(),
  origin: id.max(200).optional(),
});
const readingAi = z.strictObject({
  mode: z.enum(["off", "manual"]), phase: z.enum(["idle", "running", "done", "error", "unavailable"]),
  message: z.string().max(1024).optional(), visible: z.boolean(), items: z.array(aiItem).max(1200),
  total: index, pending: index, failed: index, batch: index, batches: index,
  model: z.string().max(200).optional(), authorized: z.boolean(),
  transfer: z.boolean().optional(), waiting: z.boolean().optional(),
  skipConfirmation: z.boolean().optional(),
  allPages: z.boolean().optional(), overview: z.enum(["running", "retry"]).optional(),
  guide: aiItem.optional(),
});
export type AiAction = z.infer<typeof aiAction>;
export type AiItem = z.infer<typeof aiItem>;
export type ReadingAi = z.infer<typeof readingAi>;
const snapshot = z.object({
  ai: readingAi.optional(),
  ...event, type: z.literal("readingSnapshot"), viewKey: id, fileName: z.string(),
  title: z.string(), line, diagram: diagramSchema.nullable(), sources: z.array(source),
  focus: focus.nullable(), pinned: z.boolean(), notice: z.string().optional(),
  panelHover: z.boolean().optional(), walk: walkState.nullable().optional(), speed: z.number().optional(), canWalk: z.boolean().optional(),
  language: z.enum(["zh-CN", "en"]).optional(), reducedMotion: z.boolean().optional(),
  page: z.object({
    index, count: line, total: line, start: line, end: line, truncated: z.boolean(),
    links: z.array(z.object({nodeId: id, index})),
  }).optional(),
  symbols: z.array(z.object({ nodeId: id, name: z.string(), line, kind: id.optional(), summary: z.string().optional() })), measure: z.boolean(),
});
export type NodeSourceSpan = z.infer<typeof source>;
export type ReadingSnapshot = z.infer<typeof snapshot>;
export type ReadingStamp = Pick<ReadingSnapshot, "sessionId" | "revision" | "documentVersion">;
export type ReadingFocus = z.infer<typeof focus>;

export const readingEvents = [
  snapshot,
  z.object({ ...event, type: z.literal("readingAi"), viewKey: id, ai: readingAi }),
  z.object({ ...event, type: z.literal("walkChanged"), walk: walkState.nullable(), speed: z.number() }),
  z.object({ ...event, type: z.literal("focusChanged"), focus: focus.nullable() }),
  z.object({ ...event, type: z.literal("readingState"), pinned: z.boolean(), busy: z.boolean(), notice: z.string().optional() }),
] as const;

// Only identifiers may come back across this boundary. The host owns all source locations.
export const readingMethods = {
  readingAi: { params: z.strictObject({ ...stamp, viewKey: id, action: aiAction }), result: z.boolean() },
  walk: { params: z.strictObject({ ...stamp, action: walkAction }), result: z.boolean() },
  walkSpeed: { params: z.strictObject({ ...stamp, speed }), result: z.boolean() },
  readingPage: { params: z.strictObject({ ...stamp, index }), result: z.boolean() },
  readingReady: { params: z.strictObject({}), result: z.null() },
  revealNode: { params: z.strictObject({ ...stamp, ...target }), result: z.boolean() },
  pinReading: { params: z.strictObject({ ...stamp, pinned: z.boolean() }), result: z.boolean() },
  readingFrame: {
    params: z.strictObject({ ...stamp, focus: focus.nullable(), zoom: z.number().positive(), viewKey: id, fitCount: index }),
    result: z.null(),
  },
} as const;
