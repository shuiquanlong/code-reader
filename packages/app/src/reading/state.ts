import type { DiagramNode, HostEvent, ProjectState, ReadingAi, ReadingFocus, ReadingSnapshot, ReadingStamp, WalkState } from "@tracer/core";
import type { Viewport } from "@xyflow/react";
import { sameItems, visibleItems } from "./summary";

export interface ReadingState {
  stamp?: ReadingStamp;
  snapshot?: ReadingSnapshot;
  cursor: ReadingFocus | null;
  walk: WalkState | null;
  followWalk: boolean;
  speed: number;
  busy: boolean;
  pinned: boolean;
  notice?: string;
  ai?: ReadingAi;
  project?: ProjectState;
  hintRevision: number;
}

export const initialState: ReadingState = {
  cursor: null, walk: null, followWalk: false, speed: 1, busy: true, pinned: false, hintRevision: 0,
};

export const stampOf = ({ sessionId, revision, documentVersion }: ReadingStamp): ReadingStamp =>
  ({ sessionId, revision, documentVersion });

function matches(a: ReadingStamp, b: ReadingStamp) {
  return a.sessionId === b.sessionId && a.revision === b.revision && a.documentVersion === b.documentVersion;
}

export function canNavigate({ busy, snapshot, stamp }: ReadingState): boolean {
  return !busy && !!stamp && !!snapshot && matches(stamp, snapshot);
}

export function receive(state: ReadingState, event: HostEvent): ReadingState {
  if (event.type === "readingProject") {
    if (!state.snapshot || !canNavigate(state) || !matches(state.snapshot, event) ||
        state.snapshot.viewKey !== event.viewKey || event.project.generation < (state.project?.generation ?? 0)) return state;
    // Keep the snapshot and its diagram stable during index progress and project navigation.
    const { project } = event;
    if (project.phase === "indexing" && state.project?.phase === "indexing" &&
        project.generation === state.project.generation) {
      // Repeated progress reports carry a serialized copy of the same prior graph.
      return { ...state, project: { ...project, calls: state.project.calls, map: state.project.map,
        classes: state.project.classes, hints: state.project.hints } };
    }
    return { ...state, project };
  }
  if (event.type === "readingAi") {
    if (!state.snapshot || !canNavigate(state) || !matches(state.snapshot, event) ||
        state.snapshot.viewKey !== event.viewKey) return state;
    // Scanning can publish progress while the previous diagram stays on screen.
    const prior = state.ai?.architecture?.report;
    const ai = prior && event.ai.architecture?.report?.key === prior.key &&
      event.ai.architecture.report.business?.key === prior.business?.key &&
      event.ai.architecture.report.mainFlow?.key === prior.mainFlow?.key &&
      event.ai.architecture.report.catalog?.revision === prior.catalog?.revision ?
      { ...event.ai, architecture: { ...event.ai.architecture, report: prior } } : event.ai;
    const changed = !sameItems(visibleItems(state.ai), visibleItems(ai));
    if (!changed && state.ai && sameItems(state.ai.items, ai.items)) {
      return { ...state, ai: { ...ai, items: state.ai.items } };
    }
    return { ...state, ai, hintRevision: state.hintRevision + Number(changed) };
  }
  if (event.type === "focusChanged" || event.type === "walkChanged") {
    if (!state.snapshot || !canNavigate(state) || !matches(state.snapshot, event)) return state;
    if (event.type === "walkChanged") {
      const { walk, speed } = event;
      // A pause or speed change after an editor click must not pan back to the old step.
      const followWalk = !!walk && (state.followWalk || walk.step !== state.walk?.step ||
        walk.nodeId !== state.walk?.nodeId || walk.status === "playing");
      return { ...state, walk, speed, followWalk };
    }
    return { ...state, cursor: event.focus, followWalk: false };
  }
  if (event.type !== "readingSnapshot" && event.type !== "readingState") return state;
  const old = state.stamp;
  if (old && (event.revision < old.revision || (event.revision === old.revision && !matches(old, event)))) return state;
  const stamp = stampOf(event);
  const { pinned, notice } = event;
  if (event.type === "readingState") {
    const current = !event.busy && old && matches(old, event);
    return { ...state, stamp, pinned, busy: event.busy, walk: current ? state.walk : null,
      ai: current ? state.ai : undefined,
      notice: notice ?? (event.busy ? undefined : state.snapshot?.notice) };
  }
  const followWalk = !!event.walk && !!event.diagram?.nodes.some(node => node.id === event.walk?.nodeId);
  const { ai, ...base } = event;
  return { stamp, snapshot: ai ? base : event, cursor: event.focus, busy: false, pinned, notice,
    ai, project: event.project, hintRevision: state.hintRevision + 1,
    walk: event.walk ?? null, followWalk, speed: event.speed ?? 1 };
}

