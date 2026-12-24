import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, posix, relative, sep } from "node:path";
import ignore, { type Ignore } from "ignore";
import { languageForPath } from "@tracer/core/engine";

export const sourceLimit = 4 * 1024 * 1024;
const ruleLimit = 512 * 1024;
const sensitive = /^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|(?:secrets?|credentials?|id_rsa|id_ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|kdbx))$/i;
const excludedDir = /^(?:\.codex-tmp|\.svn|\.hg|\.cache|\.vs|\.vscode-test|\.venv|venv|site-packages|node_modules|vendor|third[-_]?party|_deps|deps|vcpkg_installed|build(?:[-_].*)?|cmake-build-.*|CMakeFiles|out|dist|target|coverage|generated|Debug|Release)$/i;
const native = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ipp|tcc|inc)$/i;
/** Avoid reading unrelated languages while indexing a mixed workspace. */
export function projectFamily(path: string): string | undefined {
  if (native.test(path)) return "native";
  const id = languageForPath(path)?.id;
  return id === "javascript" || id === "typescript" || id === "tsx" ? "web" : id;
}
export const sourceType = { test: (path: string) => !!projectFamily(path) };
const headerType = /\.(?:h|hh|hpp|hxx|inl|ipp|tcc|inc)$/i;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function sourceDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function safePart(part: string): boolean {
  return !!part && !/[/\\:\r\n\0]|[. ]$/.test(part) && !sensitive.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
}

function localPath(file: string): boolean {
  if (!isAbsolute(file) || /^[/\\]{2}/.test(file)) return false;
  const root = parse(file).root;
  if (process.platform === "win32" && !/^[a-z]:[/\\]$/i.test(root)) return false;
  return file.slice(root.length).split(sep).every(safePart);
}

async function ordinaryDirectory(path: string): Promise<boolean> {
  const info = await lstat(path);
  return info.isDirectory() && !info.isSymbolicLink() && !relative(path, await realpath(path));
}

// Reject redirections above the selected root as well as junctions below it.
async function localDirectory(path: string): Promise<boolean> {
  if (!localPath(path)) return false;
  let folder = parse(path).root;
  for (const part of path.slice(folder.length).split(sep)) {
    folder = join(folder, part);
    if (!(await ordinaryDirectory(folder))) return false;
  }
  return true;
}

function unchanged(before: Stats, after: Stats): boolean {
  return after.isFile() && after.nlink === 1 && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

// All source and ignore-rule reads go through this boundary. Check the path before
// opening, check the handle before reading and never allocate beyond the byte limit.
async function strictRead(path: string, limit: number, stat?: Stats): Promise<string> {
  const before = stat ?? await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit ||
    relative(path, await realpath(path))) throw new Error("Unsafe source");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!unchanged(before, await file.stat()) || relative(path, await realpath(path))) throw new Error("Source changed");
    const bytes = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Source shortened");
      offset += bytesRead;
    }
    if (!unchanged(before, await file.stat()) || bytes.includes(0)) throw new Error("Invalid source");
    return decoder.decode(bytes);
  } finally {
    await file.close();
  }
}

type Rule = { base: string; matcher: Ignore };

async function rulesFor(directory: string, base: string, inherited: Rule[]): Promise<Rule[]> {
  const path = join(directory, ".gitignore");
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!stat) return inherited;
  const patterns = await strictRead(path, ruleLimit, stat);
  return [...inherited, { base: base ? base + "/" : "", matcher: ignore().add(patterns) }];
}

function denied(path: string, rules: Rule[]): boolean {
  return rules.some(({ base, matcher }) => matcher.ignores(path.slice(base.length)));
}

const directoryKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

/** Directory snapshots live for one scan. Navigation always creates a fresh snapshot. */
export class IndexFiles {
  private readonly directories = new Map<string, Rule[]>();
  private readonly excludes: Ignore;
  private readonly nested = new Set<string>();

  constructor(private readonly root: string, exclude: readonly string[] = [], nestedRoots: readonly string[] = []) {
    if (exclude.some(pattern => !pattern.trim() || /^\s*[!#]|[\r\n\0]/.test(pattern))) {
      throw new Error("Invalid exclusion");
    }
    this.excludes = ignore().add(exclude);
    // A folder named e.g. "[ab]" is a literal ownership boundary, never a glob.
    for (const nested of nestedRoots) {
      const path = nested.replace(/\/$/, "");
      if (path.split("/").some(p => !p || p === "." || p === "..")) throw new Error("Invalid nested root");
      this.nested.add(directoryKey(path));
    }
  }

  private excluded(path: string, rules: Rule[]): boolean {
    return this.nested.has(directoryKey(path)) || excludedDir.test(posix.basename(path)) || denied(path + "/", rules);
  }

  private async directory(path: string): Promise<Rule[]> {
    const cached = this.directories.get(path);
    if (cached) return cached;
    const absolute = join(this.root, path);
    let rules: Rule[];
    if (!path) {
      if (!(await localDirectory(this.root))) throw new Error("Invalid root");
      rules = [{ base: "", matcher: this.excludes }];
    } else {
      const parent = posix.dirname(path);
      rules = await this.directory(parent === "." ? "" : parent);
      if (this.excluded(path, rules) || !(await ordinaryDirectory(absolute))) {
        throw new Error("Excluded directory");
      }
    }
    const current = await rulesFor(absolute, path, rules);
    this.directories.set(path, current);
    return current;
  }

  async discover(onCount: (count: number) => void, family = "native"): Promise<{ paths: string[]; skipped: number }> {
    const paths: string[] = [];
    const queue = [""];
    let skipped = 0;
    for (const path of queue) {
      try {
        const rules = await this.directory(path);
        for (const entry of await readdir(join(this.root, path), { withFileTypes: true })) {
          if (!safePart(entry.name) || entry.isSymbolicLink()) continue;
          const child = path ? path + "/" + entry.name : entry.name;
          if (entry.isDirectory()) {
            if (!this.excluded(child, rules)) queue.push(child);
          } else if (entry.isFile() && (family === "all" ? sourceType.test(entry.name) : projectFamily(entry.name) === family) && !denied(child, rules)) {
            paths.push(child);
            onCount(paths.length);
          }
        }
      } catch {
        if (!path) throw new Error("Cannot enumerate workspace");
        skipped++;
      }
    }
    return { paths, skipped };
  }

  async read(path: string): Promise<string | undefined> {
    if (!sourceType.test(path) || !path.split("/").every(safePart)) return undefined;
    const parent = posix.dirname(path);
    const rules = await this.directory(parent === "." ? "" : parent);
    if (denied(path, rules)) return undefined;
    return strictRead(join(this.root, path), sourceLimit);
  }
}

export async function readProjectFile(root: string, path: string, exclude: readonly string[] = [], nestedRoots: readonly string[] = []): Promise<string | undefined> {
  try { return await new IndexFiles(root, exclude, nestedRoots).read(path); }
  catch { return undefined; }
}

/** The host must first bind this path to an external language-service definition.
 * Extensionless standard library files are only eligible inside an include tree. */
export async function readExternalHeader(path: string): Promise<string | undefined> {
  try {
    if (!localPath(path)) return undefined;
    const { base, dir } = parse(path);
    if (!headerType.test(base) && !(/^[a-z][a-z0-9_]*$/.test(base) && dir.split(sep).some(p => /^include$/i.test(p)))) return undefined;
    if (!(await localDirectory(dirname(path)))) return undefined;
    return await strictRead(path, sourceLimit);
  } catch { return undefined; }
}
