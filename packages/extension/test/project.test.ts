import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkProject } from "../src/reading/project";

const fs = vi.hoisted(() => ({
  realpath: vi.fn<(path: string) => Promise<string>>(),
  readFile: vi.fn<(path: string, encoding: string) => Promise<string>>(),
  lstat: vi.fn<(path: string) => Promise<ReturnType<typeof info>>>(),
}));
vi.mock("node:fs/promises", () => fs);

// Only the file metadata and ignore rules are simulated. The actual project guard,
// platform path operations and gitignore pattern matcher run in every test.
const root = resolve("sample-project");
const source = join(root, "src", "demo.cpp");
const rootIgnore = join(root, ".gitignore");
const subIgnore = join(root, "src", ".gitignore");
const rules = new Map<string, string>();

function info(kind: "file" | "directory" | "link", size = 0) {
  return {
    isFile: () => kind === "file",
    isDirectory: () => kind === "directory",
    isSymbolicLink: () => kind === "link",
    size,
  };
}

async function metadata(path: string) {
  if (path.endsWith(".gitignore")) {
    const text = rules.get(path);
    if (text === undefined) throw Object.assign(new Error("Missing ignore file"), { code: "ENOENT" });
    return info("file", Buffer.byteLength(text));
  }
  return info(path === source ? "file" : "directory");
}

beforeEach(() => {
  vi.resetAllMocks();
  rules.clear();
  fs.realpath.mockImplementation(async path => path);
  fs.lstat.mockImplementation(metadata);
  fs.readFile.mockImplementation(async path => {
    const text = rules.get(path);
    if (text === undefined) throw new Error("Only existing ignore files may be read");
    return text;
  });
});

describe("Copilot project authorization boundary", () => {
  it("allows a regular source, reads only ignore rules, and rechecks them on the next call", async () => {
    await expect(checkProject(root, source, [])).resolves.toBe(root);
    expect(fs.readFile).not.toHaveBeenCalled();
    rules.set(rootIgnore, "*.cpp\n!src/demo.cpp\n");
    rules.set(subIgnore, "/elsewhere.cpp\n");
    await expect(checkProject(root, source, ["build/**"])).resolves.toBe(root);
    expect(fs.readFile.mock.calls).toEqual([[rootIgnore, "utf8"], [subIgnore, "utf8"]]);
    rules.set(subIgnore, "/demo.cpp\n");
    await expect(checkProject(root, source, [])).rejects.toMatchObject({ reason: "unsafe" });
  });

  it("honors an ignored directory before consulting rules inside it", async () => {
    rules.set(rootIgnore, "/src/\n");
    rules.set(subIgnore, "!demo.cpp\n");
    await expect(checkProject(root, source, [])).rejects.toMatchObject({ reason: "unsafe" });
    expect(fs.readFile).not.toHaveBeenCalledWith(subIgnore, "utf8");
  });

  it.each(["src/**", "**/demo.cpp", "!demo.cpp", "  !src/**", "other\n!*.cpp", "", " "])(
    "blocks an excluded file or invalid user rule %j",
    async pattern => {
      await expect(checkProject(root, source, [pattern])).rejects.toMatchObject({ reason: "unsafe" });
    },
  );

  it.each([
    ["outside the root", root, resolve("sample-project-sibling", "demo.cpp")],
    ["relative root", "sample-project", source],
    ["relative source", root, "src/demo.cpp"],
    ["root directory", root, root],
    ["network path", root, "//host/share/demo.cpp"],
    ["network root", "//host/share", source],
    ["alternate stream", root, source + ":stream"],
    ...[".git/info", ".codex-tmp/job", ".ssh", ".aws", ".gnupg", ".env.local", "secrets", "credentials",
      "id_rsa", "id_ed25519", "identity.PEM", "identity.pfx", "identity.key"].map(part =>
      [part, root, join(root, "src", part, "demo.cpp")]),
  ])("rejects %s before any filesystem access", async (_why, folder, file) => {
    await expect(checkProject(folder, file, [])).rejects.toMatchObject({ reason: "unsafe" });
    expect(fs.realpath).not.toHaveBeenCalled();
    expect(fs.lstat).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it.each([root, source])("rejects a changed canonical path for %s", async replaced => {
    fs.realpath.mockImplementation(async path => path === replaced ? resolve("other-root") : path);
    await expect(checkProject(root, source, [])).rejects.toMatchObject({ reason: "unsafe" });
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it.each([source, root, join(root, "src"), rootIgnore, subIgnore])(
    "rejects a link at %s even when the canonical path looks unchanged",
    async link => {
      fs.lstat.mockImplementation(async path => path === link ? info("link") : metadata(path));
      await expect(checkProject(root, source, [])).rejects.toMatchObject({ reason: "unsafe" });
      expect(fs.readFile).not.toHaveBeenCalled();
    },
  );

  it("rejects an oversized ignore file without reading its contents", async () => {
    fs.lstat.mockImplementation(async path => path === rootIgnore ? info("file", 512 * 1024 + 1) : metadata(path));
    await expect(checkProject(root, source, [])).rejects.toMatchObject({ reason: "unsafe" });
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it.each(["realpath", "lstat", "readFile"] as const)("fails closed and redacts %s errors", async method => {
    rules.set(rootIgnore, "*.txt\n");
    fs[method].mockRejectedValueOnce(Object.assign(new Error("private-path-marker"), { code: "EACCES" }));
    await expect(checkProject(root, source, [])).rejects.toMatchObject({ reason: "unsafe", message: "unsafe" });
  });
});
