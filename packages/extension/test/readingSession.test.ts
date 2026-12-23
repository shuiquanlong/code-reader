import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostEvent } from "@tracer/core";
import type { ReadingDocument } from "@tracer/core/engine";
import { Navigation } from "../src/reading/navigation";
import { ReadingSession, stampOf, type Source } from "../src/reading/session";

const source = (path = "A", offset = 1, version = 1): Source =>
  ({ uri: path, path, offset, version, language: "cpp", read: () => "" });

function fixture(delays: Record<string, number> = {}) {
  const events: HostEvent[] = [];
  const disposed: string[] = [];
  const parse = vi.fn(async ({ path, version }: Source): Promise<ReadingDocument> => {
    if (delays[path]) await new Promise(resolve => setTimeout(resolve, delays[path]));
    const functions = [0, 10].map(start => ({ key: String(start), name: path, start, end: start + 10, line: 1 }));
    return {
      functions, layoutCount: 0,
      functionAt: offset => functions.find(f => offset >= f.start && offset < f.end),
      build: key => ({
        diagram: { version: 1, title: path + key, nodes: [], edges: [] }, truncated: false,
        // Reuse the node ID across functions and versions so a stale jump cannot fail by ID alone.
        sources: [{ nodeId: "n", calls: [], spans: [{ spanIndex: 0, start: +key, end: +key + 8, line: 1, text: "return;" }] }],
      }),
      dispose: () => disposed.push(path + version),
    };
  });
  const session = new ReadingSession(parse, event => events.push(event), true);
  const action = () => ({ ...stampOf(session.status().snapshot!), nodeId: "n" });
  return { session, parse, events, disposed, action };
}

describe("reading session", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("publishes only C when three active parses finish in reverse order", async () => {
    const { session, parse, events, disposed } = fixture({ A: 500, B: 250, C: 1 });
    session.move(source("A"));
    session.move(source("B"));
    await vi.advanceTimersByTimeAsync(120);
    session.move(source("C"));
    await vi.runAllTimersAsync();
    expect(parse.mock.calls.map(([s]) => s.path)).toEqual(["A", "B", "C"]);
    expect(events.filter(e => e.type === "readingSnapshot").map(e => e.fileName)).toEqual(["C"]);
    expect(disposed).toEqual(["B1", "A1"]);
    session.dispose();
    expect(disposed).toEqual(["B1", "A1", "C1"]);
  });

  it("disposes a late parse without reporting a frame after closing", async () => {
    const { session, events, disposed } = fixture({ A: 10 });
    session.move(source());
    const count = events.length;
    session.dispose();
    session.move(source("B"));
    await vi.runAllTimersAsync();
    expect(events).toHaveLength(count);
    expect(disposed).toEqual(["A1"]);
  });

  it("invalidates a jump immediately and switches functions after 120 ms without parsing again", async () => {
    const { session, parse, action } = fixture();
    session.move(source());
    await vi.advanceTimersByTimeAsync(0);
    const old = action();
    expect(session.reveal(old)?.start).toBe(0);
    session.move(source("A", 11));
    expect(session.reveal(old)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(119);
    session.move(source("A", 12));
    expect(session.status().snapshots).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.reveal(action())?.start).toBe(10);
    expect(session.reveal(old)).toBeUndefined();
    expect(parse).toHaveBeenCalledOnce();
  });

  it("coalesces edits for 300 ms after the last change and rejects same-ID jumps to an old version", async () => {
    const { session, parse, action, disposed } = fixture();
    session.move(source());
    await vi.advanceTimersByTimeAsync(0);
    const old = action();
    session.move(source("A", 1, 2), "edit");
    expect(session.reveal(old)).toBeUndefined();
    expect(disposed).toEqual(["A1"]);
    await vi.advanceTimersByTimeAsync(250);
    session.move(source("A", 1, 3), "edit");
    await vi.advanceTimersByTimeAsync(299);
    expect(parse).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(parse.mock.calls.map(([s]) => s.version)).toEqual([1, 3]);
    expect(session.reveal(old)).toBeUndefined();
    expect(session.reveal({ ...action(), documentVersion: 2 })).toBeUndefined();
    expect(session.reveal(action())).toBeDefined();
  });

  it("suspends pending work while hidden and resumes at the latest cursor", async () => {
    const { session, parse, events, action } = fixture();
    session.move(source());
    await vi.advanceTimersByTimeAsync(0);
    const old = action();
    session.move(source("A", 11));
    session.hide();
    const count = events.length;
    session.move(source("A", 12));
    await vi.runAllTimersAsync();
    expect(session.reveal(old)).toBeUndefined();
    expect(events).toHaveLength(count);
    session.resume();
    expect(session.reveal(action())?.start).toBe(10);
    expect(parse).toHaveBeenCalledOnce();
  });
});

describe("reading navigation", () => {
  it("suppresses a matching programmatic selection only once and strictly before 150 ms", () => {
    const nav = new Navigation();
    nav.arm("A", 5, 8, 0);
    expect(nav.consume("A", 5, 8, false, 149)).toBe(true);
    expect(nav.consume("A", 5, 8, false, 149)).toBe(false);
    nav.arm("A", 5, 8, 0);
    expect(nav.consume("A", 5, 8, false, 150)).toBe(false);
  });

  it("a user action, other document, mismatched range or replacement cancels the old token", () => {
    const nav = new Navigation();
    for (const [uri, end, user] of [["A", 8, true], ["B", 8, false], ["A", 9, false]] as const) {
      nav.arm("A", 5, 8, 0);
      expect(nav.consume(uri, 5, end, user, 10)).toBe(false);
      expect(nav.consume("A", 5, 8, false, 11)).toBe(false);
    }
    nav.arm("A", 5, 8, 0);
    nav.arm("B", 5, 8, 1);
    expect(nav.consume("A", 5, 8, false, 10)).toBe(false);
  });
});
