// Run from the repository root after building. Accept a separate fixture root for the pristine upstream build.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

const load = createRequire(resolve("package.json"));
load("tsx/cjs");
const { Engine, buildFunctionIndex, languageForPath } = load("@tracer/core/engine");
const { wasmLoader } = load("./packages/cli/src/workspace.ts");
const root = resolve(process.argv[2] ?? "samples/reader");
const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const engine = await Engine.create(wasmLoader(resolve("packages/extension/dist/grammars")));
const files = ["c/main.c", "c/scan.c", "cpp/main.cpp", "cpp/handle.cpp", "cpp/store.cpp"];
const index = buildFunctionIndex(await Promise.all(files.map(async path => ({
  path, facts: await engine.facts(path, read(path)), service: ""
}))));
const results = [];
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
for (const [file, line, name] of [
  ["c/scan.c", 11, "CountAccepted"],
  ["cpp/handle.cpp", 3, "ReadPacket"],
  ["cpp/handle.cpp", 14, "handle"],
  ["invalid/missing_condition.c.txt", 1],
  ["invalid/incomplete.cpp.txt", 1],
]) {
  const path = file.replace(/\.txt$/, "");
  const text = read(file);
  const tree = await engine.parse(languageForPath(path), text);
  assert(tree, path);
  const parseError = tree.rootNode.hasError;
  tree.delete();
  const fn = await engine.functionAt(path, text, line);
  const run = () => engine.flow(path, text, { kind: "function", line }, index.resolve);
  const first = await run();
  const row = { file, line, parseError, fn, ok: first.ok, sha256: digest(first) };
  if (first.ok) Object.assign(row, { nodes: first.diagram.nodes.length, edges: first.diagram.edges.length });
  else row.reason = first.reason;
  if (name) {
    assert.equal(parseError, false);
    assert(fn?.name.endsWith(name), JSON.stringify(fn));
    assert(first.ok && row.nodes > 1 && row.edges > 0, JSON.stringify(row));
    for (let i = 0; i < 5; i++) await run();
    const ms = [];
    for (let i = 0; i < 50; i++) {
      const start = performance.now();
      const output = await run();
      ms.push(performance.now() - start);
      assert.equal(digest(output), row.sha256);
    }
    ms.sort((a, b) => a - b);
    row.p50 = +ms[24].toFixed(3);
    row.p95 = +ms[47].toFixed(3);
  } else {
    assert(parseError);
    if (path.endsWith(".c")) {
      assert(first.ok && first.warning, "The partial C graph must include a parse warning");
      row.warning = first.warning;
    } else {
      assert.equal(first.ok, false, "The truncated C++ example should not yield a complete function");
    }
  }
  results.push(row);
}
// Optionally fail on any functional change from a saved run. Ignore only the timings.
if (process.argv[3]) {
  const hashes = rows => rows.map(({ file, line, sha256 }) => ({ file, line, sha256 }));
  const expected = JSON.parse(readFileSync(process.argv[3], "utf8").replace(/^\uFEFF/, ""));
  assert.deepEqual(hashes(results), hashes(expected));
}
console.log(JSON.stringify(results, null, 2));
