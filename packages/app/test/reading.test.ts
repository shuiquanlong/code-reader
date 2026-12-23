import { describe, expect, it } from "vitest";
import type { ReadingSnapshot, WalkState } from "@tracer/core";
import { callSegments } from "../src/reading/calls";
import { canNavigate, canvasArea, initialState, initialViewport, onResize, panIntoView, receive, stampOf, ViewHistory } from "../src/reading/state";

const snapshot: ReadingSnapshot = {
  kind: "event", type: "readingSnapshot", sessionId: "s", documentVersion: 1, revision: 1,
  title: "CountAccepted", fileName: "scan.c", viewKey: "source/A", line: 11, focus: null,
  diagram: { version: 1, title: "CountAccepted", nodes: [], edges: [] },
  pinned: false, measure: false, sources: [], symbols: [],
};
const first = receive(initialState, snapshot);
const focus = {
  kind: "event", type: "focusChanged", ...stampOf(snapshot), focus: { nodeId: "n2", spanIndex: 1 },
} as const;

describe("reading events", () => {
  it("reuses the same graph and source tables for 200 cursor moves", () => {
    let state = first;
    for (let i = 0; i < 200; i++) {
      const cursor = { nodeId: "n2", spanIndex: i % 7 };
      state = receive(state, { ...focus, focus: cursor });
      expect(state.cursor).toBe(cursor);
      expect(state.snapshot).toBe(snapshot);
    }
    state = receive(state, { ...focus, focus: null });
    expect(state.cursor).toBeNull();
    expect(state.snapshot).toBe(snapshot);
  });

  it("disables stale navigation immediately on edit and ignores old snapshots and focus", () => {
    const edited = receive(first, {
      kind: "event", type: "readingState", sessionId: "s", revision: 2, documentVersion: 2, pinned: false, busy: true,
    });
    expect(edited.snapshot).toBe(snapshot);
    expect(canNavigate(edited)).toBe(false);
    expect(receive(edited, snapshot)).toBe(edited);
    expect(receive(edited, focus)).toBe(edited);
    expect(receive(edited, { ...snapshot, revision: 2 })).toBe(edited);
    const fresh = receive(edited, { ...snapshot, revision: 2, documentVersion: 2 });
    expect(canNavigate(fresh)).toBe(true);
    expect(receive(fresh, { ...focus, revision: 2 })).toBe(fresh);
  });

  it("ignores late A/B results, foreign sessions and speculative future focus", () => {
    const c = receive(first, { ...snapshot, revision: 3, viewKey: "source/C" });
    expect(receive(c, snapshot)).toBe(c);
    expect(receive(c, { ...snapshot, revision: 2, viewKey: "source/B" })).toBe(c);
    expect(receive(c, { ...focus, revision: 3, sessionId: "other" })).toBe(c);
    expect(receive(c, { ...focus, revision: 4 })).toBe(c);
  });
});

describe("walk events", () => {
  const walk: WalkState = {
    nodeId: "n2", spanIndex: 2, step: 3, status: "playing", choices: [], explanation: "go();",
    canBack: true, canReselect: false, viaEdgeId: "edge-12",
  };
  const step = { kind: "event", type: "walkChanged", ...stampOf(snapshot), walk, speed: 1.5 } as const;

  it("keeps cursor and graph identities independent of 100 playback steps", () => {
    let state = receive(first, focus);
    for (let i = 1; i <= 100; i++) {
      state = receive(state, { ...step, walk: { ...walk, step: i } });
      expect(state.walk?.step).toBe(i);
      expect(state.followWalk).toBe(true);
      expect(state.cursor).toBe(focus.focus);
      expect(state.snapshot).toBe(snapshot);
    }
    expect(state.speed).toBe(1.5);
    expect(receive(state, { ...step, walk: null }).walk).toBeNull();
  });

  it("gives control back to the editor when paused, including delayed speed updates", () => {
    const paused = { ...step, walk: { ...walk, status: "paused" as const } };
    const moved = receive(receive(first, step), focus);
    expect(receive(moved, paused).followWalk).toBe(false);
    expect(receive(moved, { ...paused, speed: 2 }).followWalk).toBe(false);
    expect(receive(moved, step).followWalk).toBe(true);
  });

  it("drops stale steps and clears the old highlight immediately on edit", () => {
    const playing = receive(first, step);
    const editing = receive(playing, {
      ...stampOf(snapshot), kind: "event", type: "readingState", revision: 2, documentVersion: 2, pinned: true, busy: true,
    });
    expect(editing.walk).toBeNull();
    expect(receive(editing, step)).toBe(editing);
    expect(receive(playing, { ...step, sessionId: "other" })).toBe(playing);
    expect(receive(playing, { ...step, revision: 3 })).toBe(playing);
  });

  it("remembers a paused path on another page without stealing focus from the current page", () => {
    const page = receive(first, { ...snapshot, revision: 2, viewKey: "source/A/p2", walk: { ...walk, status: "paused" } });
    expect(page.walk?.nodeId).toBe("n2");
    expect(page.followWalk).toBe(false);
    expect(receive(page, step)).toBe(page);
  });
});

