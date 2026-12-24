import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { hostEvent, parseToHost, type AiAction, type ReadingAi } from "@tracer/core";
import { createReadingDocument, Engine } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { CopilotSummaries } from "../src/reading/copilot";
import { localModels, queryLocal } from "../src/reading/localModel";
import { ReadingSession, stampOf } from "../src/reading/session";

// Real C++ parser, graph, permission checks, session and wire validation.
// All VS Code notifications and model calls stay inside this in-process fixture.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../samples/reader");
const path = resolve(root, "cpp/handle.cpp");
const sample = readFileSync(path, "utf8");
let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
const dispose: (() => void)[] = [];
afterEach(() => { for (const close of dispose.splice(0)) close(); });
const wait = (condition: () => unknown) => vi.waitFor(() => expect(condition()).toBeTruthy(), { interval: 6, timeout: 2500 });

class Cancellation {
  private events = new Set<() => void>();
  token = { isCancellationRequested: false, onCancellationRequested: (callback: () => void) => {
    this.events.add(callback);
    return { dispose: () => this.events.delete(callback) };
  } };
  cancel() { this.token.isCancellationRequested = true; for (const f of this.events) f(); }
  dispose() { this.events.clear(); }
}
type Run = { count: string[]; requests: string[]; approvals: string[]; states: ReadingAi[] };
function payloadOf(input: string) {
  return JSON.parse(input.slice(input.lastIndexOf('\n{\n "scope"')));
}
async function setup(count: number | string = 0, mode = "manual", trusted = true) {
  const text = typeof count === "string" ? count : count ? "void f() {\n" + "emit();\n".repeat(count) + "}" : sample;
  const doc = { uri: { fsPath: path, scheme: "file", toString: () => "sample" }, version: 1, isDirty: true, languageId: "cpp" };
  const run: Run = { count: [], requests: [], approvals: [], states: [] };
  const settings = { mode, allow: true, pick: true, failAt: 0, malformed: false, reply: undefined as string | undefined, limit: 4096, tokenCount: 120,
    delayed: Promise.resolve(), guideDelay: Promise.resolve(), guideReply: undefined as string | undefined,
    skip: undefined as boolean | undefined, legacy: true, excluded: [] as string[] };
  const model = {
    id: "fixture", vendor: "copilot", family: "simulation", version: "1", name: "Simulated Copilot",
    get maxInputTokens() { return settings.limit; },
    countTokens: async (input: string) => { run.count.push(input); return settings.tokenCount; },
    sendRequest: async ([input]: string[]) => {
      run.requests.push(input!);
      if (run.requests.length === settings.failAt) throw new Error("429 sensitive-diagnostic");
      const data = payloadOf(input!);
      if (data.scope === "overview") {
        const guide = { brief: "汇总任务", usage: "用于处理输入", steps: "逐项检查并执行",
          conditions: data.boundaries ? "未定义平台宏时执行对应步骤" : undefined, returns: "报告结果" };
        return { text: (async function*() {
          await settings.guideDelay;
          yield settings.guideReply ?? JSON.stringify({ items: [], function: guide });
        })() };
      }
      const items = data.targets.map(({ target }: { target: string }) => ({ target, brief: "检查有效性" }));
      const reply = settings.reply ?? JSON.stringify({ items, function: data.scope === "function" ? { brief: "校验报文", returns: "返回处理结果" } : undefined });
      return { text: (async function*() {
        yield reply.slice(0, 5);
        await settings.delayed;
        yield settings.malformed ? "invalid" : reply.slice(5);
      })() };
    },
  };
  const clipboard = { value: "", writeText: vi.fn(async (value: string) => { clipboard.value = value; }),
    readText: vi.fn(async (): Promise<string> => clipboard.value) };
  const api = {
    CancellationTokenSource: Cancellation, env: { clipboard }, ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: trusted, textDocuments: [doc],
      getWorkspaceFolder: () => ({ uri: { scheme: "file", fsPath: root } }),
      getConfiguration: () => ({ get: (key: string) => key === "ai.mode" ? settings.mode : key === "ai.excludeGlobs" ? settings.excluded : false,
        inspect: (key: string) => key === "ai.skipConfirmation" ? { globalValue: settings.skip, workspaceValue: true } :
          key === "ai.confirmBeforeSend" ? { globalValue: settings.legacy } : undefined,
        update: async (key: string, value: string | boolean, target: number) => {
          expect(target).toBe(1);
          if (key === "ai.skipConfirmation" && typeof value === "boolean") settings.skip = value;
          if (key === "ai.mode" && typeof value === "string") settings.mode = value;
        } }),
    },
    window: {
      showQuickPick: vi.fn(async (choices: { label: string }[]) => choices.at(-1)),
      showInputBox: vi.fn(async (): Promise<string | undefined> => undefined),
      showInformationMessage: async (_m: string, _p: object, label: string) => settings.allow ? label : undefined,
      showWarningMessage: async (_m: string, options: { detail: string }, label: string) => {
        run.approvals.push(options.detail);
        return settings.allow ? label : undefined;
      },
    },
    lm: { selectChatModels: vi.fn(async () => settings.pick ? [model] : []) },
    LanguageModelChatMessage: { User: (message: string) => message },
  };
  const source = { uri: "sample", path: "handle.cpp", language: "cpp", version: 1, read: () => text, offset: count ? 8 : text.indexOf("if (!p.valid") };
  const session = new ReadingSession(() => createReadingDocument(engine, path, text, "cpp"), event => {
    if (event.type === "readingSnapshot") event.ai = ctrl.attach(event);
    if (event.type === "readingState" && event.busy) ctrl.detach();
    hostEvent(event);
  }, true);
  const ctrl: CopilotSummaries = new CopilotSummaries(api as unknown as typeof vscode, session, event => {
    hostEvent(event);
    if (event.type === "readingAi") run.states.push(event.ai);
  });
  dispose.push(() => { ctrl.dispose(); session.dispose(); });
  session.resume(source);
  await wait(() => session.status().snapshot);
  const snapshot = session.status().snapshot!;
  const params = { ...stampOf(snapshot), viewKey: snapshot.viewKey };
  const send = (action: AiAction) => ctrl.action({ ...params, action });
  const settle = async (action: AiAction) => {
    expect(send(action)).toBe(true);
    await wait(() => ctrl.status()?.phase !== "running");
    return ctrl.status()!;
  };
  return { session, ctrl, run, settings, api, send, settle, params, source, doc, clipboard, model };
}

