import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import ignore from "ignore";
import { SummaryError } from "./summary";

const blocked = /(^|\/)(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.codex-tmp|(?:secrets?|credentials?|id_rsa|id_ed25519)(?:\..*)?|[^/]*\.(?:pem|key|p12|pfx|jks|kdbx))(?:$|\/)/i;
const fail = () => { throw new SummaryError("unsafe"); };

async function check(root: string, file: string, excludes: readonly string[]) {
  if (!isAbsolute(file) || !isAbsolute(root) || /^[/\\]{2}/.test(file) || /^[/\\]{2}/.test(root)) fail();
  const rel = relative(root, file).split(sep).join("/");
  if (!ignore.isPathValid(rel) || isAbsolute(rel) || blocked.test(rel) || rel.includes(":")) fail();
  const canonical = await realpath(root);
  const actual = await realpath(file);
  if (relative(root, canonical) || relative(file, actual) || !(await lstat(file)).isFile()) fail();
  for (const pattern of excludes) {
    if (!pattern.trim() || pattern.includes("\n") || pattern.includes("\r") || pattern.trimStart().startsWith("!") ||
      ignore().add(pattern).ignores(rel)) fail();
  }
  const parts = rel.split("/");
  let folder = root;
  for (let i = 0; i < parts.length; i++) {
    const info = await lstat(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) fail();
    const path = join(folder, ".gitignore");
    const stat = await lstat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") fail();
      return undefined;
    });
    if (stat) {
      if (!stat.isFile() || stat.size > 512 * 1024) fail();
      const rules = await readFile(path, "utf8");
      if (ignore().add(rules).ignores(parts.slice(i).join("/"))) fail();
    }
    folder = join(folder, parts[i] ?? "");
  }
  return canonical;
}

/** Fail closed for inaccessible files, unresolved links and unreadable ignore rules. */
export async function checkProject(root: string, file: string, excludes: readonly string[]) {
  try { return await check(root, file, excludes); }
  catch { throw new SummaryError("unsafe"); }
}
