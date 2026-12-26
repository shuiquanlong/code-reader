import { z } from "zod";
import { diagramSchema } from "../schema/diagram";
import { projectAction, projectGraph, projectState } from "./project";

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
const aiModule = z.enum(["flow", "calls", "classes", "map", "architecture"]);
export type AiModule = z.infer<typeof aiModule>;
const aiAction = z.enum(["analyze", "refreshAnalysis", "moduleAuto", "visit", "stopAnalysis", "generate", "cancel", "continue", "retry", "regenerate", "hide", "show", "clear", "revoke", "model",
  "local", "copy", "copyFailed", "paste", "file", "confirmation", "whole",
  "outline", "context", "classes", "clearClasses", "automation", "hover", "leave", "remote", "forgetRemote", "cache",
  "architecture", "architectureMain", "architectureBusiness", "architectureFill", "architectureFlow", "architectureBatch", "architectureRefresh", "architectureDrill", "architectureVisit", "architectureCancel", "architectureSetup", "architectureDoc", "architectureSource", "cacheSettings"]);
export const aiItem = z.strictObject({
  nodeId: id, spanIndex: index.optional(), brief: id.max(96), detail: id.max(5400).optional(),
  origin: id.max(200).optional(),
});
export const aiOutline = z.strictObject({
  key: id, partial: z.boolean(), origin: id.max(200),
  nodes: z.array(z.strictObject({
    id, kind: z.enum(["step", "decision", "outcome"]), title: id.max(96), detail: id.max(192).optional(),
    nodeId: id, spanIndex: index.optional(), line, members: z.array(id).max(1200),
  })).min(1).max(6),
  edges: z.array(z.strictObject({ from: id, to: id, label: id.max(32).optional() })).max(12),
});
export type AiOutline = z.infer<typeof aiOutline>;
const scanInfo = {
  key: id, time: index, model: id.max(200), files: index, sampled: index, skipped: index,
};
const participant = z.strictObject({ module: id.max(256), name: id.max(256) });
const flowScene = z.strictObject({
  linksPending: z.boolean().optional(),
  ...scanInfo, title: id.max(128), graph: projectGraph,
  events: z.array(z.strictObject({
    node: id, from: participant, to: participant, source: id.optional(),
    kind: z.enum(["call", "async", "return", "local"]), control: id.max(128).optional(),
    input: id.max(360).optional(), output: id.max(360).optional(),
  })).min(1).max(32),
});
const flowCatalog = z.strictObject({
  ...scanInfo, partial: z.boolean(), revision: id,
  items: z.array(z.strictObject({
    id, title: id.max(128), summary: id.max(360), entry: id.max(256), detail: flowScene.optional(),
    drills: z.array(z.strictObject({ node: id, scene: flowScene })).max(32),
  })).min(1).max(256),
});
const architecture = z.strictObject({
  section: z.enum(["architecture", "mainFlow", "business"]).optional(),
  retries: z.array(z.strictObject({ id: id.optional(), attempt: index.max(5), limit: index.max(5), links: z.boolean() })).max(4).optional(),
  activeFlows: z.array(id).max(4).optional(),
  failedFlows: z.array(id).max(256).optional(), activeFlow: id.optional(), queueDone: index.optional(), queueTotal: index.optional(),
  root: z.string().max(200).optional(),
  blocked: z.enum(["workspace", "choose", "trust", "remote"]).optional(),
  phase: z.enum(["idle", "loading", "selecting", "scanning", "confirming", "generating", "error"]),
  startedAt: index.optional(), timeoutMinutes: index.max(1440).optional(),
  message: z.string().max(1024).optional(), done: index.optional(), total: index.optional(),
  report: z.strictObject({
    ...scanInfo,
    catalog: flowCatalog.optional(),
    mainFlow: z.strictObject({ ...scanInfo, title: id.max(128), graph: projectGraph }).optional(),
    hasArchitecture: z.boolean().optional(), business: z.strictObject(scanInfo).optional(),
    diagrams: z.array(z.strictObject({ title: id.max(128), graph: projectGraph })).max(6),
  }).optional(),
});
const graphAnalysis = z.strictObject({
  key: id, text: z.string().max(2400).optional(), model: id.max(200).optional(), message: z.string().max(1024).optional(),
  startedAt: index.optional(), timeoutMinutes: index.max(1440).optional(), loading: z.boolean().optional(),
});
const readingAi = z.strictObject({
  moduleAuto: z.boolean().optional(), autoModel: id.max(200).optional(),
  callsAnalysis: graphAnalysis.optional(), mapAnalysis: graphAnalysis.optional(),
  fileNotes: z.array(aiItem).optional(),
  functionJob: z.strictObject({ kind: z.enum(["summary", "outline", "combined", "guide"]), startedAt: index, timeoutMinutes: index.max(1440) }).optional(),
  architecture: architecture.optional(),
  localResult: z.boolean().optional(),
  mode: z.enum(["off", "manual", "hover", "auto"]), phase: z.enum(["idle", "running", "done", "error", "unavailable"]),
  outline: aiOutline.optional(),
  classGuide: z.object({ key: id.max(128), rows: z.array(aiItem).max(1650), model: id.max(200) }).optional(),
  classJob: id.max(128).optional(),
  classProgress: z.strictObject({ members: z.boolean(), startedAt: index, timeoutMinutes: index.max(1440),
    batch: index, batches: index }).optional(),
  classNotice: z.string().max(1024).optional(),
  insights: z.array(aiItem).max(12).optional(),
  enhanced: z.boolean().optional(),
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
  macros: z.object({ active: z.boolean(), assumptions: z.string().max(1024), resolved: index, unknown: index, invalid: z.boolean() }).optional(),
  project: projectState.optional(),
  ...event, type: z.literal("readingSnapshot"), viewKey: id, fileName: z.string(),
  title: z.string(), line, diagram: diagramSchema.nullable(), sources: z.array(source),
  focus: focus.nullable(), pinned: z.boolean(), notice: z.string().optional(),
  panelHover: z.boolean().optional(), walk: walkState.nullable().optional(), speed: z.number().optional(), canWalk: z.boolean().optional(),
  language: z.enum(["zh-CN", "en"]).optional(), reducedMotion: z.boolean().optional(),
  page: z.object({
    index, count: line, total: line, start: line, end: line, truncated: z.boolean(),
    links: z.array(z.object({nodeId: id, index})),
  }).optional(),
  parentType: z.strictObject({ nodeId: id, name: z.string() }).optional(),
  fileGuide: z.strictObject({ typeId: id.optional() }).optional(),
  symbols: z.array(z.object({ nodeId: id, name: z.string(), line, kind: id.optional(), summary: z.string().optional(),
    category: z.enum(["type", "definition", "declaration", "field"]).optional(), ownerId: id.optional(),
    callees: z.array(z.string()).optional(), signature: z.string().optional(), comment: z.string().optional(), truncated: z.boolean().optional() })), measure: z.boolean(),
});
export type NodeSourceSpan = z.infer<typeof source>;
export type ReadingSnapshot = z.infer<typeof snapshot>;
export type ReadingStamp = Pick<ReadingSnapshot, "sessionId" | "revision" | "documentVersion">;
export type ReadingFocus = z.infer<typeof focus>;

