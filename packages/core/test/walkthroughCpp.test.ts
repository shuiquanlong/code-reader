import { beforeAll, describe, expect, it } from "vitest";
import { createReadingDocument, Engine, Walkthrough } from "../src/engine";
import type { WalkAction } from "../src/protocol/reading";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => {
  engine = await Engine.create(nodeWasm);
});

// Exercise the actual WASM parser and C/C++ graph. The player must remain usable
// after the document and its syntax tree have been released.
async function open(text: string, lang = "cpp", selection?: { start: number; end: number }) {
  const doc = await createReadingDocument(engine, "walk." + lang, text, lang);
  try {
    const graph = doc.build(doc.functions[0]!.key, selection).semantic!;
    const walk = new Walkthrough(graph, "zh-CN");
    const dispatch = (type: WalkAction["type"], label?: string) => {
      const edgeId = label ? walk.state?.choices.find(c => c.label === label)?.edgeId : undefined;
      if (label) expect(edgeId, JSON.stringify(walk.state)).toBeDefined();
      const state = walk.dispatch({ type, edgeId })!;
      const source = graph.sources.find(src => src.nodeId === state.nodeId);
      const span = source?.spans[state.spanIndex];
      return { ...state, kind: graph.steps[state.nodeId]?.kind, line: span?.line, text: span?.text };
    };
    return dispatch;
  } finally {
    doc.dispose();
  }
}

describe("C/C++ walkthrough · parser to player", () => {
  it("C01 · explains the two documented handle.cpp paths with accurate source lines", async () => {
    const go = await open(`bool PacketHandler::handle(const Packet& p) {
      if (!p.valid()) {
        return false;
      }
      auto msg = decode(p);
      save(msg);
      return true;
    }`);
    const start = go("play");
    const guard = go("tick");
    const rejected = go("choose", "成立（p.valid() 为假）");
    expect([start.line, guard.line, rejected.line]).toEqual([1, 2, 3]);
    expect(guard.explanation).toContain("!p.valid()");
    expect(rejected).toMatchObject({ explanation: "当前函数返回 false。", status: "stopped" });
    const decision = go("reselect");
    const decode = go("choose", "不成立（p.valid() 为真）");
    const save = go("next");
    const done = go("next");
    expect([start.line, decision.line, decode.line, save.line, done.line]).toEqual([1, 2, 5, 6, 7]);
    expect(save.explanation).toContain("调用 save，传入 msg");
    expect(done).toMatchObject({ step: 5, status: "stopped", explanation: "当前函数返回 true。" });
  });

  it("C02/C03 · propagates switch continue through the for update, and consumes switch break locally", async () => {
    const go = await open(`int run(int n) {
      for (int i = 0; i < n; ++i) {
        switch (i) {
          case 0: case 1: continue;
          case 2: f();
          case 3: break;
        }
        g();
      }
      return n;
    }`, "c");
    go("start");
    expect(go("next").kind).toBe("for-init");
    expect(go("next").kind).toBe("for");
    const test = go("choose", "成立，进入循环");
    expect(test.choices.map(c => c.label)).toContain("无匹配，跳过");
    expect(go("choose", "case 0").kind).toBe("continue");
    expect(go("next").kind).toBe("for-update");
    expect(go("next")).toMatchObject({ kind: "for", loopCount: 1 });
    go("choose", "成立，进入循环");
    expect(go("choose", "case 2").text).toBe("f();");
    expect(go("next")).toMatchObject({ kind: "break", explanation: expect.stringContaining("贯穿") });
    expect(go("next").text).toBe("g();");
    expect(go("next").kind).toBe("for-update");
    expect(go("next")).toMatchObject({ kind: "for", loopCount: 2 });
    expect(go("choose", "不成立，退出循环").kind).toBe("return");
  });

  it("C04 · counts the mandatory first do body and honors a selected region through its exit", async () => {
    const text = "void f(int x) { do { x--; } while (x); g(); }";
    const go = await open(text, "c", { start: text.indexOf("do"), end: text.indexOf("g()") });
    expect(go("play")).toMatchObject({ kind: "entry", explanation: expect.stringContaining("选区") });
    expect(go("tick").text).toBe("x--;");
    expect(go("tick")).toMatchObject({ kind: "do", loopCount: 1, status: "choice" });
    expect(go("choose", "成立，进入循环").text).toBe("x--;");
    expect(go("tick").loopCount).toBe(2);
    go("choose", "成立，进入循环");
    expect(go("tick")).toMatchObject({ status: "guard", loopCount: 3 });
    expect(go("choose", "不成立，退出循环")).toMatchObject({ kind: "boundary", status: "stopped" });
    expect(go("back")).toMatchObject({ status: "guard", loopCount: 3 });
  });

  it("C04 · advances a range-for iterator before asking whether to visit another item", async () => {
    const go = await open("void visit() { for (auto &item : items) { continue; } }");
    go("start");
    expect(go("next").kind).toBe("for-init");
    expect(go("next").kind).toBe("range-for");
    expect(go("choose", "继续遍历").kind).toBe("continue");
    expect(go("next").kind).toBe("range-update");
    expect(go("next")).toMatchObject({ kind: "range-for", status: "choice", loopCount: 1 });
    expect(go("choose", "遍历结束").kind).toBe("end");
  });

  it("C05 · replays the first matching #elif and honors later #undef independently of branch history", async () => {
    const go = await open(`void build() {
      #ifdef ENABLE
      first();
      #elif !defined(ENABLE)
      second();
      #else
      third();
      #endif
      #undef ENABLE
      #ifndef ENABLE
      off();
      #endif
    }`, "c");
    go("start");
    const first = go("next");
    expect(first.choices).toHaveLength(2);
    expect(go("choose", "不满足")).toMatchObject({ kind: "preproc", choices: [] });
    expect(go("next").text).toBe("second();");
    expect(go("next").kind).toBe("undef");
    expect(go("next")).toMatchObject({ kind: "preproc", choices: [] });
    expect(go("next").text).toBe("off();");
    expect(go("reselect").nodeId).toBe(first.nodeId);
    expect(go("choose", "满足").text).toBe("first();");
    expect(go("next").kind).toBe("undef");
    expect(go("next")).toMatchObject({ kind: "preproc", choices: [] });
    expect(go("next").text).toBe("off();");
  });

  it("keeps actual nested calls together and visits the hidden subrows of a merged card", async () => {
    const go = await open(`void f(int x) {
      send(encode(x), route(x));
      x++; x++; x++; x++; x++; x++; x--;
      if (a(x) && b(x)) done();
    }`);
    go("play");
    expect(go("tick").explanation).toContain("不推断求值先后");
    for (let i = 0; i < 7; i++) expect(go("tick").spanIndex).toBe(i);
    expect(go("tick")).toMatchObject({ status: "choice", explanation: expect.stringContaining("短路") });
    expect(go("back")).toMatchObject({ spanIndex: 6, text: "x--;" });
  });
});
