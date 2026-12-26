import { z } from "zod";

const count = z.number().int().nonnegative();
const id = z.string().min(1).max(128);
const text = z.string().max(2048);
const link = z.object({ id, label: text, detail: text.optional() });
const links = z.array(link).max(100).optional();
const flag = z.boolean().optional();
const node = z.object({
  id, kind: z.enum(["function", "type", "file", "folder", "root", "unresolved", "module", "step"]),
  stage: z.enum(["entry", "branch", "step", "outcome"]).optional(),
  label: text, detail: text.optional(), hint: text.optional(), expandable: flag, expanded: flag,
  openable: flag, definition: flag, links, badge: text.optional(),
  classKind: z.enum(["class", "struct", "interface"]).optional(),
  declaration: text.optional(), classComment: text.optional(),
  members: z.array(z.object({
    id, kind: z.enum(["field", "method"]), name: text, signature: text, line: count,
    access: text.optional(), comment: text.optional(),
  })).max(240).optional(),
  truncated: flag,
});
const edge = z.object({
  id, from: id, to: id, kind: z.enum(["call", "include", "contains", "candidate", "service",
    "inherits", "implements", "composes", "associates", "depends", "flow"]),
  label: text.optional(), recursive: flag, links,
});
export const projectGraph = z.object({
  nodes: z.array(node).max(100), edges: z.array(edge).max(400), current: id.optional(),
  partial: z.boolean(), caption: text.optional(),
  classKey: id.optional(),
});
export const projectState = z.object({
  phase: z.enum(["idle", "indexing", "ready", "cancelled", "error", "unavailable"]),
  generation: count, done: count, total: count, skipped: count,
  root: text.optional(), message: text.optional(), back: z.boolean(),
  currentType: text.optional(),
  calls: projectGraph.optional(), map: projectGraph.optional(), classes: projectGraph.optional(),
  hints: z.array(z.object({
    callId: id, text,
    // Resolved direct initializers are discovered only after indexing.
    initializer: z.object({ nodeId: id, label: text, line: count }).optional(),
  })).optional(),
});
export const projectAction = {
  action: z.enum(["start", "cancel", "refresh", "back", "open", "definition", "expand", "collapse", "locate", "findClass"]),
  id: id.optional(), view: z.enum(["calls", "map", "classes"]).optional(),
  callId: id.optional(), generation: count.optional(),
};
export type ProjectState = z.infer<typeof projectState>;
export type ProjectNode = z.infer<typeof node>;
export type ProjectEdge = z.infer<typeof edge>;
export type ProjectGraph = z.infer<typeof projectGraph>;
export type ProjectLink = z.infer<typeof link>;
