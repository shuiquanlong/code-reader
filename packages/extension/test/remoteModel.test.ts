import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type * as vscode from "vscode";
import { completionURL, configureRemote, forgetRemote, queryRemote } from "../src/reading/remoteModel";

const mock = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => mock);
afterEach(() => mock.request.mockReset());

function setup() {
  const map = new Map<string, string>();
  const secrets = {
    get: async (name: string) => map.get(name),
    store: async (name: string, value: string) => { map.set(name, value); },
    delete: async (name: string) => { map.delete(name); },
  } as unknown as vscode.SecretStorage;
  const answers = ["https://gateway.invalid/v1/", "example-1", "mock-not-a-real-key"];
  const window = {
    showInputBox: vi.fn(async (_options: vscode.InputBoxOptions) => answers.shift()),
    showInformationMessage: vi.fn(async () => "Select saved model"),
    showWarningMessage: vi.fn(async () => "Save for this project"),
  };
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as vscode.CancellationToken;
  const choose = () => configureRemote({ window } as unknown as typeof vscode, secrets, "A", true, () => true);
  return { map, secrets, window, token, choose };
}

describe("remote model configuration and request boundary", () => {
  it("normalizes HTTPS completions paths once and rejects ambiguous addresses", () => {
    for (const base of ["https://host.invalid/v1/", "https://host.invalid/v1/chat/completions/"])
      expect(completionURL(base)).toBe("https://host.invalid/v1/chat/completions");
    for (const bad of ["https://key@host.invalid/v1", "http://host.invalid", "file:///tmp",
      "https://example.invalid?key=bad", "https://a.invalid#key", "https://a.invalid\\foo", "https://example.invalid/ a"])
      expect(completionURL(bad)).toBeUndefined();
  });
  it("never sends on selection or after a root change, cancellation or revocation", async () => {
    const f = setup();
    const selected = (await f.choose())!;
    expect(f.map.size).toBe(1);
    expect(JSON.stringify([selected, f.window.showWarningMessage.mock.calls])).not.toContain("mock-not-a-real-key");
    expect(f.window.showInputBox.mock.calls.at(-1)?.[0]).toMatchObject({ password: true });
    expect(await f.choose()).toEqual(selected);
    const send = (root: string, token = f.token) => queryRemote(f.secrets, root, selected, "test", token, async () => {});
    await expect(send("B")).rejects.toThrow("denied");
    await expect(send("A", { ...f.token, isCancellationRequested: true })).rejects.toThrow();
    await forgetRemote(f.secrets, "A");
    await expect(send("A")).rejects.toThrow("denied");
    expect(f.map.size).toBe(0);
    expect(mock.request).not.toHaveBeenCalled();
  });
  it("keeps a remote architecture request alive past 45 seconds without resending", async () => {
    const f = setup();
    const selected = (await f.choose())!;
    let respond!: () => void;
    const destroy = vi.fn();
    mock.request.mockImplementation((_url, _headers, accept) => {
      const req = Object.assign(new EventEmitter(), { destroy, end() {} });
      respond = () => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200 });
        accept(res);
        res.emit("data", Buffer.from(JSON.stringify({ choices: [{ message: { content: "diagram" } }] })));
        res.emit("end");
        req.emit("close");
      };
      return req;
    });
    vi.useFakeTimers();
    try {
      const query = queryRemote(f.secrets, "A", selected, "test", f.token, async () => {}, 0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(mock.request).toHaveBeenCalledOnce();
      expect(destroy).not.toHaveBeenCalled();
      respond();
      await expect(query).resolves.toBe("diagram");
    } finally { vi.useRealTimers(); }
  });
  it.each([200, 302, 401, 408, 429, 500, 504])("accepts only a complete response, without following redirects or retrying %i", async status => {
    const f = setup();
    const selected = (await f.choose())!;
    mock.request.mockImplementation((_url, _headers, respond) => {
      const req = Object.assign(new EventEmitter(), {
        destroy() { req.emit("close"); },
        end(body: string) {
          expect(body).not.toContain("mock-not-a-real-key");
          const res = Object.assign(new EventEmitter(), { statusCode: status, destroy() {} });
          respond(res);
          if (status === 200) {
            res.emit("data", Buffer.from(JSON.stringify({ choices: [{ message: { content: "sample" } }] })));
            res.emit("end");
          }
          req.emit("close");
        },
      });
      return req;
    });
    const query = queryRemote(f.secrets, "A", selected, "test", f.token, async () => {});
    if (status === 200) await expect(query).resolves.toBe("sample");
    else if (status === 408 || status === 504) await expect(query).rejects.toThrow("serviceTimeout");
    else await expect(query).rejects.toThrow(status === 429 ? "blocked" : status === 401 ? "denied" : "remote");
    expect(mock.request).toHaveBeenCalledOnce();
    expect(mock.request.mock.calls[0]?.[0]).toBe(selected.endpoint);
  });
});
