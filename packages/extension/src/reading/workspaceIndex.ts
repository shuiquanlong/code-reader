import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { LangId, ProjectFile } from "@tracer/core/engine";

export { projectFamily, readExternalHeader, readProjectFile, sourceDigest, sourceType } from "./indexFiles";

type Language = LangId;
export type IndexRequest = {
  root: string;
  family?: string;
  /** Only for editor-content changes since a completed scan. Omit for every
   * explicit refresh, disk event, root change or interrupted scan. */
  changed?: readonly string[];
  nestedRoots?: readonly string[];
  exclude?: readonly string[];
  associations?: Record<string, string>;
  languages?: Record<string, Language>;
  buffers?: Record<string, { text: string; language: Language }>;
};
export type IndexProgress = { done: number; total: number; skipped: number };
export type IndexResult = { files: ProjectFile[]; digests: Record<string, string>; skipped: number };

export type IndexWorkerData = IndexRequest & {
  grammars: string;
  previous: Record<string, { digest: string; language: Language; includes: ProjectFile["includes"] }>;
};
export type IndexMessage =
  | { type: "progress"; progress: IndexProgress }
  | { type: "batch"; entries: { path: string; digest: string; file?: ProjectFile }[] }
  | { type: "complete"; skipped: number }
  | { type: "rescan" }
  | { type: "failed" };

type ActiveScan = { worker: Worker; cancelled: () => void };
type Snapshot = { root: string; settings?: string; buffers: string[]; result: IndexResult };

function editPaths(request: IndexRequest, last: Snapshot | undefined, settings: string, cached: Map<string, ProjectFile>) {
  if (!request.changed?.length || !last || settings !== last.settings) return;
  // Include both ends of a buffer transition, even when an editor was closed
  // between notifications. Never accept a new or previously excluded path.
  const paths = new Set([...request.changed, ...last.buffers, ...Object.keys(request.buffers ?? {})]);
  if (paths.size > 16) return;
  for (const path of paths) {
    const file = cached.get(path);
    if (!file) return;
    // Without the full include graph only explicit header overrides are safe.
    if (/\.(?:h|inc)$/.test(path) && (request.buffers?.[path]?.language ?? request.languages?.[path]) !== file.language) return;
  }
  return [...paths];
}

/** One in-memory snapshot per controller. A newer scan supersedes any unfinished
 * worker. Partial batches are staged privately until a clean worker exit. */
export class WorkspaceIndex {
  private active?: ActiveScan;
  private snapshot?: Snapshot;

  constructor(private readonly extensionPath: string) {}

  get running(): boolean { return !!this.active; }

  scan(request: IndexRequest, onProgress?: (progress: IndexProgress) => void): Promise<IndexResult | undefined> {
    void this.cancel();
    const snapshot = this.snapshot?.root === request.root ? this.snapshot : undefined;
    const last = snapshot?.result;
    const cached = new Map(last?.files.map(file => [file.path, file]));
    const settings = JSON.stringify([request.family, request.exclude, request.nestedRoots, request.associations, request.languages]);
    const changed = editPaths(request, snapshot, settings, cached);
    // A cancellation, error, or overlapping request may have lost notifications.
    // Only a completed scan allows another incremental update.
    if (this.snapshot) this.snapshot.settings = undefined;
    const previous = Object.create(null) as IndexWorkerData["previous"];
    for (const path of changed ?? cached.keys()) {
      const file = cached.get(path);
      const digest = last?.digests[path];
      if (digest && file) previous[path] = { digest, language: file.language, includes: file.includes };
    }
    const dist = join(this.extensionPath, "dist");
    // Configuration arrays and objects returned by VS Code may be proxies.
    // Copy their primitive values before the worker's structured-clone step.
    const workerData: IndexWorkerData = {
      ...request,
      changed,
      exclude: [...request.exclude ?? []],
      associations: { ...request.associations },
      grammars: join(dist, "grammars"),
      previous,
    };

    return new Promise((resolve, reject) => {
      const failure = new Error("Project index unavailable");
      let worker: Worker;
      try {
        worker = new Worker(join(dist, "indexWorker.js"), { workerData, execArgv: [] });
      } catch { reject(failure); return; }
      this.active = { worker, cancelled: () => resolve(undefined) };

      const files: ProjectFile[] = [];
      const digests = Object.create(null) as Record<string, string>;
      let skipped: number | undefined;
      let rescan = false;
      const failed = () => {
        if (this.active?.worker !== worker) return;
        this.active = undefined;
        void worker.terminate();
        reject(failure);
      };

      worker.on("error", failed);
      worker.on("messageerror", failed);
      worker.on("message", (message: IndexMessage) => {
        if (this.active?.worker !== worker) return;
        switch (message.type) {
          case "progress":
            try { onProgress?.(message.progress); }
            catch { failed(); }
            break;
          case "batch":
            for (const entry of message.entries) {
              const file = entry.file ?? cached.get(entry.path);
              if (!file || (!entry.file && entry.digest !== last?.digests[entry.path])) return failed();
              files.push(file);
              digests[entry.path] = entry.digest;
            }
            break;
          case "complete": skipped = message.skipped; break;
          case "rescan": rescan = true; break;
          case "failed": failed(); break;
        }
      });
      worker.once("exit", (code) => {
        if (this.active?.worker !== worker) return;
        if (code === 0 && rescan && changed) {
          this.active = undefined;
          resolve(this.scan({ ...request, changed: undefined }, onProgress));
          return;
        }
        if (code !== 0 || skipped === undefined) return failed();
        let result = { files, digests, skipped };
        if (changed && last) {
          if (files.length !== changed.length || changed.some(path => !digests[path])) return failed();
          for (const file of files) cached.set(file.path, file);
          result = { files: [...cached.values()], digests: { ...last.digests, ...digests }, skipped: last.skipped };
        }
        this.active = undefined;
        this.snapshot = { root: request.root, settings, buffers: Object.keys(request.buffers ?? {}), result };
        resolve(result);
      });
    });
  }

  async cancel(): Promise<void> {
    const scan = this.active;
    if (!scan) return;
    this.active = undefined;
    const stopped = scan.worker.terminate();
    scan.cancelled();
    await stopped;
  }

  dispose(): void {
    void this.cancel();
    this.snapshot = undefined;
  }
}
