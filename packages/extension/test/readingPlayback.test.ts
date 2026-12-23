import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostEvent, WalkAction } from "@tracer/core";
import { createReadingDocument, Engine } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { ReadingSession, stampOf, type Source } from "../src/reading/session";

let engine: Engine;
let session: ReadingSession;
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
  // Load the grammar before using the fake host clock.
  const warmup = await createReadingDocument(engine, "warmup.cpp", "void f() {}", "cpp");
  warmup.dispose();
});
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  session?.dispose();
  vi.useRealTimers();
});

const guarded = "int run(bool ready) { if (ready) { work(); } return 0; }";

async function open(text = guarded, autoPlay = false) {
  const events: HostEvent[] = [];
  const read = vi.fn(() => text);
  const input: Source = { uri: "file:///sample.cpp", path: "sample.cpp", offset: 4, language: "cpp", version: 1, read };
  const parse = vi.fn((src: Source) => createReadingDocument(engine, src.path, src.read(), src.language));
  session = new ReadingSession(parse, event => events.push(event), true, { speed: 1, language: "zh-CN", autoPlay });
  session.move(input);
  await vi.advanceTimersByTimeAsync(0);
  const snapshot = () => session.status().snapshot!;
  const stamp = () => stampOf(snapshot());
  const walk = () => snapshot().walk!;
  const dispatch = (action: WalkAction) => session.walk({ ...stamp(), action });
  const choose = (label: string) => {
    const option = walk().choices.find(c => c.label === label);
    expect(option).toBeDefined();
    return dispatch({ type: "choose", edgeId: option?.edgeId });
  };
  expect(snapshot()?.canWalk).toBe(true);
  return { events, input, read, parse, snapshot, stamp, walk, dispatch, choose };
}

