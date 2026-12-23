import { describe, expect, it } from "vitest";
import type { ControlEdgeMeta, SemanticFlow, StepMeta } from "../src/engine/control";
import { Walkthrough } from "../src/engine/walkthrough";

// Deliberately no visual edges, coordinates or node ordering. Only control metadata
// and source spans are authoritative for the traversal.
function flow(steps: Record<string, StepMeta>, control: ControlEdgeMeta[], text: Record<string, string[]> = {}): SemanticFlow {
  return {
    diagram: { version: 1, title: "test", nodes: [], edges: [] }, truncated: false,
    steps: { ...steps, start: { kind: "entry" } }, control,
    sources: Object.entries(text).map(([nodeId, lines]) => ({
      nodeId, calls: [],
      spans: lines.map((s, i) => ({ spanIndex: i, line: i + 1, text: s, start: 100 * i, end: 100 * i + s.length })),
    })),
  };
}

function edge(from: string, to: string, kind: ControlEdgeMeta["kind"] = "seq", extra: Partial<ControlEdgeMeta> = {}): ControlEdgeMeta {
  return { edgeId: from + "-" + to, from, to, kind, ...extra };
}

const ret: StepMeta = { kind: "return", stopReason: "return" };
const plain: StepMeta = { kind: "plain" };

function handle(language: "zh-CN" | "en" = "zh-CN") {
  const graph = flow(
    { accepted: ret, rejected: ret, decision: { kind: "if", condition: "!p.valid()" }, body: plain },
    [edge("body", "accepted"), edge("decision", "rejected", "true"), edge("decision", "body", "false"), edge("start", "decision")],
    { body: ["decode(p);", "save(msg);"], accepted: ["return true;"], rejected: ["return false;"] },
  );
  graph.sources[0]!.calls = [{ callId: "c1", spanIndex: 1, start: 100, end: 109 }];
  return new Walkthrough(graph, language);
}

describe("static playback", () => {
  it("makes simple negation clear on both branch buttons", () => {
    const walk = handle("en");
    walk.dispatch({ type: "start" });
    expect(walk.dispatch({ type: "next" })?.choices.map(c => c.label)).toEqual([
      "True (p.valid() is false)", "False (p.valid() is true)",
    ]);
  });

  it("follows only selected control edges, restores prior choices and discards the old path", () => {
    const walk = handle();
    expect(walk.dispatch({ type: "tick" })).toBeNull();
    expect(walk.dispatch({ type: "play" })).toMatchObject({ nodeId: "start", status: "playing", step: 1 });
    const decision = walk.dispatch({ type: "tick" });
    expect(decision).toMatchObject({ status: "choice", explanation: expect.stringContaining("!p.valid()") });
    expect(walk.dispatch({ type: "tick" })).toEqual(decision);
    expect(walk.dispatch({ type: "choose", edgeId: "body-accepted" })).toEqual(decision);
    expect(walk.dispatch({ type: "choose", edgeId: "decision-rejected" })).toMatchObject({
      nodeId: "rejected", step: 3, status: "stopped", canReselect: true, explanation: "当前函数返回 false。",
    });
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("rejected");
    expect(walk.dispatch({ type: "reselect" })).toEqual(decision);
    expect(walk.dispatch({ type: "choose", edgeId: "decision-body" })).toMatchObject({
      nodeId: "body", status: "paused", step: 3, spanIndex: 0, viaEdgeId: "decision-body",
    });
    const second = walk.dispatch({ type: "next" });
    expect(second).toMatchObject({ nodeId: "body", step: 4, spanIndex: 1, explanation: expect.stringContaining("调用 save，传入 msg") });
    expect(walk.dispatch({ type: "next" })).toMatchObject({ nodeId: "accepted", step: 5, status: "stopped" });
    expect(walk.dispatch({ type: "back" })).toEqual(second);
    expect(walk.dispatch({ type: "reselect" })).toEqual(decision);
    expect(walk.dispatch({ type: "stop" })).toBeNull();
  });

  it("resumes after a selected edge only if playback was not paused", () => {
    for (const pause of [false, true]) {
      const walk = handle();
      walk.dispatch({ type: "play" });
      walk.dispatch({ type: "tick" });
      if (pause) walk.dispatch({ type: "pause" });
      expect(walk.dispatch({ type: "choose", edgeId: "decision-body" })?.status).toBe(pause ? "paused" : "playing");
      expect(walk.dispatch({ type: "tick" })?.spanIndex).toBe(pause ? 0 : 1);
      expect(walk.dispatch({ type: "back" })?.status).toBe(pause ? "choice" : "paused");
    }
  });

  it("allows source starts but rejects unknown nodes and spans", () => {
    const walk = handle();
    expect(walk.dispatch({ type: "start", nodeId: "__proto__" })).toBeNull();
    expect(walk.dispatch({ type: "start", nodeId: "body", spanIndex: 8 })).toBeNull();
    const first = walk.dispatch({ type: "start", nodeId: "body", spanIndex: 1 });
    expect(first).toMatchObject({ step: 1, spanIndex: 1, canBack: false, explanation: expect.stringContaining("前置条件未指定") });
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("accepted");
    expect(walk.dispatch({ type: "back" })).toEqual(first);
  });

  it("keeps call and initializer groups atomic, with no ordering or suspension claims", () => {
    const graph = flow(
      { init: { kind: "initializers" }, body: plain, await: { kind: "co_await" }, done: { kind: "co_return", stopReason: "co_return" } },
      [edge("start", "init"), edge("init", "body"), edge("body", "await"), edge("await", "done")],
      { init: ["x(foo())", "y(bar())"], body: ["send(check(a) && test(b), route(c));"], await: ["co_await task;"] },
    );
    graph.sources[1]!.calls = [0, 1, 2].map(i => ({ callId: "c" + i, spanIndex: 0, start: i, end: i + 1 }));
    const walk = new Walkthrough(graph, "zh-CN");
    walk.dispatch({ type: "next" });
    expect(walk.dispatch({ type: "next" })?.explanation).toContain("按组展示");
    expect(walk.dispatch({ type: "next" })?.explanation).toMatch(/短路.*不推断求值先后/);
    expect(walk.dispatch({ type: "next" })?.explanation).toContain("可能挂起");
    expect(walk.dispatch({ type: "next" })?.reason).toContain("协程");
  });
});

