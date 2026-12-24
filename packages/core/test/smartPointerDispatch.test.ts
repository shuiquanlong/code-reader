import { beforeAll, describe, expect, it } from "vitest";
import { buildProjectIndex, Engine, parseProjectFile } from "../src/engine";
import { nodeWasm } from "./wasm";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
const parse = (path: string, source: string) => parseProjectFile(engine, path, source, "cpp");

describe("Smart pointer dispatch candidates", () => {
  it("keeps virtual implementations from separate files under conditional compilation as possibilities", async () => {
    const header = await parse("stream.hpp", `
      namespace io {
        struct Stream { virtual int open(int n) noexcept = 0; virtual void close() noexcept = 0; };
        struct Fake : Stream { int open(int v) noexcept override; void close() noexcept override; };
        struct Device : public Stream { int open(int v) noexcept override; void close() noexcept override; };
        struct Log { int open(int n) noexcept; void close() noexcept; };
      }`);
    const impl = await parse("stream.cpp", `
      namespace io {
        int Fake::open(int n) noexcept { return n; }
        void Fake::close() noexcept {}
        int Device::open(int n) noexcept { return n; }
        void Device::close() noexcept {}
      }`);
    const caller = await parse("run.cpp", `
      namespace io {
        void run(bool fake) {
          std::unique_ptr<Stream> source;
          if (fake) source = std::make_unique<Fake>();
          else {
            #ifdef WITH_DEVICE
            source = std::make_unique<Device>();
            #else
            return;
            #endif
          }
          source->open(1);
          source->close();
        }
      }`);
    const index = buildProjectIndex([caller, header, impl]);
    const calls = caller.calls.filter(c => c.callee.startsWith("source->"));
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const result = index.resolve(call);
      expect(result.via).toBe("virtual");
      expect(result.target).toBeUndefined();
      expect(result.candidates.map(s => s.qualified).sort()).toEqual(
        ["Device", "Fake", "Stream"].map(name => "io::" + name + "::" + call.name));
      const definitions = result.candidates.filter(s => s.definition);
      expect(definitions).toHaveLength(2);
      for (const symbol of definitions) {
        expect(symbol.path).toBe("stream.cpp");
        expect(index.possibleIncoming(symbol.id)).toEqual([call]);
        expect(index.stats(symbol.id).sites).toBe(0);
      }
    }
  });

  it("distinguishes qualified pointees from wrapper methods, pointer layers and unrelated templates", async () => {
    const file = await parse("access.cpp", `
      namespace io { struct Stream { virtual void reset() const {} }; }
      struct Stream { virtual void reset() const {} };
      void use(const ::std::shared_ptr<const io::Stream>& owner,
               std::unique_ptr<io::Stream, Deleter> other,
               std::unique_ptr<Stream>* wrapper, custom::unique_ptr<Stream> customPtr) {
        owner->reset();
        (*owner).reset();
        owner.get()->reset();
        other->reset();
        other.reset();
        wrapper->reset();
        customPtr->reset();
      }`);
    const index = buildProjectIndex([file]);
    const resets = file.calls.filter(c => c.name === "reset");
    expect(resets.map(c => index.resolve(c).candidates.map(s => s.qualified))).toEqual([
      ["io::Stream::reset"], ["io::Stream::reset"], ["io::Stream::reset"], ["io::Stream::reset"], [], [], [],
    ]);
  });

  it("uses the explicit standard factory type in auto variables and respects lexical shadowing", async () => {
    const file = await parse("factory.cpp", `
      struct Base { virtual void run() {} };
      struct A : Base { void run() override {} };
      struct B : Base { void run() override {} };
      struct Unrelated { void run() {} };
      void test() {
        auto p = std::make_unique<A>();
        p->run();
        { auto p = std::make_shared<B>(); p->run(); }
        p->run();
      }`);
    const index = buildProjectIndex([file]);
    const calls = file.calls.filter(c => c.name === "run");
    expect(calls.map(c => index.resolve(c).candidates.map(s => s.qualified))).toEqual([
      ["A::run"], ["B::run"], ["A::run"],
    ]);
    expect(calls.every(c => !index.resolve(c).target)).toBe(true);
  });

  it("keeps an explicit this pointer separate from a shadowing parameter in inline methods", async () => {
    const file = await parse("reader.hpp", `
      struct Input { virtual void read() {} };
      struct Output { virtual void read() {} };
      struct Reader {
        void work(std::shared_ptr<Output> stream) {
          this->stream->read();
          stream->read();
        }
        std::unique_ptr<Input> stream;
      };`);
    const index = buildProjectIndex([file]);
    expect(file.calls.map(c => index.resolve(c).candidates.map(s => s.qualified))).toEqual([
      ["Input::read"], ["Output::read"],
    ]);
  });
});