describe("M2 host playback · real C++ semantic graph", () => {
  it("accepts ticks only from the host and replaces the running timer at each speed change", async () => {
    const { stamp, events, dispatch, walk, read } = await open("void f() { a(); b(); c(); d(); }");
    expect(dispatch({ type: "play" })).toBe(true);
    expect(walk()).toMatchObject({ step: 1, status: "playing" });
    const initial = events.length;
    expect(dispatch({ type: "tick" })).toBe(false);
    expect(dispatch({ type: "start", nodeId: "unknown" })).toBe(false);
    expect(dispatch({ type: "start", spanIndex: 1 })).toBe(false);
    expect(dispatch({ type: "start", nodeId: walk().nodeId, spanIndex: 999 })).toBe(false);
    expect(events).toHaveLength(initial);
    await vi.advanceTimersByTimeAsync(2499);
    expect(walk().step).toBe(1);
    expect(session.speed({ ...stamp(), speed: 2 })).toBe(true);
    await vi.advanceTimersByTimeAsync(1249);
    expect(walk().step).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(walk().step).toBe(2);
    expect(session.speed({ ...stamp(), speed: 0.5 })).toBe(true);
    await vi.advanceTimersByTimeAsync(4999);
    expect(walk().step).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(walk().step).toBe(3);
    expect(session.speed({ ...stamp(), speed: 1.5 })).toBe(true);
    await vi.advanceTimersByTimeAsync(1600);
    expect(walk().step).toBe(3);
    await vi.advanceTimersByTimeAsync(100);
    expect(walk().step).toBe(4);
    expect(session.status()).toMatchObject({ parses: 1, layouts: 1, snapshots: 1 });
    expect(read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    session.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for a legal branch, resumes playback after choosing and pauses on back or reselect", async () => {
    const { events, dispatch, walk, choose } = await open();
    dispatch({ type: "play" });
    await vi.advanceTimersByTimeAsync(2500);
    const decision = walk();
    expect(decision).toMatchObject({ step: 2, status: "choice" });
    expect(vi.getTimerCount()).toBe(0);
    const before = events.length;
    expect(dispatch({ type: "choose", edgeId: "stale" })).toBe(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(events).toHaveLength(before);
    expect(choose("成立")).toBe(true);
    expect(walk()).toMatchObject({ status: "playing", step: 3, explanation: expect.stringContaining("work") });
    await vi.advanceTimersByTimeAsync(2500);
    expect(walk()).toMatchObject({ status: "stopped", step: 4 });
    expect(dispatch({ type: "back" })).toBe(true);
    expect(walk()).toMatchObject({ status: "paused", step: 3 });
    expect(dispatch({ type: "reselect" })).toBe(true);
    expect(walk()).toEqual(decision);
    choose("不成立");
    expect(walk()).toMatchObject({ status: "stopped", step: 3 });
    expect(vi.getTimerCount()).toBe(0);
    expect(session.status()).toMatchObject({ parses: 1, layouts: 1, snapshots: 1 });
  });

  it("distinguishes a programmatic reveal from a user cursor move, even when waiting for a choice", async () => {
    const { input, walk, choose, dispatch } = await open(guarded, true);
    session.move({ ...input, offset: guarded.indexOf("work") }, "reveal");
    expect(walk().status).toBe("playing");
    session.move({ ...input, offset: guarded.indexOf("return") });
    expect(walk().status).toBe("paused");
    expect(vi.getTimerCount()).toBe(0);
    dispatch({ type: "play" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(walk().status).toBe("choice");
    session.move({ ...input, offset: guarded.indexOf("if") });
    choose("成立");
    expect(walk().status).toBe("paused");
    expect(vi.getTimerCount()).toBe(0);
    expect(session.status()).toMatchObject({ parses: 1, layouts: 1, snapshots: 1 });
  });

  it("suspends while hidden and republishes a paused step without restarting autoplay", async () => {
    const { events, stamp, parse, walk, dispatch } = await open("void run() { a(); b(); }", true);
    await vi.advanceTimersByTimeAsync(2500);
    const previous = stamp();
    const nodeId = walk().nodeId;
    const count = events.length;
    session.hide();
    expect(vi.getTimerCount()).toBe(0);
    expect(session.walk({ ...previous, action: { type: "next" } })).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(events).toHaveLength(count);
    session.resume();
    expect(session.accepts(previous)).toBe(false);
    expect(walk()).toMatchObject({ status: "paused", step: 2, nodeId });
    expect(session.status()).toMatchObject({ parses: 1, layouts: 1 });
    expect(parse).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    dispatch({ type: "play" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(walk().step).toBe(3);
  });

  it("invalidates playback and navigation immediately on edit, before the old timer can fire", async () => {
    const { input, stamp, snapshot, dispatch, parse, events, walk } = await open();
    dispatch({ type: "play" });
    const old = stamp();
    const target = { ...old, nodeId: walk().nodeId };
    expect(session.reveal(target)).toBeDefined();
    await vi.advanceTimersByTimeAsync(2400);
    const before = events.length;
    session.move({ ...input, version: 2, read: () => guarded.replace("work", "changed") }, "edit");
    expect(session.status().busy).toBe(true);
    expect(session.status().snapshot).toBeUndefined();
    expect(session.reveal(target)).toBeUndefined();
    expect(session.walk({ ...old, action: { type: "next" } })).toBe(false);
    await vi.advanceTimersByTimeAsync(299);
    expect(parse).toHaveBeenCalledOnce();
    expect(events.slice(before).some(e => e.type === "walkChanged")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(snapshot()).toMatchObject({ documentVersion: 2, walk: null });
    expect(session.walk({ ...old, action: { type: "play" } })).toBe(false);
    expect(session.reveal(target)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the full graph for an off-page branch, rejects the previous frame and caches the return trip", async () => {
    const { stamp, snapshot, dispatch, walk, choose, read } = await open(
      `void run(bool x) { if (x) { ${"work();".repeat(150)} } done(); }`,
    );
    const old = stamp();
    const first = snapshot().viewKey;
    expect(snapshot().page).toMatchObject({ index: 0, count: 2, truncated: false });
    dispatch({ type: "play" });
    await vi.advanceTimersByTimeAsync(2500);
    const decision = walk();
    expect(choose("不成立")).toBe(true);
    expect(snapshot().page?.index).toBe(1);
    expect(snapshot().viewKey).not.toBe(first);
    expect(walk()).toMatchObject({ status: "playing", step: 3, explanation: expect.stringContaining("done") });
    expect(session.reveal({ ...stamp(), nodeId: walk().nodeId })).toBeDefined();
    expect(session.walk({ ...old, action: { type: "back" } })).toBe(false);
    expect(session.speed({ ...old, speed: 2 })).toBe(false);
    expect(session.page({ ...old, index: 0 })).toBe(false);
    expect(session.reveal({ ...old, nodeId: decision.nodeId })).toBeUndefined();
    expect(dispatch({ type: "start", nodeId: decision.nodeId })).toBe(false);
    await vi.advanceTimersByTimeAsync(2500);
    expect(walk().status).toBe("stopped");
    expect(dispatch({ type: "reselect" })).toBe(true);
    expect(snapshot().page?.index).toBe(0);
    expect(snapshot().viewKey).toBe(first);
    expect(stamp().revision).toBeGreaterThan(old.revision);
    expect(walk()).toEqual(decision);
    expect(choose("不成立")).toBe(true);
    expect(walk().status).toBe("paused");
    expect(session.status()).toMatchObject({ parses: 1, layouts: 2 });
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps selection playback inside a single function and returns to the cached full graph", async () => {
    const text = guarded + "\nvoid other() { tail(); }";
    const { input, stamp, snapshot, walk, choose, dispatch } = await open(text);
    const full = snapshot().viewKey;
    const range = { start: text.indexOf("if"), end: text.indexOf("return") };
    session.readSelection(input, range);
    const selection = stamp();
    expect(snapshot().viewKey).not.toBe(full);
    expect(snapshot().sources.flatMap(s => s.spans).every(s => s.start >= range.start && s.end <= range.end)).toBe(true);
    dispatch({ type: "play" });
    expect(walk().explanation).toContain("选区");
    await vi.advanceTimersByTimeAsync(2500);
    expect(walk().status).toBe("choice");
    expect(choose("不成立")).toBe(true);
    expect(walk()).toMatchObject({ status: "stopped", reason: expect.stringContaining("离开选区") });
    session.fullFunction(input);
    expect(snapshot().viewKey).toBe(full);
    expect(snapshot().walk).toBeNull();
    expect(session.walk({ ...selection, action: { type: "play" } })).toBe(false);
    expect(session.status()).toMatchObject({ parses: 1, layouts: 2 });
    session.readSelection(input, { start: range.start, end: text.length });
    expect(snapshot()).toMatchObject({ canWalk: false, diagram: null, notice: expect.stringContaining("同一") });
    expect(dispatch({ type: "play" })).toBe(false);
  });
});