describe("control-flow boundaries", () => {
  it("stops for branch selection even when several cases share the same body", () => {
    const graph = flow(
      { decision: { kind: "switch", condition: "mode" }, body: plain, done: ret },
      [edge("start", "decision"), edge("decision", "body", "case", { edgeId: "one", guardText: "case 1" }),
        edge("decision", "body", "case", { edgeId: "two", guardText: "case 2" }),
        edge("decision", "done", "no-match"), edge("body", "done", "fallthrough")],
    );
    const walk = new Walkthrough(graph, "en");
    walk.dispatch({ type: "play" });
    expect(walk.dispatch({ type: "tick" })?.choices.map(c => c.label)).toEqual(["case 1", "case 2", "No match, skip"]);
    expect(walk.dispatch({ type: "choose", edgeId: "two" })?.viaEdgeId).toBe("two");
    expect(walk.dispatch({ type: "tick" })?.explanation).toContain("Fall through");
  });

  it("never follows a candidate exception edge or a handler inferred from array order", () => {
    const graph = flow({ err: { kind: "throw", stopReason: "throw" }, handler: ret },
      [edge("start", "err"), edge("err", "handler", "exception")]);
    const walk = new Walkthrough(graph, "zh-CN");
    walk.dispatch({ type: "play" });
    expect(walk.dispatch({ type: "tick" })).toMatchObject({ nodeId: "err", status: "stopped", reason: expect.stringContaining("抛出") });
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("err");
  });

  it("does not treat missing or truncated edges as normal exits", () => {
    const graph = flow({ done: { kind: "end", stopReason: "end" } }, [edge("start", "missing")]);
    expect(new Walkthrough(graph, "en").dispatch({ type: "start" })?.reason).toContain("unknown");
    graph.truncated = true;
    expect(new Walkthrough(graph, "en").dispatch({ type: "start", nodeId: "done" })?.reason).toContain("limit");
  });
});

