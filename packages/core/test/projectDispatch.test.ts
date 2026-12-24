import { beforeAll, describe, expect, it } from "vitest";
import { buildProjectIndex, Engine, parseProjectFile } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
const parse = (path: string, text: string) => parseProjectFile(engine, path, text, path.endsWith(".c") ? "c" : "cpp");

describe("Sparse native dispatch candidates", () => {
  it("distinguishes a parameter named final from a virtual specifier and keeps later fields in scope", async () => {
    const file = await parse("fields.cpp", [
      "struct A { void serve() {} }; struct B { void serve() {} };",
      "struct Host { void work(bool final) {} void run(){ work(true); client.serve(); }",
      "  void other(B client) { client.serve(); } A client; };",
    ].join("\n"));
    const index = buildProjectIndex([file]);
    expect(index.resolve(file.calls[0]!).target?.qualified).toBe("Host::work");
    expect(index.resolve(file.calls[1]!).candidates.map(s => s.qualified)).toEqual(["A::serve"]);
    expect(index.resolve(file.calls[2]!).candidates.map(s => s.qualified)).toEqual(["B::serve"]);
  });

  it("tracks a large captured lambda without retaining the body in callback metadata", async () => {
    const file = await parse("lambda.cpp", "void run(){ auto work = [&](){ /*" + "x".repeat(420) + "*/ }; work(); }");
    const index = buildProjectIndex([file]);
    const call = file.calls[0]!;
    expect(index.resolve(call).candidates[0]?.name).toContain("lambda@");
    expect(JSON.stringify(call.indirect)).not.toContain("xxxxx");
  });

  it("restricts virtual and inherited calls to the receiver hierarchy, preserving overload shapes", async () => {
    const api = await parse("api.hpp", [
      "namespace app {",
      "class Shape { public: virtual void move(int v) = 0; void go(){ move(1); } };",
      "class Box : public Shape { public: void move(int n) override; };",
      "class Cube : public Box { public: void move(int v) {} void move(float v) {} };",
      "class Other { public: void move(int delta) {} };",
      "}",
    ].join("\n"));
    const impl = await parse("box.cpp", [
      "namespace app { void Box::move(int v) {} }",
      "void run(app::Shape& a, app::Box* b, app::Other x) { a.move(1); b->move(2); x.move(3); }",
    ].join("\n"));
    const index = buildProjectIndex([api, impl]);
    const [base, box, other] = impl.calls.map(c => index.resolve(c));
    expect(base?.via).toBe("virtual");
    expect(base?.candidates.map(s => s.qualified).sort()).toEqual(["app::Box::move", "app::Cube::move", "app::Shape::move"]);
    expect(box?.candidates.map(s => s.qualified).sort()).toEqual(["app::Box::move", "app::Cube::move"]);
    expect(other?.candidates.map(s => s.qualified)).toEqual(["app::Other::move"]);
    expect(index.resolve(api.calls[0]!).candidates).toEqual(base?.candidates);
    expect(impl.calls.every(c => !index.resolve(c).target)).toBe(true);
    const cube = index.matches("app::Cube::move").find(s => s.shape === "(int)")!;
    expect(index.stats(cube.id).sites).toBe(0);
    expect(index.possibleIncoming(cube.id)).toHaveLength(3);
  });

  it.each([".c", ".cpp"])("treats callbacks as values until an actual invocation in %s", async ext => {
    const lib = await parse("lib" + ext, [
      "void first(int x) {} void second(int x) {} void cb(int x) {}",
      "void execute(void (*cb)(int), int v) { cb(v); (*cb)(0); }",
      "void subscribe(void (*callback)(int)) {}",
    ].join("\n"));
    const main = await parse("main" + ext, [
      "void run() {",
      "  void (*local)(int) = &first;",
      "  local(0);",
      "  local = second; (*local)(1);",
      "  execute(first, 2); execute(&second, 3);",
      "  subscribe(first);",
      "}",
    ].join("\n"));
    const index = buildProjectIndex([main, lib]);
    const [invoke, changed, runFirst, runSecond, subscription] = main.calls.map(c => index.resolve(c));
    expect(invoke?.candidates.map(s => s.name)).toEqual(["first"]);
    expect(changed?.candidates.map(s => s.name)).toEqual(["first", "second"]);
    expect(runFirst?.callbacks).toEqual(["first"]);
    expect(runSecond?.callbacks).toEqual(["second"]);
    expect(subscription?.callbacks).toEqual(["first"]);
    expect(index.stats(index.matches("execute")[0]!.id).sites).toBe(2);
    expect(lib.calls).toHaveLength(2);
    for (const call of lib.calls) {
      const result = index.resolve(call);
      expect(result.via).toBe("callback");
      expect(result.candidates.map(s => s.name)).toEqual(["first", "second"]);
      expect(result.target).toBeUndefined();
    }
    expect(index.incoming(index.matches("first")[0]!.id)).toEqual([]);
    expect(index.possibleIncoming(index.matches("first")[0]!.id)).toHaveLength(4);
    expect(index.stats(index.matches("cb")[0]!.id).sites).toBe(0);
  });

  it("uses the correct callback parameter, respects lexical scope and avoids unknown providers", async () => {
    const file = await parse("callback.cpp", [
      "void alpha() {} void beta() {} void cb() {}",
      "void pass(int n, void (*cb)()) { cb(); }",
      "void run() { auto cb = &alpha; cb(); { auto cb = &beta; cb(); } cb(); pass(3, cb); }",
      "void unknown(void (*cb)()){ cb(); }",
    ].join("\n"));
    const index = buildProjectIndex([file]);
    const outcomes = file.calls.map(c => index.resolve(c).candidates.map(s => s.name));
    expect(outcomes).toEqual([["alpha"], ["alpha"], ["beta"], ["alpha"], ["pass"], []]);
    expect(index.incoming(index.matches("alpha")[0]!.id)).toEqual([]);
  });
});