function taskId(task: string) {
  const id = /"taskId":"([^"]+)"/.exec(task)?.[1];
  expect(id).toBeTruthy();
  return id;
}

describe("global confirmation preference", () => {
  it("requires an explicit native approval and ignores workspace overrides", async () => {
    const f = await setup();
    expect(f.ctrl.status()?.skipConfirmation).toBe(false);
    f.settings.allow = false;
    await f.settle("confirmation");
    expect(f.settings.skip).toBeUndefined();
    await f.settle("generate");
    expect(f.run.count).toEqual([]);
    expect(f.run.approvals).toHaveLength(2);
    expect(f.ctrl.action({ ...f.params, viewKey: "stale", action: "confirmation" })).toBe(false);
  });

  it.each([true, false])("asks before every generation by default, ignoring the legacy setting %s", async legacy => {
    const f = await setup();
    f.settings.legacy = legacy;
    f.ctrl.confirmationChanged();
    await f.settle("generate");
    await f.settle("regenerate");
    expect(f.ctrl.status()?.skipConfirmation).toBe(false);
    expect(f.run.approvals).toHaveLength(2);
    expect(f.run.requests).toHaveLength(2);
    f.settings.allow = false;
    await f.settle("regenerate");
    expect(f.run.approvals).toHaveLength(3);
    expect(f.run.requests).toHaveLength(2);
  });

  it("skips only model previews for generation, retry, continuation and regeneration, preserving state when restored", async () => {
    const f = await setup(71);
    const changed = await f.settle("confirmation");
    expect(changed.skipConfirmation).toBe(true);
    expect(f.settings.skip).toBe(true);
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
    expect(f.run.requests).toEqual([]);
    f.settings.failAt = 2;
    expect((await f.settle("generate")).failed).toBe(16);
    expect((await f.settle("retry")).failed).toBe(0);
    expect((await f.settle("continue")).items).toHaveLength(72);
    const done = await f.settle("regenerate");
    expect(f.run.approvals).toHaveLength(1);
    expect(f.run.requests.length).toBeGreaterThan(4);
    const restored = await f.settle("confirmation");
    expect(restored.skipConfirmation).toBe(false);
    expect(restored.items).toEqual(done.items);
    expect(restored.authorized).toBe(true);
    await f.settle("continue");
    expect(f.run.approvals).toHaveLength(3);
  });

  it("still protects clipboard operations, trust and excluded files, with no model calls", async () => {
    const f = await setup();
    await f.settle("confirmation");
    f.settings.allow = false;
    await f.settle("copy");
    expect(f.run.approvals).toHaveLength(2);
    expect(f.clipboard.writeText).not.toHaveBeenCalled();
    f.settings.excluded = ["cpp/**"];
    await f.settle("generate");
    expect(f.run.requests).toEqual([]);
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
    f.api.workspace.isTrusted = false;
    expect(f.send("generate")).toBe(false);
    expect(f.send("confirmation")).toBe(false);
  });

  it("stops unconfirmed batches when the setting is restored during a request", async () => {
    const f = await setup(35);
    f.settings.skip = true;
    f.ctrl.confirmationChanged();
    let resume!: () => void;
    f.settings.delayed = new Promise<void>(resolve => { resume = resolve; });
    f.send("generate");
    await wait(() => f.run.requests.length === 1);
    f.settings.skip = false;
    f.ctrl.confirmationChanged();
    resume();
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(f.ctrl.status()).toMatchObject({ skipConfirmation: false, items: [], phase: "idle" });
    expect(f.run.requests).toHaveLength(1);
    expect(f.run.approvals).toEqual([]);
  });
});