export const readingEvents = [
  snapshot,
  z.object({ ...event, type: z.literal("readingProject"), viewKey: id, project: projectState }),
  z.object({ ...event, type: z.literal("readingAi"), viewKey: id, ai: readingAi }),
  z.object({ ...event, type: z.literal("walkChanged"), walk: walkState.nullable(), speed: z.number() }),
  z.object({ ...event, type: z.literal("focusChanged"), focus: focus.nullable() }),
  z.object({ ...event, type: z.literal("readingState"), pinned: z.boolean(), busy: z.boolean(), notice: z.string().optional() }),
] as const;

// Only identifiers may come back across this boundary. The host owns all source locations.
export const readingMethods = {
  readingProject: { params: z.strictObject({ ...stamp, viewKey: id, ...projectAction }), result: z.boolean() },
  readingMacros: { params: z.strictObject({ ...stamp }), result: z.boolean() },
  readingAi: { params: z.strictObject({ ...stamp, viewKey: id, action: aiAction,
    module: aiModule.optional(), generation: index.optional(), nodeId: id.max(256).optional(), classKey: id.max(128).optional() }), result: z.boolean() },
  walk: { params: z.strictObject({ ...stamp, action: walkAction }), result: z.boolean() },
  walkSpeed: { params: z.strictObject({ ...stamp, speed }), result: z.boolean() },
  readingGuide: { params: z.strictObject({ ...stamp, typeId: id.optional() }), result: z.boolean() },
  readingPage: { params: z.strictObject({ ...stamp, index }), result: z.boolean() },
  readingReady: { params: z.strictObject({}), result: z.null() },
  revealNode: { params: z.strictObject({ ...stamp, ...target }), result: z.boolean() },
  pinReading: { params: z.strictObject({ ...stamp, pinned: z.boolean() }), result: z.boolean() },
  readingFrame: {
    params: z.strictObject({ ...stamp, focus: focus.nullable(), zoom: z.number().positive(), viewKey: id, fitCount: index }),
    result: z.null(),
  },
} as const;
