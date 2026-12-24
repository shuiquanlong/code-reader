import { mkdir, mkdtemp, realpath, rename, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { nodeWasm } from "../../core/test/wasm";
import { projectFamily, sourceLimit } from "../src/reading/indexFiles";
import { readExternalHeader, readProjectFile, sourceDigest, WorkspaceIndex } from "../src/reading/workspaceIndex";

const scratch = async () => realpath(await mkdtemp(join(tmpdir(), "index-")));

async function put(root: string, path: string, contents: string | Buffer) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

async function large(root: string, path: string) {
  await truncate(await put(root, path, ""), sourceLimit + 1);
}

describe("IO01 · shared source policy", () => {
  it("preserves CRLF and UTF-16 offsets and rejects invalid encodings, binary and oversized files", async () => {
    const root = await scratch();
    const text = "// 中文 👋\r\nint main() {}\r\n";
    await put(root, "main.C", "\ufeff" + text);
    expect(await readProjectFile(root, "main.C")).toBe(text);
    for (const bytes of [[0xff, 0xfe], [0xfe, 0xff], [0xc0, 0xaf], [0, 1], [0xd6, 0xd0]]) {
      await put(root, "bad.cpp", Buffer.from(bytes));
      expect(await readProjectFile(root, "bad.cpp")).toBeUndefined();
    }
    await large(root, "huge.cpp");
    expect(await readProjectFile(root, "huge.cpp")).toBeUndefined();
  });

  it("checks the root, each directory and fresh exclusion rules even on one-off lookup", async () => {
    const root = await scratch();
    await put(root, "src/ok.h", "int ok();");
    await put(root, "other.h", "int other();");
    await put(root, ".gitignore", "*.h\n!src/ok.h\n");
    expect(await readProjectFile(root, "src/ok.h")).toBe("int ok();");
    expect(await readProjectFile(root, "other.h")).toBeUndefined();
    for (const rule of ["src/**", "**/ok.h", "src/", "x\n!src", "!ok.h", ""]) {
      expect(await readProjectFile(root, "src/ok.h", [rule])).toBeUndefined();
    }
    for (const path of ["src/../src/ok.h", "./src/ok.h", "src//ok.h", "/src/ok.h", "src\\ok.h", "src/ok.h:stream.h",
      "//host/root/ok.h", "C:/src/ok.h", join(root, "src/ok.h")]) {
      expect(await readProjectFile(root, path)).toBeUndefined();
    }
    await put(root, "src/.gitignore", "/ok.h\n");
    expect(await readProjectFile(root, "src/ok.h")).toBeUndefined();
    await put(root, "src/.gitignore", Buffer.from([0xff]));
    expect(await readProjectFile(root, "src/ok.h")).toBeUndefined();
    await put(root, ".gitignore", "");
    for (const folder of [".git", ".aws", "credentials", "build", "third_party", "node_modules", ".codex-tmp"]) {
      const path = folder + "/blocked.h";
      await put(root, path, "void hidden();");
      expect(await readProjectFile(root, path)).toBeUndefined();
    }
  });

  it("only reads normal local external headers and extensionless library headers under include", async () => {
    const root = await scratch();
    const sdk = await put(root, "SDK/include/thing.hpp", "class Thing {};");
    expect(await readExternalHeader(sdk)).toBe("class Thing {};");
    const standard = await put(root, "include/c++/11/vector", "// header");
    expect(await readExternalHeader(standard)).toBe("// header");
    for (const path of ["docs/vector", "SDK/main.cpp", "SDK/.ssh/demo.h", "include/secret.h", "include/readme.md"]) {
      expect(await readExternalHeader(await put(root, path, "private"))).toBeUndefined();
    }
    expect(await readExternalHeader("//host/SDK/sdk.hpp")).toBeUndefined();
    expect(await readExternalHeader("SDK/a.hpp")).toBeUndefined();
    await writeFile(sdk, Buffer.from([0xff]));
    expect(await readExternalHeader(sdk)).toBeUndefined();
    await large(root, "SDK/include/thing.hpp");
    expect(await readExternalHeader(sdk)).toBeUndefined();
  });
});

describe("M3 · real bundled project worker", () => {
  let extension: string;
  let index: WorkspaceIndex;
  beforeAll(async () => {
    extension = await scratch();
    await build({
      entryPoints: [fileURLToPath(new URL("../src/reading/indexWorker.ts", import.meta.url))],
      outfile: join(extension, "dist/indexWorker.js"),
      platform: "node", format: "cjs", target: "node18", bundle: true, minify: true,
      define: { "import.meta.url": "__tracerImportMetaUrl" },
      banner: { js: "var __tracerImportMetaUrl = require('url').pathToFileURL(__filename).href;" },
    });
    for (const file of ["tree-sitter.wasm", "tree-sitter-c.wasm", "tree-sitter-cpp.wasm", "tree-sitter-typescript.wasm",
      "tree-sitter-tsx.wasm", "tree-sitter-javascript.wasm", "tree-sitter-python.wasm", "tree-sitter-elixir.wasm"]) {
      await put(extension, "dist/grammars/" + file, Buffer.from(await nodeWasm(file)));
    }
  }, 15_000);
  afterEach(() => index?.dispose());

  it("limits mixed roots to the selected language family and preserves exclusions after switching", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    await put(root, "main.cpp", "void main() {}");
    await put(root, "lib.ts", "export function work() {}");
    await put(root, "component.tsx", "function render(){ work(); return <div/>; }");
    await put(root, "entry.js", "function entry(){ work() }");
    await put(root, "helper.py", "def run():\n    return 0\n");
    await put(root, "app.ex", "defmodule App do\nend\n");
    await put(root, "secrets.py", "def secret():\n    return 0\n");
    await put(root, "node_modules/lib/extra.ts", "function danger() {}");
    await put(root, ".gitignore", "ignore.py\n");
    await put(root, "ignore.py", "pass\n");
    expect((await index.scan({ root }))!.files.map(f => f.path)).toEqual(["main.cpp"]);
    const web = await index.scan({ root, family: projectFamily("lib.ts") });
    expect(web!.files.map(f => f.language)).toEqual(["tsx", "javascript", "typescript"]);
    expect(web!.files[0]?.calls[0]?.name).toBe("work");
    const py = await index.scan({ root, family: projectFamily("helper.py"), changed: ["lib.ts"] });
    expect(py!.files.map(f => f.path)).toEqual(["helper.py"]);
    const next = await index.scan({ root, family: "python", changed: ["helper.py"],
      buffers: { "helper.py": { language: "python", text: "def trial():\n    return 1\n" } } });
    expect(next!.files[0]?.symbols[0]?.name).toBe("trial");
    const limited = await index.scan({ root, family: "elixir" });
    expect(limited!.files).toHaveLength(1);
    expect(limited!.files[0]).toMatchObject({ path: "app.ex", calls: [], symbols: [] });
    const all = await index.scan({ root, family: "all", exclude: ["lib.ts"] });
    expect(all!.files.map(f => f.language).sort()).toEqual(["cpp", "elixir", "javascript", "python", "tsx"]);
  }, 15_000);

  it("treats nested workspace names as literal boundaries on discovery and navigation", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    const nestedRoots = ["src/[ab]"];
    await put(root, "src/[ab]/lib/private.cpp", "void nested() {}");
    await put(root, "src/[ab]-other/peer.cpp", "");
    await put(root, "src/a/free.cpp", "");
    expect(await readProjectFile(root, "src/[ab]/lib/private.cpp", [], nestedRoots)).toBeUndefined();
    const result = await index.scan({ root, nestedRoots });
    expect(result!.files.map(f => f.path)).toEqual(["src/[ab]-other/peer.cpp", "src/a/free.cpp"]);
  }, 15_000);

  it("honors explicit .h language, associations and C++ context consistently across scans", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    await put(root, "src/impl.C", '#include "../api/reference.h"\nvoid f() {}');
    await put(root, "src/peer.h", "void peer();");
    await put(root, "src/forced.h", "void forced();");
    await put(root, "api/reference.h", "void api();");
    await put(root, "api/template.h", "template <class T> class A {};");
    await put(root, "api/override.h", "void g();");
    await put(root, "api/plain.h", "void c();");
    const request = { root, associations: new Proxy({ "**/override.h": "cpp", "**/forced.h": "cpp" }, {}),
      exclude: new Proxy(["**/excluded/**"], {}) };
    const first = await index.scan({ ...request, languages: { "src/forced.h": "c" } });
    expect(Object.fromEntries(first!.files.map(file => [file.path, file.language]))).toEqual({
      "src/impl.C": "cpp", "src/peer.h": "cpp", "src/forced.h": "c", "api/reference.h": "cpp",
      "api/template.h": "cpp", "api/override.h": "cpp", "api/plain.h": "c",
    });
    const again = await index.scan(request);
    expect(again!.files.find(f => f.path === "src/forced.h")?.language).toBe("cpp");
    expect(again!.files.find(f => f.path === "api/reference.h")).toBe(first!.files.find(f => f.path === "api/reference.h"));
  }, 15_000);

  it("reuses matching hashes, invalidates stale and excluded files and never crosses roots", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    const source = await put(root, "main.c", "void saved(void) {}");
    const renamed = await put(root, "rename.c", "");
    const stale = await put(root, "stale.c", "");
    await put(root, "saved.c", "");
    await put(root, "build/temp.cpp", "");
    await put(root, ".gitignore", "*.hpp\n");
    await put(root, "ignored.hpp", "");
    await put(root, "local.h", "");
    await large(root, "large.cpp");
    const text = "void unsaved(void) {}";
    const first = await index.scan({ root, buffers: { "main.c": { text, language: "c" } } });
    expect(first!.files).toHaveLength(5);
    expect(first!.skipped).toBe(1);
    expect(first!.digests["main.c"]).toBe(sourceDigest(text));
    expect(first!.files.find(f => f.path === "main.c")?.symbols[0]?.name).toBe("unsaved");
    await writeFile(stale, Buffer.from([0xd6, 0xd0]));
    await rename(renamed, join(root, "new.c"));
    const next = await index.scan({ root, exclude: ["local.h"], buffers: { "stale.c": { text, language: "c" } } });
    expect(next!.skipped).toBe(2);
    expect(next!.files.map(f => f.path)).toEqual(["main.c", "new.c", "saved.c"]);
    expect(next!.digests["main.c"]).toBe(sourceDigest("void saved(void) {}"));
    expect(next!.files[2]).toBe(first!.files.find(f => f.path === "saved.c"));
    expect(await readProjectFile(root, "stale.c")).toBeUndefined();
    await writeFile(source, "void fixed(void) {}");
    expect((await index.scan({ root }))?.files[0]?.symbols[0]?.name).toBe("fixed");
    const other = await scratch();
    await put(other, "saved.c", "");
    const switched = await index.scan({ root: other });
    expect(switched!.files).toHaveLength(1);
    expect(switched!.files[0]).not.toBe(next!.files[2]);
  }, 20_000);

  it("prefetches in stable order and limits content edits to known files, including discarded overlays", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    const names = Array.from({ length: 27 }, (_, i) => "src/f" + String(i).padStart(2, "0") + ".cpp");
    for (const path of names) await put(root, path, "void saved() {}");
    const first = await index.scan({ root });
    expect(first!.files.map(f => f.path)).toEqual(names);
    const changed = ["src/f09.cpp"];
    const buffers = { "src/f09.cpp": { text: "void edited() {}", language: "cpp" as const } };
    const totals: number[] = [];
    const next = await index.scan({ root, changed, buffers }, p => totals.push(p.total));
    expect(totals.at(-1)).toBe(1);
    expect(next!.files[9]?.symbols[0]?.name).toBe("edited");
    expect(next!.files.filter((f, i) => f === first!.files[i])).toHaveLength(names.length - 1);
    expect(next!.files.map(f => f.path)).toEqual(names);
    expect(next!.digests["src/f09.cpp"]).toBe(sourceDigest(buffers["src/f09.cpp"].text));
    const reverted = await index.scan({ root, changed: ["src/f03.cpp"] }, p => totals.push(p.total));
    expect(totals.at(-1)).toBe(2);
    expect(reverted!.files[9]?.symbols[0]?.name).toBe("saved");
    expect(reverted!.digests).toEqual(first!.digests);
    const file = join(root, "src/f03.cpp");
    const before = await stat(file);
    await writeFile(file, "void fresh() {}");
    await utimes(file, before.atime, before.mtime);
    const refreshed = await index.scan({ root }, p => totals.push(p.total));
    expect(totals.at(-1)).toBe(names.length);
    expect(refreshed!.files[3]?.symbols[0]?.name).toBe("fresh");
  }, 20_000);

  it("falls back to full policy and language checks on invalidated editor changes", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    await put(root, "api/a.h", "int hello();");
    await put(root, "src/one.cpp", "void saved() {}");
    await put(root, "src/two.cpp", "void second() {}");
    const first = await index.scan({ root });
    expect(first!.files.at(-1)?.language).toBe("c");
    const changed = ["src/one.cpp"];
    const buffers = { "src/one.cpp": { text: '#include "../api/a.h"\nvoid edited() {}', language: "cpp" as const } };
    const included = await index.scan({ root, changed, buffers });
    expect(included!.files.at(-1)?.language).toBe("cpp");
    const excluded = await index.scan({ root, changed, buffers, exclude: ["api/"] });
    expect(excluded!.files.map(f => f.path)).toEqual(["src/one.cpp", "src/two.cpp"]);
    const nested = await index.scan({ root, changed, buffers, nestedRoots: ["api"] });
    expect(nested!.files.map(f => f.path)).toEqual(["src/one.cpp", "src/two.cpp"]);
    await put(root, "src/one.cpp", Buffer.from([0xff]));
    const invalid = await index.scan({ root, changed, buffers, nestedRoots: ["api"] });
    expect(invalid!.files.map(f => f.path)).toEqual(["src/two.cpp"]);
    expect(invalid!.skipped).toBe(1);
    await put(root, ".gitignore", "src/two.cpp\n");
    const ignored = await index.scan({ root, changed: ["src/two.cpp"], nestedRoots: ["api"] });
    expect(ignored!.files).toEqual([]);
    const forged = await index.scan({ root, changed: ["../outside.cpp"], buffers });
    expect(forged!.files.map(f => f.path)).toEqual(["api/a.h"]);
    const other = await scratch();
    await put(other, "api/a.h", "int hello();");
    const switched = await index.scan({ root: other, changed: ["api/a.h"] });
    expect(switched!.files[0]).not.toBe(forged!.files[0]);
  }, 20_000);

  it("does not trust an incremental base after a cancellation", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    await put(root, "a.cpp", "");
    await put(root, "b.cpp", "");
    await index.scan({ root });
    const aborted = index.scan({ root, changed: ["a.cpp"] });
    await index.cancel();
    expect(await aborted).toBeUndefined();
    await put(root, "a.cpp", "void updated() {}");
    const next = await index.scan({ root, changed: ["b.cpp"] });
    expect(next!.files[0]?.symbols[0]?.name).toBe("updated");
  }, 15_000);

  it("terminates an active scan within one second and restarts cleanly", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    const count = process.env.CODE_READER_INDEX_BENCH ? 5_000 : 32;
    for (let i = 0; i < count; i += 16) {
      await Promise.all(Array.from({ length: Math.min(16, count - i) }, (_, j) =>
        writeFile(join(root, "sample" + (i + j) + ".cpp"), "int run" + (i + j) + "() { return 0; }")));
    }
    await put(root, "long.cpp", "// comment\n".repeat(14_999) + "int last() { return 1; }");
    await large(root, "huge.cpp");
    let stopped: Promise<void> | undefined;
    let started = 0;
    const scanning = index.scan({ root }, progress => {
      if (progress.total === count + 2 && !stopped && (!process.env.CODE_READER_INDEX_BENCH || progress.done > 0)) {
        started = performance.now();
        stopped = index.cancel();
      }
    });
    expect(index.running).toBe(true);
    expect(await scanning).toBeUndefined();
    expect(index.running).toBe(false);
    expect(stopped).toBeDefined();
    await stopped;
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(1_000);
    const reports: number[] = [];
    const before = performance.now();
    const ready = await index.scan({ root }, progress => reports.push(progress.done));
    expect(ready!.files).toHaveLength(count + 1);
    expect(ready!.skipped).toBe(1);
    expect(ready!.files.find(f => f.path === "long.cpp")?.symbols[0]?.line).toBe(15_000);
    expect(reports.at(-1)).toBe(count + 2);
    expect(index.running).toBe(false);
    if (process.env.CODE_READER_INDEX_BENCH) console.info({
      files: count + 2, cancelMs: elapsed, restartMs: performance.now() - before, reports: reports.length,
    });
  }, 120_000);

  it("ignores late messages and clears the busy flag on errors, superseding and disposal", async () => {
    const root = await scratch();
    index = new WorkspaceIndex(extension);
    await expect(index.scan({ root: join(root, "missing") })).rejects.toThrow("Project index unavailable");
    expect(index.running).toBe(false);
    const pending = index.scan({ root });
    const latest = index.scan({ root });
    expect(await pending).toBeUndefined();
    expect((await latest)?.files).toEqual([]);
    const disposed = index.scan({ root });
    index.dispose();
    expect(index.running).toBe(false);
    expect(await disposed).toBeUndefined();
  }, 15_000);
});