type Box = Pick<DiagramNode, "x" | "y" | "width" | "height">;
export type Size = { width: number; height: number };

/** Keep bottom controls clear. On initial fit, also leave room for a two-way choice.
 * The player is already in normal flow, so reserve only its *additional* height. */
export function canvasArea(size: Size, initialPlayerHeight?: number): Size {
  const choiceHeight = size.width > 460 ? 160 : 192;
  const reserve = initialPlayerHeight === undefined ? 0 : Math.max(0, choiceHeight - initialPlayerHeight);
  return { width: size.width, height: Math.max(size.height / 2, size.height - 44 - reserve) };
}

/** A split resize can clip the focused card. Preserve the scale and only correct the clipped axes. */
export function onResize(node: Box, view: Viewport, size: Size): Viewport {
  if (!size.width || !size.height) return view;
  const shift = (start: number, length: number, limit: number) => {
    if (length + 24 > limit) return (limit - length) / 2 - start;
    return Math.max(12 - start, Math.min(0, limit - 12 - length - start));
  };
  const { x, y, zoom } = view;
  const dx = shift(x + node.x * zoom, node.width * zoom, size.width);
  const dy = shift(y + node.y * zoom, node.height * zoom, size.height);
  return dx || dy ? { x: x + dx, y: y + dy, zoom } : view;
}

/** Use the Dagre bounds directly. Avoid reducing a large graph to illegible dots on first open. */
export function initialViewport(nodes: readonly Box[], size: Size): Viewport {
  if (!nodes.length) return { x: 0, y: 0, zoom: 1 };
  const left = Math.min(...nodes.map(n => n.x));
  const top = Math.min(...nodes.map(n => n.y));
  const width = Math.max(...nodes.map(n => n.x + n.width)) - left;
  const height = Math.max(...nodes.map(n => n.y + n.height)) - top;
  const zoom = Math.max(0.8, Math.min(1.15, (size.width - 44) / width, (size.height - 48) / height));
  return {
    x: (size.width - width * zoom) / 2 - left * zoom,
    y: Math.max(24, (size.height - height * zoom) / 2) - top * zoom,
    zoom,
  };
}

/** A single visible pixel is enough. Move only the clipped axes and never change the scale. */
export function panIntoView(node: Box, view: Viewport, size: Size): Viewport {
  if (size.width <= 0 || size.height <= 0) return view;
  function shift(start: number, length: number, limit: number) {
    const end = start + length;
    if (start < limit && end > 0) return 0;
    if (length + 48 > limit) return (limit - length) / 2 - start;
    return end <= 0 ? 24 - start : limit - 24 - end;
  }
  const { x, y, zoom } = view;
  const dx = shift(x + node.x * zoom, node.width * zoom, size.width);
  const dy = shift(y + node.y * zoom, node.height * zoom, size.height);
  return dx || dy ? { x: x + dx, y: y + dy, zoom } : view;
}

export class ViewHistory {
  private entries = new Map<string, { viewport: Viewport; selected: string | null; version: number }>();
  fitCount = 0;

  recordFit() {
    this.fitCount++;
  }

  save(key: string, version: number, viewport: Viewport, selected: string | null) {
    this.entries.delete(key);
    this.entries.set(key, { version, viewport, selected });
    const oldest = this.entries.keys().next().value;
    if (this.entries.size > 40 && oldest !== undefined) this.entries.delete(oldest);
  }

  get(key: string, version: number) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Numeric node IDs can be reused by a different statement after an edit.
    return { viewport: entry.viewport, selected: entry.version === version ? entry.selected : null };
  }
}