describe("user-controlled AI tasks", () => {
  it("round-trips an entire 71-target task without model access or enabling model requests", async () => {
    const f = await setup(71, "off");
    await f.settle("paste");
    expect(f.clipboard.readText).not.toHaveBeenCalled();
    f.settings.allow = false;
    await f.settle("copy");
    expect(f.clipboard.writeText).not.toHaveBeenCalled();
    f.settings.allow = true;
    const exported = await f.settle("copy");
    expect(exported).toMatchObject({ pending: 71, transfer: true, waiting: true, authorized: false });
    const task = f.clipboard.value;
    expect(task).toContain('"target":"t70"');
    expect(task).not.toContain(root);
    expect(f.run.approvals.at(-1)).toContain(task);
    f.clipboard.value = JSON.stringify({ taskId: taskId(task),
      items: Array.from({ length: 71 }, (_, i) => ({ target: "t" + i, brief: "执行步骤" + i })) });
    const imported = await f.settle("paste");
    expect(imported.items).toHaveLength(71);
    expect(imported).toMatchObject({ waiting: false, pending: 0, mode: "off" });
    expect(f.send("hide")).toBe(true);
    expect(f.send("show")).toBe(true);
    await wait(() => f.ctrl.status()?.items.length === 71);
    await f.settle("paste");
    expect(f.clipboard.readText).toHaveBeenCalledTimes(1);
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
    expect(f.run.requests).toEqual([]);
  });

  it("preserves previous items, rejects stale IDs, malformed or duplicate targets, and only exports missing rows", async () => {
    const f = await setup();
    await f.settle("copy");
    const old = taskId(f.clipboard.value);
    await f.settle("copy");
    const id = taskId(f.clipboard.value);
    const item = { target: "t0", brief: "校验参数" };
    for (const reply of [{ taskId: old, items: [item] }, { taskId: id, items: [item, item] },
      { taskId: id, items: [{ ...item, brief: "<script>bad</script>" }] }, { taskId: id, items: [] }]) {
      f.clipboard.value = JSON.stringify(reply);
      expect(await f.settle("paste")).toMatchObject({ waiting: true, items: [] });
    }
    f.clipboard.value = JSON.stringify({ taskId: id, items: [item], function: { brief: "处理报文", usage: "收到报文时调用" } });
    const a = await f.settle("paste");
    expect(a.items).toHaveLength(2);
    expect(a.items.at(-1)?.detail).toContain("收到报文时调用");
    expect(a.pending).toBe(4);
    await f.settle("copy");
    expect(f.clipboard.value).not.toContain('"target":"t0"');
    expect(f.clipboard.value).toContain('"target":"t1"');
    f.clipboard.value = JSON.stringify({ taskId: taskId(f.clipboard.value), items: [{ ...item, target: "t1" }] });
    expect((await f.settle("paste")).items).toHaveLength(3);
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
  });

  it("copies just the failed batch, keeps successful rows and leaves pending targets untouched", async () => {
    const f = await setup(35);
    f.settings.failAt = 2;
    await f.settle("generate");
    await f.settle("copyFailed");
    const task = f.clipboard.value;
    expect(task).not.toMatch(/"t15"|"t32"/);
    expect(task).toContain('"t31"');
    f.clipboard.value = JSON.stringify({ taskId: taskId(task),
      items: Array.from({ length: 16 }, (_, i) => ({ target: "t" + (i + 16), brief: "补齐步骤" })) });
    const fixed = await f.settle("paste");
    expect(fixed.items).toHaveLength(32);
    expect(fixed).toMatchObject({ failed: 0, pending: 3 });
    expect(fixed.items[0]?.origin).toContain("copilot");
    expect(fixed.items.at(-1)?.origin).toBe("手动导入");
    expect(f.run.requests).toHaveLength(2);
  });

  it("lists local and clipboard shortcuts alongside models registered by other VS Code providers", async () => {
    const f = await setup();
    f.model.vendor = "fixture-gateway";
    const ai = await f.settle("model");
    expect(f.api.lm.selectChatModels).toHaveBeenCalledWith();
    expect(f.api.window.showQuickPick.mock.calls[0]?.[0].map(c => c.label)).toEqual(["本地模型…", "复制 AI 任务", "Simulated Copilot"]);
    expect(ai.model).toContain("fixture-gateway");
    expect(f.run.approvals[0]).toContain("fixture-gateway");
  });

  it("rejects copy and import when untrusted, and invalidates task data after clearing", async () => {
    const restricted = await setup(0, "off", false);
    for (const action of ["copy", "paste", "local", "file"] as const) expect(restricted.send(action)).toBe(false);
    const f = await setup();
    await f.settle("copy");
    f.send("clear");
    await f.settle("paste");
    expect(f.clipboard.readText).not.toHaveBeenCalled();
    expect(f.ctrl.status()?.message).toContain("请先");
  });

  it("does not write a task after the document changes during the preview", async () => {
    const f = await setup(2);
    f.api.window.showWarningMessage = async (_title, _options, ok) => { f.doc.version++; return ok; };
    await f.settle("copy");
    expect(f.clipboard.writeText).not.toHaveBeenCalled();
    expect(f.ctrl.status()?.waiting).not.toBe(true);
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
  });

  it("keeps a user-cancelled clipboard read private and can resume the same task", async () => {
    const f = await setup(2);
    await f.settle("copy");
    f.settings.allow = false;
    await f.settle("paste");
    expect(f.clipboard.readText).not.toHaveBeenCalled();
    f.settings.allow = true;
    f.clipboard.value = JSON.stringify({ taskId: taskId(f.clipboard.value), items: [{ target: "t0", brief: "手动说明" }] });
    const state = await f.settle("paste");
    expect(state.items).toHaveLength(1);
    expect(state.pending).toBe(1);
  });
});

