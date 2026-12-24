import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readExternalHeader, readProjectFile, sourceLimit } from "../src/reading/indexFiles";

// Fault injection covers path substitutions without requiring elevated link privileges.
const fs = vi.hoisted(() => ({
  open: vi.fn(),
  lstat: vi.fn<(path: string) => Promise<ReturnType<typeof info>>>(),
  realpath: vi.fn<(path: string) => Promise<string>>(),
}));
vi.mock("node:fs/promises", () => fs);

const root = resolve("sample-index");
const src = join(root, "include");
const path = join(src, "valid.hpp");
const sibling = resolve("sample-index-other", "include", "valid.hpp");
const read = () => readProjectFile(root, "include/valid.hpp");

function info(type: "directory" | "file" | "link" = "file") {
  return {
    isDirectory: () => type === "directory", isFile: () => type === "file", isSymbolicLink: () => type === "link",
    size: 10, ino: 123, dev: 1, nlink: 1, mtimeMs: 10, ctimeMs: 10,
  };
}

async function metadata(name: string) {
  if (name.endsWith(".gitignore")) throw Object.assign(new Error("absent"), { code: "ENOENT" });
  return info(name === path ? "file" : "directory");
}

beforeEach(() => {
  vi.resetAllMocks();
  fs.lstat.mockImplementation(metadata);
  fs.realpath.mockImplementation(async name => name);
});

describe("IO01 · physical file boundary", () => {
  it.each([root, src, path])("rejects a link or junction at %s before opening", async target => {
    fs.lstat.mockImplementation(async name => name === target ? info("link") : metadata(name));
    expect(await read()).toBeUndefined();
    expect(await readExternalHeader(path)).toBeUndefined();
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("rejects prefix-neighbor substitutions and hard links", async () => {
    fs.realpath.mockImplementation(async name => name === path ? sibling : name);
    expect(await read()).toBeUndefined();
    expect(await readExternalHeader(path)).toBeUndefined();
    fs.realpath.mockImplementation(async name => name);
    fs.lstat.mockImplementation(async name => name === path ? { ...info(), nlink: 2 } : metadata(name));
    expect(await read()).toBeUndefined();
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("rejects oversized sources and unsafe ignore rules before any open", async () => {
    fs.lstat.mockImplementation(async name => name === path ? { ...info(), size: sourceLimit + 1 } : metadata(name));
    expect(await read()).toBeUndefined();
    expect(await readExternalHeader(path)).toBeUndefined();
    for (const invalid of [info("link"), { ...info(), size: 512 * 1024 + 1 }]) {
      fs.lstat.mockImplementation(async name => name.endsWith(".gitignore") ? invalid : metadata(name));
      expect(await read()).toBeUndefined();
    }
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("closes a changed handle before attempting a read", async () => {
    const file = { stat: async () => ({ ...info(), ino: 124 }), read: vi.fn(), close: vi.fn() };
    fs.open.mockResolvedValue(file);
    expect(await read()).toBeUndefined();
    expect(file.read).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
  });

  it("rejects a changed canonical path between checking and opening", async () => {
    const file = { stat: async () => info(), read: vi.fn(), close: vi.fn() };
    fs.open.mockImplementation(async () => {
      fs.realpath.mockImplementation(async name => name === path ? sibling : name);
      return file;
    });
    expect(await read()).toBeUndefined();
    expect(file.read).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
  });
});
