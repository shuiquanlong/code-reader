import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { buildIncludeResolver, Engine, languageForPath, parseProjectFile, type ProjectFile } from "@tracer/core/engine";
import ignore from "ignore";
import { IndexFiles, projectFamily, sourceDigest, sourceLimit } from "./indexFiles";
import type { IndexMessage, IndexWorkerData } from "./workspaceIndex";

function post(message: IndexMessage) { parentPort?.postMessage(message); }

function headerLanguage(request: IndexWorkerData, paths: string[]) {
  const associations = Object.entries(request.associations ?? {})
    .filter(([, language]) => language === "cpp" || language === "c")
    .sort(([a], [b]) => b.length - a.length)
    .map(([pattern, language]) => ({ matcher: ignore({ ignorecase: false }).add(pattern), language }));
  const cppDirectories = new Set<string>();
  const referenced = new Set<string>();
  const resolve = buildIncludeResolver(paths);
  return {
    remember(path: string, includes: ProjectFile["includes"]) {
      if (/\.(?:cpp|cc|cxx)$/i.test(path) || path.endsWith(".C")) cppDirectories.add(posix.dirname(path));
      for (const include of includes) {
        const target = resolve(include);
        if (target) referenced.add(target);
      }
    },
    choose(path: string, text: string): "c" | "cpp" {
      if (path.endsWith(".C")) return "cpp";
      if (path.endsWith(".c")) return "c";
      if (!/\.(?:h|inc)$/.test(path)) return "cpp";
      const opened = request.buffers?.[path]?.language ?? request.languages?.[path];
      if (opened === "c" || opened === "cpp") return opened;
      const mapped = associations.find(({ matcher }) => matcher.ignores(path))?.language;
      if (mapped === "c" || mapped === "cpp") return mapped;
      if (cppDirectories.has(posix.dirname(path)) || referenced.has(path)) return "cpp";
      return /\b(?:class|namespace|template|constexpr|noexcept|nullptr|decltype)\b|\w::|extern\s+"C"/.test(text) ? "cpp" : "c";
    },
  };
}

async function run(request: IndexWorkerData) {
  const sources = new IndexFiles(request.root, request.exclude, request.nestedRoots);
  let lastReport = 0;
  const progress = (done: number, total: number, skipped: number, force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 100) return;
    lastReport = now;
    post({ type: "progress", progress: { done, total, skipped } });
  };
  const found = request.changed ? { paths: [...request.changed], skipped: 0 } :
    await sources.discover(count => progress(0, count, 0), request.family);
  const { paths } = found;
  let { skipped } = found;
  let done = 0;
  progress(done, paths.length, skipped, true);
  // Parse implementation files before ambiguous .h files, including on cache hits.
  paths.sort((a, b) => Number(a.endsWith(".h")) - Number(b.endsWith(".h")) || (a < b ? -1 : a > b ? 1 : 0));
  const headers = headerLanguage(request, paths);
  let engine: Engine | undefined;
  const batch: Extract<IndexMessage, { type: "batch" }> = { type: "batch", entries: [] };

  async function index(path: string, disk: string | undefined) {
    // A dirty editor buffer replaces only an eligible, strictly decoded disk file.
    // Re-read even for cache hits. Equal timestamps do not prove unchanged bytes.
    if (disk === undefined) return false;
    const text = request.buffers?.[path]?.text ?? disk;
    if (Buffer.byteLength(text) > sourceLimit || text.includes("\0")) return false;
    const language = projectFamily(path) === "native" ?
      headers.choose(path, text) : languageForPath(path)?.id;
    if (!language) return false;
    const digest = sourceDigest(text);
    const previous = request.previous[path];
    if (previous?.digest === digest && previous.language === language) {
      if (language === "cpp") headers.remember(path, previous.includes);
      batch.entries.push({ path, digest });
    } else {
      engine ??= await Engine.create(name => readFile(join(request.grammars, name)));
      const file = await parseProjectFile(engine, path, text, language).catch(() => undefined);
      if (engine.failed.length) throw new Error("Parser unavailable");
      if (!file) return false;
      // A changed include can alter how a different header is parsed. Let a
      // full scan re-evaluate that dependency before publishing any edit.
      if (request.changed && (!previous || language !== previous.language ||
          previous.includes.length !== file.includes.length ||
          file.includes.some((inc, i) => inc.specifier !== previous.includes[i]?.specifier ||
            inc.system !== previous.includes[i]?.system))) return false;
      if (language === "cpp") headers.remember(path, file.includes);
      batch.entries.push({ path, digest, file });
    }
    return true;
  }

  // Overlap file I/O only. Consume in sorted order so header inference and the
  // shared parser are deterministic. At most 8 x 4 MiB of source bytes in flight.
  const pending: Promise<string | undefined>[] = [];
  let next = 0;
  for (const path of paths) {
    while (pending.length < 8 && next < paths.length) {
      const nextPath = paths[next++];
      if (nextPath) pending.push(sources.read(nextPath).catch(() => undefined));
    }
    if (!(await index(path, await pending.shift()))) {
      if (request.changed) return post({ type: "rescan" });
      skipped++;
    }
    const latest = batch.entries.at(-1)?.file;
    if (batch.entries.length >= 24 || (latest && latest.symbols.length + latest.calls.length > 1_000)) {
      post(batch);
      batch.entries.length = 0;
    }
    progress(++done, paths.length, skipped);
  }
  if (batch.entries.length) post(batch);
  progress(done, paths.length, skipped, true);
  post({ type: "complete", skipped });
}

void run(workerData as IndexWorkerData).catch(() => post({ type: "failed" }));