async function loopback(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  dispose.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  return address.port;
}

describe("loopback model services", () => {
  it("uses the selected loopback service for both the batches and the final guide", async () => {
    const scopes: string[] = [];
    const port = await loopback(async (req, res) => {
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({ data: [{ id: "sample" }] }));
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const data = payloadOf(JSON.parse(raw).messages[0].content);
      scopes.push(data.scope);
      const reply = data.scope === "overview" ? { function: { brief: "本机汇总", usage: "检查输入", steps: "校验后处理" } }
        : { items: data.targets.map((row: { target: string }) => ({ target: row.target, brief: "处理输入" })) };
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
    const f = await setup(22);
    f.api.window.showInputBox.mockResolvedValue(String(port));
    const result = await f.settle("local");
    expect(scopes).toEqual(["fragments", "fragments", "overview"]);
    expect(result).toMatchObject({ total: 22, pending: 0, failed: 0, phase: "done" });
    expect(result.items.at(-1)).toMatchObject({ nodeId: "n1", brief: "本机汇总" });
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
    expect(f.run.approvals).toHaveLength(1);
  });

  it("selects a local chat model with no Copilot, confirms before POST, and does not follow redirects", async () => {
    const requests: string[] = [];
    let redirect = false;
    const port = await loopback(async (req, res) => {
      requests.push(req.method + " " + req.url);
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({ data: [{ id: "embed-text" }, { id: "chat" }] }));
        return;
      }
      if (redirect) { res.writeHead(307, { Location: "/other" }); res.end(); return; }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      const items = [{ target: "t0", brief: payload.model === "chat" && payload.messages[0].content.includes("p.valid") ?
        "检查报文" : "错误" }];
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
    });
    const f = await setup();
    f.api.window.showInputBox.mockResolvedValue(String(port));
    f.settings.allow = false;
    await f.settle("local");
    expect(requests).toEqual(["GET /v1/models"]);
    f.settings.allow = true;
    const result = await f.settle("local");
    expect(result).toMatchObject({ failed: 4, pending: 0, total: 5 });
    expect(f.run.approvals.at(-1)).toContain("127.0.0.1:" + port);
    expect(result.items[0]?.brief).toBe("检查报文");
    expect(result.model).toContain("chat");
    expect(requests.at(-1)).toBe("POST /v1/chat/completions");
    redirect = true;
    const previous = (await f.settle("regenerate")).items;
    expect(previous).toEqual(result.items);
    expect(requests).not.toContain("POST /other");
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
    expect(f.run.requests).toEqual([]);
  });

  it("uses Ollama native JSON, skips cloud entries and cancels a pending request", async () => {
    const requests: string[] = [];
    let body = "";
    const port = await loopback(async (req, res) => {
      requests.push(req.method + " " + req.url);
      if (req.url === "/api/tags") {
        res.end(JSON.stringify({ models: [{ name: "chat:latest" }, { name: "gpt:cloud" }, { name: "alias", remote_host: "cloud" }] }));
        return;
      }
      if (requests.length === 3) return;
      for await (const chunk of req) body += chunk;
      res.end(JSON.stringify({ message: { content: '{"items":[]}' } }));
    });
    const cancel = new Cancellation();
    const token = cancel.token as unknown as vscode.CancellationToken;
    const models = await localModels({ service: "Ollama", port }, token);
    expect(models.map(m => m.id)).toEqual(["chat:latest"]);
    expect(await queryLocal(models[0]!, "example", token)).toBe('{"items":[]}');
    expect(JSON.parse(body)).toMatchObject({ model: "chat:latest", format: "json", stream: false });
    expect(requests).toEqual(["GET /api/tags", "POST /api/chat"]);
    const pending = queryLocal(models[0]!, "example", token);
    await wait(() => requests.length === 3);
    cancel.cancel();
    await expect(pending).rejects.toThrow("local");
  });
});