describe("iteration budgets", () => {
  const loop = { kind: "while", condition: "again", loopId: "w" };
  it("allows zero rounds, restores the exact visit count and guards the third back edge", () => {
    const graph = flow({ head: loop, body: { kind: "continue" }, done: ret },
      [edge("start", "head"), edge("head", "body", "true"), edge("head", "done", "false"),
        edge("body", "head", "continue", { loopId: "w" })]);
    const walk = new Walkthrough(graph, "zh-CN");
    walk.dispatch({ type: "start" });
    expect(walk.dispatch({ type: "next" })).toMatchObject({ loopCount: 0, status: "choice" });
    expect(walk.dispatch({ type: "choose", edgeId: "head-done" })?.nodeId).toBe("done");
    walk.dispatch({ type: "back" });
    for (let round = 1; round <= 3; round++) {
      walk.dispatch({ type: "choose", edgeId: "head-body" });
      expect(walk.dispatch({ type: "next" })).toMatchObject({ loopCount: round, status: round < 3 ? "choice" : "guard" });
    }
    const guard = walk.state;
    expect(guard?.choices.map(c => c.edgeId)).toEqual(["head-done"]);
    expect(walk.dispatch({ type: "choose", edgeId: "head-body" })).toEqual(guard);
    expect(walk.dispatch({ type: "choose", edgeId: "head-done" })?.status).toBe("stopped");
    expect(walk.dispatch({ type: "back" })).toEqual(guard);
    expect(walk.dispatch({ type: "reselect" })).toMatchObject({ loopCount: 2, status: "choice" });
  });

  it("pauses each unconditional round and never invents a false exit", () => {
    const graph = flow({ head: { kind: "for", loopId: "f" } },
      [edge("start", "head"), edge("head", "head", "loop-back", { loopId: "f" })]);
    const walk = new Walkthrough(graph, "en");
    walk.dispatch({ type: "play" });
    expect(walk.dispatch({ type: "tick" })?.status).toBe("playing");
    expect(walk.dispatch({ type: "tick" })).toMatchObject({ status: "paused", loopCount: 1 });
    expect(walk.dispatch({ type: "tick" })?.loopCount).toBe(1);
    walk.dispatch({ type: "next" });
    expect(walk.dispatch({ type: "next" })).toMatchObject({ status: "guard", choices: [], loopCount: 3 });
  });

  it("counts a goto cycle toward the total step limit", () => {
    const graph = flow({ again: { kind: "goto" } }, [edge("start", "again"), edge("again", "again", "goto")]);
    const walk = new Walkthrough(graph, "zh-CN");
    walk.dispatch({ type: "play" });
    for (let i = 0; i < 105; i++) walk.dispatch({ type: "tick" });
    expect(walk.state).toMatchObject({ status: "guard", choices: [], step: 100, reason: expect.stringContaining("100") });
    expect(walk.dispatch({ type: "next" })?.step).toBe(100);
    expect(walk.dispatch({ type: "back" })).toMatchObject({ status: "paused", step: 99 });
  });
});

describe("build assumptions", () => {
  const yes = { assumptions: { X: true } };
  const no = { assumptions: { X: false } };
  const conditional = { kind: "preproc", condition: "defined(X)" };
  it("inverts #ifndef, applies #undef and restores the earlier assumption on reselection", () => {
    const graph = flow({
      first: conditional, second: { kind: "preproc", condition: "!defined(X)" }, third: conditional,
      unset: { kind: "undef", macro: { name: "X", defined: false } }, on: ret, off: ret,
    }, [
      edge("start", "first"), edge("first", "second", "preproc-branch", yes),
      edge("first", "second", "preproc-skip", { ...no, edgeId: "skip" }),
      edge("second", "off", "preproc-branch", no), edge("second", "unset", "preproc-skip", yes),
      edge("unset", "third"), edge("third", "on", "preproc-branch", yes), edge("third", "off", "preproc-skip", no),
    ]);
    const walk = new Walkthrough(graph, "zh-CN");
    walk.dispatch({ type: "next" });
    const first = walk.dispatch({ type: "next" });
    expect(first?.choices).toHaveLength(2);
    expect(walk.dispatch({ type: "choose", edgeId: "first-second" })?.explanation).toContain("沿用构建假设");
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("unset");
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("third");
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("off");
    expect(walk.dispatch({ type: "reselect" })).toEqual(first);
    walk.dispatch({ type: "choose", edgeId: "skip" });
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("off");
  });

  it("reuses a chosen directive on reentry but never infers equivalence of distinct opaque expressions", () => {
    const complex = { kind: "preproc", condition: "X && Y" };
    const graph = flow({ first: complex, other: complex, done: ret },
      [edge("start", "first"), edge("first", "other", "preproc-branch"), edge("first", "done", "preproc-skip"),
        edge("other", "first", "preproc-branch"), edge("other", "done", "preproc-skip")]);
    const walk = new Walkthrough(graph, "en");
    walk.dispatch({ type: "start" });
    walk.dispatch({ type: "next" });
    expect(walk.dispatch({ type: "choose", edgeId: "first-other" })?.status).toBe("choice");
    expect(walk.dispatch({ type: "choose", edgeId: "other-first" })?.status).toBe("paused");
    expect(walk.dispatch({ type: "next" })?.nodeId).toBe("other");
  });
});