describe("call hits in an inline code row", () => {
  it("maps nested calls, duplicate names and UTF-16 offsets without changing source text", () => {
    const text = "😀 f(g(x),g(x));";
    const span = { text, start: 100, end: 100 + text.length, spanIndex: 2, line: 3 };
    const parts = callSegments(span, [
      { start: 110, end: 114, spanIndex: 2, callId: "g2" }, { start: 105, end: 109, spanIndex: 2, callId: "g1" },
      { start: 103, end: 115, spanIndex: 2, callId: "f" }, { start: 100, end: 115, spanIndex: 1, callId: "other" },
    ]);
    expect(parts.map(piece => piece.text).join("")).toBe(text);
    expect(parts.map(piece => piece.call?.callId)).toEqual([undefined, "f", "g1", "f", "g2", "f", undefined]);
    expect(parts.find(piece => piece.call?.callId === "g2")?.text).toBe("g(x)");
  });
});

describe("cursor visibility", () => {
  const area = { width: 400, height: 350 };
  const view = { x: 10, y: 20, zoom: 1.25 };
  const card = { x: 0, y: 0, width: 272, height: 60 };

  it("reserves room at first fit for the branch panel and the zoom toolbar without refitting", () => {
    const closed = { width: 570, height: 695 };
    const open = { width: 570, height: 584 };
    const end = { ...card, x: 324, y: 510 };
    const initial = initialViewport([card, end], canvasArea(closed, 49));
    expect(canvasArea(closed, 49)).toEqual(canvasArea(open, 160));
    expect(initial.y + (end.y + end.height) * initial.zoom).toBeLessThan(open.height - 44);
    expect(onResize(end, initial, canvasArea(open))).toBe(initial);
  });

  it("makes the active card readable after narrowing a split without refitting on a normal cursor move", () => {
    const narrow = { width: 330, height: 500 };
    const right = { ...card, x: 301 };
    const previous = { x: 5, y: 12, zoom: 1 };
    expect(panIntoView(right, previous, narrow)).toBe(previous);
    const next = onResize(right, previous, narrow);
    expect(next).toEqual({ x: -255, y: 12, zoom: 1 });
    expect(onResize(right, next, narrow)).toBe(next);
  });

  it("keeps the exact viewport for visible or partly visible nodes and hidden canvases", () => {
    for (const x of [-225, 0, 311]) expect(panIntoView({ ...card, x }, view, area)).toBe(view);
    expect(panIntoView({ ...card, x: 500 }, view, { width: 0, height: 0 })).toBe(view);
  });

  it("translates only invisible axes, using the existing zoom", () => {
    const lower = { ...card, y: 380 };
    const next = panIntoView(lower, view, area);
    expect(next).toEqual({ x: 10, y: -224, zoom: view.zoom });
    expect(panIntoView(lower, next, area)).toBe(next);
    const upperLeft = panIntoView({ ...card, x: -300, y: -100 }, view, area);
    expect(upperLeft).toEqual({ x: 399, y: 149, zoom: view.zoom });
  });

  it("keeps a large first graph legible and pans to an oversized target without zooming", () => {
    const huge = { x: 2000, y: 2000, width: 900, height: 800 };
    const start = initialViewport([card, huge], area);
    expect(start.zoom).toBeGreaterThanOrEqual(0.8);
    const end = panIntoView(huge, start, area);
    expect(end.zoom).toBe(start.zoom);
    expect(panIntoView(huge, end, area)).toBe(end);
  });

  it("remembers bounded per-function viewports, drops selections on edits and retains fit counts", () => {
    const history = new ViewHistory();
    history.recordFit();
    history.save("a", 1, view, "n1");
    history.save("b", 1, { ...view, zoom: 2 }, null);
    expect(history.get("a", 1)).toEqual({ viewport: view, selected: "n1" });
    expect(history.get("a", 2)).toEqual({ viewport: view, selected: null });
    for (let i = 0; i < 40; i++) history.save("f" + i, 1, view, null);
    expect(history.get("a", 1)).toBeUndefined();
    expect(history.fitCount).toBe(1);
  });
});