describe("manual Copilot session", () => {
  it("rejects arbitrary source, forged scopes, restricted projects and stale views", async () => {
    const f = await setup(0, "manual", false);
    const req = { kind: "request", id: 1, method: "readingAi", params: { ...f.params, action: "generate" } };
    expect(parseToHost(req).ok).toBe(true);
    for (const extra of [{ code: "secret" }, { model: "other" }, { action: "upload" }, { root }, { skipConfirmation: true }]) {
      expect(parseToHost({ ...req, params: { ...req.params, ...extra } }).ok).toBe(false);
    }
    expect(f.ctrl.status()?.phase).toBe("unavailable");
    expect(f.send("generate")).toBe(false);
    expect(f.ctrl.action({ ...f.params, viewKey: "foreign", action: "generate" })).toBe(false);
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
  });

  it("only enables manual mode on the first click and never counts code before approval", async () => {
    const f = await setup(0, "off");
    expect((await f.settle("generate")).mode).toBe("manual");
    expect(f.api.lm.selectChatModels).not.toHaveBeenCalled();
    f.settings.allow = false;
    await f.settle("generate");
    expect(f.run.approvals).toHaveLength(1);
    expect(f.run.count).toEqual([]);
    expect(f.run.requests).toEqual([]);
    expect(f.ctrl.status()?.authorized).toBe(false);
  });

  it("uses identical screened fragments for preview, token counts and requests, then accepts a streamed reply", async () => {
    const f = await setup();
    const ai = await f.settle("generate");
    expect(ai.phase).toBe("done");
    expect(ai.items).toHaveLength(6);
    expect(ai.items.find(item => item.nodeId === "n1")).toMatchObject({ brief: "校验报文", detail: "返回 · 返回处理结果" });
    expect(f.run.count).toEqual(f.run.requests);
    const prompt = f.run.requests[0]!;
    expect(f.run.approvals[0]).toContain(prompt.slice(prompt.lastIndexOf('\n{\n "scope"')).trim());
    expect(f.run.approvals[0]).toContain("尚未保存");
    expect(prompt).not.toContain(root);
    expect(prompt).not.toContain("ReadPacket");
    expect(prompt).not.toContain("clang-format");
    expect(f.send("hide")).toBe(true);
    expect(f.ctrl.status()?.visible).toBe(false);
    expect(f.send("show")).toBe(true);
    await wait(() => f.ctrl.status()?.items.length === 6);
    expect(f.run.requests).toHaveLength(1);
    expect(f.send("clear")).toBe(true);
    expect(f.ctrl.status()).toMatchObject({ items: [], authorized: true });
    f.send("revoke");
    expect(f.ctrl.status()).toMatchObject({ items: [], authorized: false });
  });

  it("drops the project grant and all visible items when VS Code withdraws model access", async () => {
    const f = await setup();
    await f.settle("generate");
    f.ctrl.accessChanged({ canSendRequest: () => false } as unknown as vscode.LanguageModelAccessInformation);
    expect(f.ctrl.status()).toMatchObject({ authorized: false, phase: "error", items: [] });
    expect(f.send("show")).toBe(false);
  });

  it("summarizes 22 conditional targets in 16 + 6 rows and one guide at the entry", async () => {
    const f = await setup("void run(){\n#ifndef PLATFORM\ninstall();\n#endif\n" + "emit();\n".repeat(20) + "}");
    const final = await f.settle("generate");
    expect(final).toMatchObject({ phase: "done", pending: 0, failed: 0, total: 22 });
    expect(final.items).toHaveLength(23);
    expect(f.run.approvals).toHaveLength(1);
    expect(f.run.approvals[0]).toContain("1 次函数介绍请求");
    expect(f.run.count).toEqual(f.run.requests);
    const inputs = f.run.requests.map(payloadOf);
    expect(inputs.map(i => i.scope)).toEqual(["fragments", "fragments", "overview"]);
    expect(inputs[0].targets).toHaveLength(16);
    expect(inputs[1].targets).toHaveLength(6);
    expect(inputs[2].rows).toHaveLength(22);
    expect(inputs[2].rows[0]).toEqual([2, "preproc", "检查有效性", "#ifndef PLATFORM"]);
    expect(inputs[2].boundaries).toEqual([{ line: 4, directive: "#endif" }]);
    expect(f.run.requests[2]).not.toMatch(/install\(\)|emit\(\)|Simulated Copilot|handle\.cpp/);
    const entry = final.items.find(i => i.nodeId === "n1");
    expect(entry?.detail).toContain("主要流程 · 逐项检查并执行");
    expect(entry?.detail).toContain("条件编译 · 未定义平台宏时执行对应步骤");
    expect(f.run.states.some(s => s.overview === "running" && s.items.length === 22 && s.batch === 3)).toBe(true);
  });

  it("retains a single full request for a short conditional function", async () => {
    const f = await setup("void run(){\n#ifdef FLAG\nwork();\n#else\nfallback();\n#endif\n}");
    await f.settle("generate");
    expect(f.run.requests).toHaveLength(1);
    expect(payloadOf(f.run.requests[0]!)).toMatchObject({ scope: "function",
      boundaries: [{ line: 4, directive: "#else" }, { line: 6, directive: "#endif" }] });
  });

  it("does not synthesize a guide over a graph with unrepresented code", async () => {
    const f = await setup("void run(){\n" + "emit();\n".repeat(20) + "return; hidden(); }");
    const final = await f.settle("generate");
    expect(final.message).toContain("未覆盖");
    expect(f.run.requests.map(payloadOf).map(i => i.scope)).toEqual(["fragments", "fragments"]);
    expect(f.run.requests.join("")).not.toContain("hidden()");
  });

  it("retries only the guide after an invalid summary and keeps verified statements", async () => {
    const f = await setup(22);
    f.settings.guideReply = '{"function":{"brief":"没有细节"}}';
    const first = await f.settle("generate");
    expect(first).toMatchObject({ phase: "error", overview: "retry", failed: 0, pending: 0 });
    expect(first.items).toHaveLength(22);
    expect(f.run.requests).toHaveLength(3);
    f.settings.guideReply = undefined;
    const final = await f.settle("retry");
    expect(final.phase).toBe("done");
    expect(final.items).toEqual(expect.arrayContaining(first.items));
    expect(final.items).toHaveLength(23);
    expect(f.run.requests).toHaveLength(4);
    expect(f.run.requests[2]).toBe(f.run.requests[3]);
    expect(f.run.approvals.at(-1)).toContain("仅重试函数介绍");
  });

  it("does not repeat the source after a provider omits the entry of a short function", async () => {
    const f = await setup(2);
    f.settings.reply = JSON.stringify({ items: [{ target: "t0", brief: "准备" }, { target: "t1", brief: "处理" }] });
    expect(await f.settle("generate")).toMatchObject({ overview: "retry", failed: 0, total: 2 });
    expect((await f.settle("retry")).items).toHaveLength(3);
    expect(f.run.requests.map(payloadOf).map(p => p.scope)).toEqual(["function", "overview"]);
  });

  it("keeps the completed batches if token counting fails on the final request", async () => {
    const f = await setup(22);
    f.model.countTokens = async input => payloadOf(input).scope === "overview" ? 99999 : 100;
    const result = await f.settle("generate");
    expect(result.overview).toBe("retry");
    expect(result.items).toHaveLength(22);
    expect(f.run.requests).toHaveLength(2);
    f.model.countTokens = async () => 100;
    expect((await f.settle("retry")).items).toHaveLength(23);
    expect(f.run.requests).toHaveLength(3);
  });

  it("resumes at the first unprocessed row after cancellation between batches", async () => {
    const f = await setup(22);
    let release = () => {};
    const hold = new Promise<void>(resolve => { release = resolve; });
    const send = f.model.sendRequest;
    f.model.sendRequest = async inputs => {
      if (f.run.requests.length === 1) f.settings.delayed = hold;
      return send(inputs);
    };
    expect(f.send("generate")).toBe(true);
    await wait(() => f.run.requests.length === 2);
    expect(f.send("cancel")).toBe(true);
    release();
    expect(f.ctrl.status()?.items).toHaveLength(16);
    expect(f.ctrl.status()?.pending).toBe(6);
    expect((await f.settle("continue")).items).toHaveLength(23);
    expect(payloadOf(f.run.requests[2]!).targets[0].target).toBe("t16");
  });

  it("can cancel synthesis without losing rows or accepting its late response", async () => {
    const f = await setup(22);
    let finish = () => {};
    f.settings.guideDelay = new Promise<void>(resolve => { finish = resolve; });
    expect(f.send("generate")).toBe(true);
    await wait(() => f.run.requests.length === 3);
    expect(f.send("cancel")).toBe(true);
    finish();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.ctrl.status()?.overview).toBe("retry");
    expect(f.ctrl.status()?.items).toHaveLength(22);
    expect((await f.settle("retry")).items).toHaveLength(23);
    expect(f.run.requests).toHaveLength(4);
  });

  it("requires explicit whole-function scope across sections and restores the guide at the entry", async () => {
    const f = await setup(130);
    expect(f.session.status().snapshot?.page?.count).toBe(2);
    f.settings.allow = false;
    await f.settle("whole");
    expect(f.run.requests).toHaveLength(0);
    f.settings.allow = true;
    expect(await f.settle("whole")).toMatchObject({ allPages: true, total: 130, pending: 66 });
    expect(f.run.approvals[1]).toContain("所有分段");
    await f.settle("continue");
    const state = await f.settle("continue");
    expect(state).toMatchObject({ phase: "done", total: 130, pending: 0, failed: 0 });
    expect(state.items).toHaveLength(100);
    expect(state.items.find(i => i.nodeId === "n1")?.brief).toBe("汇总任务");
    expect(payloadOf(f.run.requests.at(-1)!).rows).toHaveLength(130);
    const open = (index: number) => f.session.page({ ...stampOf(f.session.status().snapshot!), index });
    expect(open(1)).toBe(true);
    await wait(() => f.ctrl.status()?.items.length === 31);
    expect(f.ctrl.status()?.guide?.brief).toBe("汇总任务");
    expect(open(0)).toBe(true);
    await wait(() => f.ctrl.status()?.items.some(i => i.nodeId === "n1" && i.brief === "汇总任务"));
    expect(f.run.requests).toHaveLength(10);
  });

  it("continues only pending targets across the four-batch limit", async () => {
    const f = await setup(65);
    expect(await f.settle("generate")).toMatchObject({ phase: "done", pending: 1, total: 65, failed: 0 });
    expect(f.run.requests).toHaveLength(4);
    const full = await f.settle("continue");
    expect(full.items).toHaveLength(66);
    expect(full.pending).toBe(0);
    expect(f.run.requests[4]).toContain('"t64"');
    expect(f.run.requests[4]).not.toContain('"t63"');
    expect(f.run.requests).toHaveLength(6);
    expect(payloadOf(f.run.requests[5]!).rows).toHaveLength(65);
    expect(f.run.approvals[0]).not.toContain("函数介绍请求");
    expect(f.run.approvals[1]).toContain("1 次函数介绍请求");
    expect(f.run.approvals).toHaveLength(2);
  });

  it("preserves successes, redacts errors and retries only failed targets", async () => {
    const f = await setup(35);
    f.settings.failAt = 2;
    const state = await f.settle("generate");
    expect(state).toMatchObject({ phase: "error", failed: 16, pending: 3 });
    expect(state.items).toHaveLength(16);
    expect(state.message).not.toContain("sensitive-diagnostic");
    expect((await f.settle("retry")).items).toHaveLength(32);
    expect(f.run.requests[1]).toEqual(f.run.requests[2]);
    expect((await f.settle("continue")).items).toHaveLength(36);
  });

  it("retains seven safe rows, redacts the error and sends only the bad row on explicit retry", async () => {
    const f = await setup(8);
    f.settings.reply = JSON.stringify({ items: Array.from({ length: 8 }, (_, i) => ({
      target: "t" + i, brief: "第" + i + "步", detail: i === 3 ? "command:private-marker" : "std::unordered_set<std::string>",
    })) });
    const state = await f.settle("generate");
    expect(state).toMatchObject({ phase: "error", failed: 1, pending: 0, total: 8 });
    expect(state.message).toContain("L5");
    expect(state.message).toContain("受限内容");
    expect(state.items).toHaveLength(7);
    expect(JSON.stringify(f.run.states)).not.toContain("private-marker");
    expect(f.run.requests).toHaveLength(1);
    f.settings.reply = undefined;
    const filled = await f.settle("retry");
    expect(filled).toMatchObject({ phase: "done", failed: 0, pending: 0 });
    expect(filled.items).toHaveLength(9);
    expect(filled.items).toEqual(expect.arrayContaining(state.items));
    expect(f.run.requests).toHaveLength(3);
    const payload = payloadOf(f.run.requests[1]!);
    expect(payload.targets).toEqual([expect.objectContaining({ target: "t3", line: 5 })]);
    expect(payloadOf(f.run.requests[2]!).rows).toHaveLength(8);
  });

  it.each([["", "没有返回文本"], ['{"items":[', "JSON"], ["{}", "items"], ["a".repeat(32769), "过长"]])(
    "reports a distinct response error without retrying, case %#", async (raw, reason) => {
      const f = await setup(8);
      f.settings.reply = raw;
      const state = await f.settle("generate");
      expect(state).toMatchObject({ phase: "error", failed: 8, pending: 0, total: 8, items: [] });
      expect(state.message).toContain(reason);
      expect(f.run.requests).toHaveLength(1);
    },
  );

  it("handles no model, over-budget inputs and broken output without automatic retries", async () => {
    const f = await setup();
    f.settings.pick = false;
    expect(await f.settle("generate")).toMatchObject({ phase: "error", authorized: false });
    f.settings.pick = true;
    f.settings.tokenCount = 8000;
    expect(await f.settle("retry")).toMatchObject({ phase: "error", failed: 5 });
    expect(f.run.requests).toEqual([]);
    f.settings.tokenCount = 100;
    f.settings.malformed = true;
    expect(await f.settle("retry")).toMatchObject({ phase: "error", items: [] });
    expect(f.run.requests).toHaveLength(1);
  });

  it.each(["cancel", "revoke", "edit", "off", "close"])("invalidates outstanding work on %s and leaves navigation independent", async action => {
    const f = await setup();
    let release!: () => void;
    f.settings.delayed = new Promise<void>(resolve => { release = resolve; });
    f.send("generate");
    expect(f.send("generate")).toBe(false);
    await wait(() => f.run.requests.length);
    expect(f.session.status().busy).toBe(false);
    expect(f.session.walk({ ...f.params, action: { type: "next" } })).toBe(true);
    const step = f.session.status().snapshot?.walk;
    expect(step?.nodeId).toBe("n1");
    if (action === "edit") f.session.move({ ...f.source, version: 2 }, "edit");
    else if (action === "off") { f.settings.mode = "off"; f.ctrl.reset(); }
    else if (action === "close") f.ctrl.dispose();
    else f.send(action as AiAction);
    release();
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(f.ctrl.status()?.items.length ?? 0).toBe(0);
    if (action !== "edit") expect(f.session.status().snapshot?.walk).toEqual(step);
  });
});
