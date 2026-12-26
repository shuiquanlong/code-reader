import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { sourceDigest } from "./indexFiles";

const owned = /^(?:flow-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.md|architecture-(?:en|zh-CN)\.(?:json|md)|(?:classes|calls|map|guide)-[a-f0-9]{64}\.json|fn-[a-f0-9]{64}-(?:en|zh-CN)-(?:outline|(?:hover|summary)-(?:all|\d+))\.json)$/;
const maxBytes = 8 * 1024 * 1024;
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
export const functionPrefix = (key: string) => "fn-" + sourceDigest(key) + "-";
export const classFile = (key: string) => "classes-" + sourceDigest(key) + ".json";

// Only the user's storage setting and the host determine paths. A workspace,
// webview or model cannot redirect a read, replacement or deletion.
async function directory(base: string, root: string, create: boolean) {
  if (!isAbsolute(base) || /^[/\\]{2}/.test(base)) throw new Error("Local absolute path required");
  const folder = join(resolve(base), "code-reader-v1", sourceDigest(resolve(root)));
  let current = parse(folder).root;
  for (const part of folder.slice(current.length).split(sep)) {
    current = join(current, part);
    if (create) await mkdir(current, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid cache folder");
  }
  if (relative(folder, await realpath(folder))) throw new Error("Redirected cache folder");
  return folder;
}

async function ordinary(file: string) {
  const info = await lstat(file).catch((e: unknown) => { if (!missing(e)) throw e; });
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maxBytes))
    throw new Error("Invalid cache file");
  return !!info;
}

async function replace(file: string, text: string) {
  if (Buffer.byteLength(text) > maxBytes) throw new Error("Cache entry too large");
  await ordinary(file);
  const staging = file + "." + randomUUID();
  await writeFile(staging, text, { flag: "wx", mode: 0o600 });
  try { await rename(staging, file); }
  catch (error) { await unlink(staging).catch(() => {}); throw error; }
}

/** Serialize mutations across panel lifetimes so a slow write cannot undo Clear. */
export class AiCache {
  private tail = Promise.resolve();
  constructor(private readonly base: () => string) {}

  private queue<T>(run: (base: string) => Promise<T>) {
    const base = this.base();
    const result = this.tail.then(() => run(base));
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async read(root: string, name: string): Promise<unknown> {
    if (!owned.test(name)) throw new Error("Invalid cache name");
    const base = this.base();
    await this.tail;
    try {
      const file = join(await directory(base, root, false), name);
      if (!await ordinary(file)) return;
      const data = JSON.parse(await readFile(file, "utf8"));
      if (data?.schema === 1) return data.value;
    } catch (e) { if (!missing(e) && !(e instanceof SyntaxError)) throw e; }
  }

  write(root: string, name: string, value: unknown, markdown?: string, extra?: { id: string; markdown: string }) {
    const json = JSON.stringify({ schema: 1, value });
    return this.queue(async base => {
      if (!owned.test(name) || !name.endsWith(".json")) throw new Error("Invalid cache name");
      const folder = await directory(base, root, true);
      const file = join(folder, name);
      if (markdown === undefined) return replace(file, json);
      const documentName = name.replace(/\.json$/, ".md");
      if (!owned.test(documentName)) throw new Error("Invalid document name");
      const documents = [{ name: documentName, text: markdown }];
      if (extra) documents.unshift({ name: "flow-" + extra.id + ".md", text: extra.markdown });
      const undo: Array<() => Promise<void>> = [];
      try {
        for (const entry of documents) {
          if (!owned.test(entry.name)) throw new Error("Invalid document name");
          const doc = join(folder, entry.name);
          const previous = await ordinary(doc) ? await readFile(doc, "utf8") : undefined;
          await replace(doc, entry.text);
          undo.push(() => previous === undefined ? unlink(doc) : replace(doc, previous));
        }
        await replace(file, json);
      } catch (error) {
        for (const rollback of undo.reverse()) await rollback();
        throw error;
      }
    });
  }

  async document(root: string, language: string, id?: string) {
    const name = id ? "flow-" + id + ".md" : "architecture-" + language + ".md";
    if (!owned.test(name)) throw new Error("Invalid document name");
    await this.tail;
    const path = join(await directory(this.base(), root, false), name);
    if (!await ordinary(path)) throw new Error("Missing document");
    return path;
  }

  clear(root: string, prefix = "") {
    return this.queue(async base => {
      try {
        const folder = await directory(base, root, false);
        for (const name of await readdir(folder)) {
          if (!owned.test(name) || !name.startsWith(prefix)) continue;
          const file = join(folder, name);
          if (await ordinary(file)) await unlink(file);
        }
      } catch (e) { if (!missing(e)) throw e; }
    });
  }
}
