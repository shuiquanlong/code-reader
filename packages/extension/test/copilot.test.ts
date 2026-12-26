import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { AiCache } from "../src/reading/aiCache";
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
import { ReadingTasks } from "../src/reading/readingTasks";
import { ModuleAccess } from "../src/reading/moduleAccess";
import type { ClassSource } from "../src/reading/classBriefing";
import type { ContextBundle } from "../src/reading/briefings";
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
async function setup(count: number | string = 0, mode = "manual", trusted = true, context?: () => Promise<ContextBundle>,
  classes?: (key: string, id?: string) => Promise<ClassSource>, cache?: AiCache) {
  const text = typeof count === "string" ? count : count ? "void f() {\n" + "emit();\n".repeat(count) + "}" : sample;
  const doc = { uri: { fsPath: path, scheme: "file", toString: () => "sample" }, version: 1, isDirty: true, languageId: "cpp" };
  const run: Run = { count: [], requests: [], approvals: [], states: [] };
  const settings = { timeout: 0, mode, allow: true, pick: true, failAt: 0, malformed: false, reply: undefined as string | undefined, limit: 4096, tokenCount: 120,
    delayed: Promise.resolve(), guideDelay: Promise.resolve(), guideReply: undefined as string | undefined,
    repair: undefined as boolean | undefined, skip: undefined as boolean | undefined, legacy: true, excluded: [] as string[] };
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
      const reply = settings.reply ?? JSON.stringify({ items, function: data.scope === "function" ? { brief: "校验报文", usage: "检查输入", steps: "校验并返回", conditions: data.boundaries ? "按平台选择" : undefined, returns: "返回处理结果" } : undefined });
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
    ProgressLocation: { Notification: 15 },
    CancellationTokenSource: Cancellation, env: { clipboard }, ConfigurationTarget: { Global: 1 },
    workspace: {
      onDidChangeWorkspaceFolders: () => ({ dispose() {} }), onDidChangeConfiguration: () => ({ dispose() {} }),
      isTrusted: trusted, textDocuments: [doc],
      getWorkspaceFolder: () => ({ uri: { scheme: "file", fsPath: root } }),
      getConfiguration: () => ({ get: (key: string) => key === "ai.readingTimeoutMinutes" ? settings.timeout : key === "ai.mode" ? settings.mode : key === "ai.excludeGlobs" ? settings.excluded : false,
        inspect: (key: string) => key === "ai.skipConfirmation" ? { globalValue: settings.skip, workspaceValue: true } :
          key === "ai.autoRepair" ? { globalValue: settings.repair, workspaceValue: false } :
          key === "ai.confirmBeforeSend" ? { globalValue: settings.legacy } : undefined,
        update: async (key: string, value: string | boolean, target: number) => {
          expect(target).toBe(1);
          if (key === "ai.skipConfirmation" && typeof value === "boolean") settings.skip = value;
          if (key === "ai.mode" && typeof value === "string") settings.mode = value;
        } }),
    },
    window: {
      withProgress: (_options: unknown, work: (p: unknown, token: unknown) => Promise<void>) =>
        work({ report() {} }, { onCancellationRequested: () => ({ dispose() {} }) }),
      showErrorMessage: vi.fn(),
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
  const tasks = new ReadingTasks(api as unknown as typeof vscode);
  const state = new Map<string, unknown>();
  const secrets = {} as vscode.SecretStorage;
  const modules = new ModuleAccess(api as unknown as typeof vscode, {
    get: (key: string) => state.get(key),
    update: async (key: string, value: unknown) => { state.set(key, value); },
    keys: () => [...state.keys()],
  } as vscode.Memento, secrets);
  const ctrl: CopilotSummaries = new CopilotSummaries(api as unknown as typeof vscode, session, event => {
    hostEvent(event);
    if (event.type === "readingAi") run.states.push(event.ai);
  }, tasks, context && { context, classes, cache, secrets, modules });
  dispose.push(() => { ctrl.dispose(); session.dispose(); tasks.dispose(); });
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

describe("Current-file guide and background analysis", () => {
  const text = `struct Field {
    // local-only comment
    int id = 123456;
    bool valid() { return check(id); }
    ${Array.from({ length: 13 }, (_, i) => "int get" + i + "() { return id; }").join("\n")}
  };
  class Other { int data; };
  void run() { submit(); }`;
  const open = async (cache: AiCache) => {
    const f = await setup(text, "manual", true, async () => ({ files: [], excerpts: [], valid: async () => true }), undefined, cache);
    f.doc.isDirty = false;
    f.api.window.showQuickPick.mockImplementation(async choices => choices[0]);
    const current = () => f.session.status().snapshot!;
    const act = (action: "moduleAuto" | "visit" | "analyze" | "refreshAnalysis") =>
      f.ctrl.action({ ...stampOf(current()), viewKey: current().viewKey, module: "flow", action });
    return { ...f, current, act };
  };

  it("switches between file, struct and function, without reparsing or accepting stale navigation", async () => {
    const dir = await mkdtemp(resolve(tmpdir(), "guide-"));
    const f = await open(new AiCache(() => dir));
    const type = f.current();
    expect(type.fileGuide?.typeId).toBe("fn-0");
    expect(type.title).toBe("Field");
    expect(f.session.guide({ ...stampOf(type), typeId: "fn-1" })).toBe(false);
    expect(f.session.guide(stampOf(type))).toBe(true);
    expect(f.current().fileGuide?.typeId).toBeUndefined();
    expect(f.session.guide(stampOf(type))).toBe(false);
    f.session.move({ ...f.source, offset: text.indexOf("int data") }, "cursor");
    await wait(() => f.current().title === "Other");
    f.session.move({ ...f.source, offset: text.indexOf("check(id)") }, "cursor");
    await wait(() => f.current().diagram);
    expect(f.current().fileGuide).toBeUndefined();
    expect(f.session.status().parses).toBe(1);
    expect(f.run.requests).toHaveLength(0);
  });

  it("joins automatic visits, saves batches in the background and reuses only matching rows", async () => {
    const dir = await mkdtemp(resolve(tmpdir(), "guide-"));
    const cache = new AiCache(() => dir);
    const f = await open(cache);
    let finish!: () => void;
    f.settings.delayed = new Promise<void>(resolve => { finish = resolve; });
    f.act("visit");
    expect(f.run.requests).toHaveLength(0);
    f.act("moduleAuto");
    await wait(() => f.ctrl.status()?.moduleAuto);
    f.act("visit");
    await wait(() => f.run.requests.length);
    expect(f.ctrl.status()?.functionJob?.kind).toBe("guide");
    expect(f.ctrl.status()?.functionJob?.timeoutMinutes).toBe(0);
    expect(f.run.requests[0]).not.toMatch(/local-only|123456|handle.cpp|Other|submit|return check/);
    expect(f.session.guide(stampOf(f.current()))).toBe(true);
    f.act("visit");
    await wait(() => f.ctrl.status()?.functionJob);
    f.ctrl.detach();
    finish();
    await wait(() => f.run.requests.length === 3);
    const targets = f.run.requests.flatMap(r => payloadOf(r).targets.map((t: { target: string }) => t.target));
    expect(targets.length).toBe(f.current().symbols.length);
    expect(new Set(targets).size).toBe(targets.length);
    expect(f.run.approvals).toHaveLength(1);
    const next = await open(cache);
    await wait(() => next.ctrl.status()?.localResult);
    expect(next.ctrl.status()?.fileNotes).toHaveLength(16);
    expect(next.ctrl.status()?.pending).toBe(0);
    next.act("analyze");
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(next.run.requests).toHaveLength(0);
    next.settings.failAt = 2;
    next.act("refreshAnalysis");
    await wait(() => next.ctrl.status()?.phase === "error");
    expect(next.ctrl.status()?.fileNotes).toHaveLength(16);
    const again = await open(cache);
    await wait(() => again.ctrl.status()?.localResult);
    expect(again.ctrl.status()?.fileNotes).toHaveLength(16);
  });

  it("keeps previous batches, then requests just the missing targets", async () => {
    const dir = await mkdtemp(resolve(tmpdir(), "guide-"));
    const cache = new AiCache(() => dir);
    const f = await open(cache);
    f.settings.failAt = 2;
    f.act("analyze");
    await wait(() => f.ctrl.status()?.phase === "error");
    expect(f.ctrl.status()?.fileNotes).toHaveLength(12);
    const next = await open(cache);
    next.act("analyze");
    await wait(() => next.ctrl.status()?.phase === "done");
    expect(next.run.requests.map(r => payloadOf(r).targets.length)).toEqual([4]);
    expect(next.session.guide(stampOf(next.current()))).toBe(true);
    next.act("analyze");
    await wait(() => next.ctrl.status()?.phase === "done");
    expect(next.run.requests.map(r => payloadOf(r).targets.length)).toEqual([4, 3]);
  });
});

describe("automatic continuation for long functions", () => {
  async function longFunction(count = 130, cache?: AiCache, rowsReply?: (input: string) => string | undefined) {
    const f = await setup(count, "manual", true, async () => ({ files: [], excerpts: [], valid: async () => true }), undefined, cache);
    f.doc.isDirty = false;
    f.api.window.showQuickPick.mockImplementation(async choices => choices[0]);
    const act = (action: "moduleAuto" | "visit" | "analyze" | "refreshAnalysis") =>
      f.ctrl.action({ ...f.params, module: "flow", action });
    const send = f.model.sendRequest;
    f.model.sendRequest = async input => {
      f.settings.reply = payloadOf(input[0]!).scope === "outline"
        ? JSON.stringify({ nodes: [{ id: "one", target: "t0", title: "开始处理" }], edges: [] }) : rowsReply?.(input[0]!);
      return send(input);
    };
    const enable = async () => {
      act("moduleAuto");
      await wait(() => f.ctrl.status()?.moduleAuto);
      act("visit");
    };
    const rows = () => f.run.requests.map(payloadOf).filter(p => p.scope === "fragments")
      .flatMap(p => p.targets.map((t: { target: string }) => t.target));
    return { ...f, act, enable, rows };
  }

  it("still generates and restores an outline when one of nine rows fails validation, then fills only the gap", async () => {
    const dir = await mkdtemp(resolve(tmpdir(), "reader-partial-outline-"));
    const cache = new AiCache(() => dir);
    const f = await longFunction(9, cache, input => {
      const data = payloadOf(input);
      return JSON.stringify({ items: data.targets.map(({ target }: { target: string }) => ({
        target, brief: "处理数据", detail: target === "t8" ? "command:private-marker" : "value.get<uint64_t>()",
      })), function: data.scope === "function" ? { brief: "发送消息", usage: "处理输入", steps: "依次发送", returns: "无" } : undefined });
    });
    await f.enable();
    await wait(() => f.run.requests.length && !f.ctrl.status()?.functionJob);
    expect(f.ctrl.status()).toMatchObject({ phase: "error", total: 9, failed: 1, pending: 0 });
    expect(f.ctrl.status()?.outline?.nodes[0]?.title).toBe("开始处理");
    expect(f.run.requests.map(input => payloadOf(input).scope)).toEqual(["function", "fragments", "outline"]);
    expect(f.run.requests[1]).toContain("without angle brackets");
    expect(f.run.approvals).toHaveLength(1);
    expect(JSON.stringify([f.run.requests, f.run.states])).not.toContain("private-marker");
    const next = await longFunction(9, cache);
    await wait(() => next.ctrl.status()?.localResult);
    expect(next.ctrl.status()?.outline?.nodes[0]?.title).toBe("开始处理");
    expect(next.ctrl.status()?.pending).toBe(1);
    next.act("analyze");
    await wait(() => next.run.requests.length && !next.ctrl.status()?.functionJob);
    expect(next.run.requests.map(input => payloadOf(input).scope)).not.toContain("outline");
    expect(next.rows()).toEqual(["t8"]);
    expect(next.ctrl.status()).toMatchObject({ phase: "done", failed: 0, pending: 0, total: 9 });
    expect(next.ctrl.status()?.outline?.nodes[0]?.title).toBe("开始处理");
  });

  it("runs past four batches through the guide and outline without another preview", async () => {
    const f = await longFunction();
    await f.enable();
    f.act("visit");
    await wait(() => !!f.ctrl.status()?.outline && !f.ctrl.status()?.functionJob);
    expect(f.ctrl.status()).toMatchObject({ phase: "done", pending: 0, failed: 0, allPages: true });
    expect(f.rows()).toEqual(Array.from({ length: 130 }, (_, n) => "t" + n));
    expect(f.run.requests.slice(-2).map(input => payloadOf(input).scope)).toEqual(["overview", "outline"]);
    expect(f.run.states.some(s => s.batch === 5 && s.batches === 11)).toBe(true);
    expect(f.run.states.some(s => s.message?.includes("继续生成"))).toBe(false);
    expect(f.run.approvals).toHaveLength(1);
    f.act("refreshAnalysis");
    await wait(() => f.run.requests.length === 22 && !f.ctrl.status()?.functionJob);
    expect(f.ctrl.status()?.pending).toBe(0);
    expect(f.run.approvals).toHaveLength(2);
  });

  it("restores a completed function larger than the per-page wire limit without sending rows again", async () => {
    const folder = await mkdtemp(resolve(tmpdir(), "reader-long-"));
    const cache = new AiCache(() => folder);
    const first = await longFunction(1201, cache);
    await first.enable();
    await wait(() => first.run.requests.length > 0 && !first.ctrl.status()?.functionJob);
    expect(first.ctrl.status()).toMatchObject({ pending: 0, failed: 0, total: 1201 });
    first.ctrl.dispose();
    const second = await longFunction(1201, cache);
    await wait(() => second.ctrl.status()?.localResult);
    expect(second.ctrl.status()).toMatchObject({ total: 1201, pending: 0, failed: 0, allPages: true });
    expect(second.ctrl.status()?.items.length).toBeLessThan(1200);
    expect(second.run.requests).toHaveLength(0);
  });

  it("continues if automatic analysis is enabled during the first manual batch", async () => {
    const f = await longFunction();
    let release!: () => void;
    f.settings.delayed = new Promise<void>(resolve => { release = resolve; });
    f.act("analyze");
    await wait(() => f.run.requests.length === 1);
    await f.enable();
    release();
    await wait(() => !!f.ctrl.status()?.outline && !f.ctrl.status()?.functionJob);
    expect(f.ctrl.status()).toMatchObject({ phase: "done", pending: 0, failed: 0 });
    expect(f.rows()).toEqual(Array.from({ length: 130 }, (_, n) => "t" + n));
    expect(f.run.requests).toHaveLength(11);
    expect(f.run.approvals).toHaveLength(2);
  });

  it("fills both failed and untouched rows after an interrupted manual run", async () => {
    const f = await longFunction();
    f.settings.failAt = 3;
    expect(await f.settle("whole")).toMatchObject({ failed: 16, pending: 82 });
    f.run.requests.length = 0;
    f.settings.failAt = 0;
    await f.enable();
    await wait(() => !!f.ctrl.status()?.outline && !f.ctrl.status()?.functionJob);
    expect(f.rows()).toEqual(Array.from({ length: 98 }, (_, n) => "t" + (n + 32)));
    expect(f.ctrl.status()).toMatchObject({ phase: "done", pending: 0, failed: 0 });
  });

  it("stops on provider failure, allowing an explicit retry to finish the remainder", async () => {
    const f = await longFunction();
    f.settings.failAt = 5;
    await f.enable();
    await wait(() => f.ctrl.status()?.phase === "error");
    expect(f.run.requests).toHaveLength(5);
    expect(f.ctrl.status()).toMatchObject({ failed: 16, pending: 50 });
    f.act("analyze");
    await wait(() => !!f.ctrl.status()?.outline && !f.ctrl.status()?.functionJob);
    expect(f.run.requests).toHaveLength(12);
    expect(f.ctrl.status()).toMatchObject({ pending: 0, failed: 0 });
  });

  it("does not start a sixth batch after disabling automatic analysis", async () => {
    const f = await longFunction();
    let unblock!: () => void;
    const send = f.model.sendRequest;
    f.model.sendRequest = async input => {
      if (f.run.requests.length === 4) f.settings.delayed = new Promise<void>(resolve => { unblock = resolve; });
      return send(input);
    };
    await f.enable();
    await wait(() => f.run.requests.length === 5);
    f.act("moduleAuto");
    await wait(() => !f.ctrl.status()?.moduleAuto && !f.ctrl.status()?.functionJob);
    unblock();
    f.act("visit");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(f.run.requests).toHaveLength(5);
    expect(f.ctrl.status()?.pending).toBe(66);
  });
});

describe("same-model format correction", () => {
  it("keeps manual VS Code summaries alive until the model finishes, with no automatic resend", async () => {
    const f = await setup(3);
    let release = () => {};
    f.settings.delayed = new Promise<void>(resolve => { release = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      f.send("generate");
      await wait(() => f.run.requests.length === 1);
      await vi.advanceTimersByTimeAsync(31000);
      expect(f.ctrl.status()?.phase).toBe("running");
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(f.ctrl.status()?.phase).toBe("running");
      release();
      await wait(() => f.ctrl.status()?.phase === "done");
      expect(f.run.requests).toHaveLength(1);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("honors an explicit per-request limit without retrying the provider", async () => {
    const f = await setup(3);
    f.settings.timeout = 1;
    let release = () => {};
    f.settings.delayed = new Promise<void>(resolve => { release = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      f.send("generate");
      await wait(() => f.run.requests.length === 1);
      expect(f.ctrl.status()?.functionJob?.timeoutMinutes).toBe(1);
      await vi.advanceTimersByTimeAsync(60_001);
      await wait(() => f.ctrl.status()?.phase === "error");
      expect(f.ctrl.status()?.message).toContain("超时");
      expect(f.run.requests).toHaveLength(1);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("changes models without attaching a previous model's partial guide to the new answer", async () => {
    const f = await setup(22);
    f.settings.repair = false;
    f.settings.guideReply = '{"function":{"brief":"旧模型说明","usage":"旧说明"}}';
    expect((await f.settle("generate")).overview).toBe("retry");
    f.api.lm.selectChatModels.mockResolvedValue([{ ...f.model, id: "second", name: "Second" }]);
    f.settings.guideReply = '{"brief":"新模型说明","usage":"新说明","steps":"步骤"}';
    const result = await f.settle("model");
    expect(result.phase).toBe("done");
    expect(result.items.filter(r => r.nodeId === "n1")).toMatchObject([{ brief: "新模型说明", origin: "copilot · Second" }]);
    expect(f.run.requests.at(-1)).not.toMatch(/旧模型说明|旧说明|Correction request/);
    expect(f.run.requests.map(r => payloadOf(r).scope)).toEqual(["fragments", "fragments", "overview", "overview"]);
  });

  it("cannot use the repair allowance again for a second batch in the same action", async () => {
    const f = await setup(34);
    const send = f.model.sendRequest;
    f.model.sendRequest = async inputs => {
      const { targets } = payloadOf(inputs[0]!);
      f.settings.reply = targets?.length === 16 ? JSON.stringify({
        items: targets.slice(1).map(({ target }: { target: string }) => ({ target, brief: "有效行" })),
      }) : undefined;
      return send(inputs);
    };
    const state = await f.settle("generate");
    expect(state).toMatchObject({ phase: "error", pending: 0, failed: 1 });
    expect(state.items).toHaveLength(33);
    expect(f.run.requests.map(r => payloadOf(r).targets.length)).toEqual([16, 1, 16, 2]);
    expect(f.run.requests.filter(r => r.includes("Correction request."))).toHaveLength(1);
    expect((await f.settle("retry")).items).toHaveLength(35);
    expect(payloadOf(f.run.requests[4]!).targets).toMatchObject([{ target: "t16" }]);
  });

  it("repairs just one row then one guide field, ignores replacement attempts and never resends raw replies", async () => {
    const f = await setup("int run(){\nstart();\ncheck();\nreturn 1;\n}");
    const send = f.model.sendRequest;
    f.model.sendRequest = async inputs => {
      const batch = payloadOf(inputs[0]!);
      if (!f.run.requests.length) {
        f.settings.reply = JSON.stringify({
          items: batch.targets.map((t: { target: string }) => ({ target: t.target, brief: t.target === "t1" ? "command:bad" : "安全步骤" })),
          function: { brief: "原始职责", usage: "保留调用说明", steps: ["invalid"] },
        });
      } else {
        f.settings.reply = JSON.stringify([{ id: "t1", summary: "补写成功" }]);
        f.settings.guideReply = JSON.stringify({ function: { brief: "不允许覆盖", steps: "执行校验并返回" },
          items: [{ target: "t0", brief: "不允许覆盖" }] });
      }
      return send(inputs);
    };
    const state = await f.settle("generate");
    expect(state).toMatchObject({ phase: "done", pending: 0, failed: 0 });
    expect(f.run.approvals[0]).toContain("最多 2 次同模型格式纠错");
    expect(f.run.requests.map(r => payloadOf(r).scope)).toEqual(["function", "fragments", "overview"]);
    expect(payloadOf(f.run.requests[1]!).targets.map((r: { target: string }) => r.target)).toEqual(["t1"]);
    expect(f.run.requests[1]).toContain("Disallowed content");
    expect(f.run.requests[2]).toContain("only these function fields: steps");
    expect(f.run.requests[2]).not.toMatch(/check\(\)|保留调用说明|原始职责/);
    expect(f.run.requests.join("")).not.toContain("command:bad");
    expect(state.items.find(r => r.nodeId === "n1")).toMatchObject({ brief: "原始职责",
      detail: "使用场景 · 保留调用说明\n主要流程 · 执行校验并返回" });
    expect(JSON.stringify(state.items)).not.toContain("不允许覆盖");
    expect(state.items.some(r => r.brief === "补写成功")).toBe(true);
  });

  it("leaves future batches pending when an entire correction fails", async () => {
    const f = await setup(35);
    const send = f.model.sendRequest;
    f.model.sendRequest = async inputs => {
      const { targets } = payloadOf(inputs[0]!);
      f.settings.reply = JSON.stringify({ items: targets.slice(1).map(({ target }: { target: string }) => ({ target, brief: "保留" })) });
      return send(inputs);
    };
    const state = await f.settle("generate");
    expect(f.run.requests.filter(r => r.includes("Correction request."))).toHaveLength(1);
    expect(state.items).toHaveLength(15);
    expect(state).toMatchObject({ failed: 1, pending: 19 });
    expect(payloadOf(f.run.requests.at(-1)!).targets).toHaveLength(1);
  });

  it("tells the model about invalid JSON, then stops on a second failure and offers another manual attempt", async () => {
    const f = await setup(8);
    f.settings.reply = '{"items":[';
    expect(await f.settle("generate")).toMatchObject({ phase: "error", failed: 8, items: [] });
    expect(f.run.requests).toHaveLength(2);
    expect(f.run.requests[1]).toContain("Invalid or truncated JSON");
    f.settings.reply = undefined;
    expect(await f.settle("retry")).toMatchObject({ phase: "done", failed: 0 });
    expect(f.run.requests[2]).toContain("Invalid or truncated JSON");
  });

  it("shows the partial guide, then accepts only the remaining fields on manual retry", async () => {
    const f = await setup(22);
    const send = f.model.sendRequest;
    f.model.sendRequest = async inputs => {
      f.settings.guideReply = f.run.requests.length === 2 ? '{"brief":"原始说明"}' :
        f.run.requests.length === 3 ? '{"usage":"调用说明"}' : '{"steps":"正确流程"}';
      return send(inputs);
    };
    const state = await f.settle("generate");
    expect(f.run.requests).toHaveLength(4);
    expect(state).toMatchObject({ phase: "error", overview: "retry", failed: 0 });
    expect(state.message).toContain("主要流程");
    expect(state.items.find(r => r.nodeId === "n1")?.detail).toContain("调用说明");
    const next = await f.settle("retry");
    expect(next.phase).toBe("done");
    expect(f.run.requests).toHaveLength(5);
    expect(f.run.requests[4]).toContain("only these function fields: steps");
    expect(next.items.find(r => r.nodeId === "n1")?.detail).toContain("正确流程");
  });

  it("honors disabling correction mid-flight and does not retry quota or network errors", async () => {
    const f = await setup(2);
    const send = f.model.sendRequest;
    f.model.sendRequest = async inputs => {
      f.settings.repair = false;
      return send(inputs);
    };
    f.settings.reply = "{}";
    expect((await f.settle("generate")).failed).toBe(2);
    expect(f.run.requests).toHaveLength(1);
    const quota = await setup(2);
    quota.settings.failAt = 1;
    expect((await quota.settle("generate")).message).toContain("额度");
    expect(quota.run.requests).toHaveLength(1);
  });

  it("keeps accepted rows when cancelling a delayed repair and rejects its late answer", async () => {
    const f = await setup(3);
    const send = f.model.sendRequest;
    let release = () => {};
    f.settings.reply = JSON.stringify({ items: [{ target: "t0", brief: "已完成" }] });
    f.model.sendRequest = async inputs => {
      if (f.run.requests.length) {
        f.settings.delayed = new Promise<void>(resolve => { release = resolve; });
        f.settings.reply = undefined;
      }
      return send(inputs);
    };
    f.send("generate");
    await wait(() => f.run.requests.length === 2);
    expect(f.send("cancel")).toBe(true);
    release();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(f.ctrl.status()).toMatchObject({ phase: "error", failed: 2, items: [{ brief: "已完成" }] });
    expect(f.run.requests).toHaveLength(2);
  });
});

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

  it("supports unlimited local generation and distinguishes a server deadline", async () => {
    let respond: (() => void) | undefined;
    const port = await loopback((_req, res) => {
      if (respond) { res.writeHead(504).end(); return; }
      respond = () => res.end(JSON.stringify({ message: { content: "diagram" } }));
    });
    const model = { service: "Ollama", port, id: "example", name: "test", local: true } as const;
    const token = new Cancellation().token as unknown as vscode.CancellationToken;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = queryLocal(model, "example", token, 0);
      await wait(() => !!respond);
      await vi.advanceTimersByTimeAsync(600_000);
      respond!();
      await expect(result).resolves.toBe("diagram");
      await expect(queryLocal(model, "example", token, 0)).rejects.toThrow("serviceTimeout");
    } finally { vi.useRealTimers(); }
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

describe("local AI results", () => {
  const withCache = (cache: AiCache, code: string | number = 0, trusted = true) =>
    setup(code, "manual", trusted, async () => ({ files: [], excerpts: [], valid: async () => true }), undefined, cache);

  it("restores summaries and outlines together without restoring model permissions, then regenerates or clears", async () => {
    const folder = await mkdtemp(resolve(tmpdir(), "reader-results-"));
    const cache = new AiCache(() => folder);
    const first = await withCache(cache);
    const rows = (await first.settle("generate")).items;
    expect(rows.length).toBeGreaterThan(0);
    first.settings.reply = JSON.stringify({ nodes: [{ id: "start", title: "处理报文", target: "t0" }], edges: [] });
    const outline = (await first.settle("outline")).outline;
    expect(outline).toBeDefined();
    first.ctrl.dispose();
    const second = await withCache(cache);
    await wait(() => second.ctrl.status()?.outline && second.ctrl.status()?.items.length);
    expect(second.ctrl.status()).toMatchObject({ authorized: false, localResult: true });
    expect(second.ctrl.status()?.items).toEqual(rows);
    expect(second.ctrl.status()?.outline).toEqual(outline);
    expect(second.run.requests).toHaveLength(0);
    second.settings.failAt = 1;
    expect((await second.settle("regenerate")).items).toEqual(rows);
    expect(second.run.requests).toHaveLength(1);
    const third = await withCache(cache);
    await wait(() => third.ctrl.status()?.localResult);
    expect(third.ctrl.status()?.items).toEqual(rows);
    third.settings.reply = JSON.stringify({ nodes: [{ id: "new", title: "新流程", target: "t0" }], edges: [] });
    expect((await third.settle("outline")).outline?.nodes[0]?.title).toBe("新流程");
    const reloaded = await withCache(cache);
    await wait(() => reloaded.ctrl.status()?.outline?.nodes[0]?.title === "新流程");
    reloaded.send("clear");
    await cache.read(root, "architecture-en.json");
    const cleared = await withCache(cache);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(cleared.ctrl.status()?.items).toHaveLength(0);
    expect(cleared.ctrl.status()?.outline).toBeUndefined();
  });

  it("writes the final guide with all batches after the panel is disposed", async () => {
    const folder = await mkdtemp(resolve(tmpdir(), "reader-background-"));
    const cache = new AiCache(() => folder);
    const f = await withCache(cache, 22);
    const written = vi.spyOn(cache, "write");
    let resume!: () => void;
    f.settings.delayed = new Promise<void>(r => { resume = r; });
    f.send("generate");
    await wait(() => f.run.requests.length === 1);
    f.ctrl.dispose();
    resume();
    await vi.waitFor(() => expect(written).toHaveBeenCalledTimes(1));
    expect(f.run.requests).toHaveLength(3);
    const again = await withCache(cache, 22);
    await wait(() => again.ctrl.status()?.localResult);
    expect(again.ctrl.status()?.items).toHaveLength(23);
    expect(again.run.requests).toHaveLength(0);
  });

  it("retains a full-function summary across page changes and a new session", async () => {
    const folder = await mkdtemp(resolve(tmpdir(), "reader-pages-"));
    const cache = new AiCache(() => folder);
    const first = await withCache(cache, 130);
    await first.settle("whole");
    await first.settle("continue");
    await first.settle("continue");
    first.ctrl.dispose();
    const second = await withCache(cache, 130);
    await wait(() => second.ctrl.status()?.localResult);
    expect(second.ctrl.status()).toMatchObject({ total: 130, pending: 0, allPages: true });
    expect(second.session.page({ ...stampOf(second.session.status().snapshot!), index: 1 })).toBe(true);
    await wait(() => second.ctrl.status()?.localResult && second.ctrl.status()?.guide?.brief === "汇总任务");
    expect(second.run.requests).toHaveLength(0);
  });

  it("rejects stale inputs, changed cache directories and restricted workspaces", async () => {
    const folder = await mkdtemp(resolve(tmpdir(), "reader-results-"));
    const cache = new AiCache(() => folder);
    const first = await withCache(cache, 3);
    await first.settle("generate");
    const changed = await withCache(cache, 4);
    const unsafe = await withCache(cache, 3, false);
    const empty = await withCache(new AiCache(() => resolve(folder, "other")), 3);
    const same = await withCache(cache, 3);
    await wait(() => same.ctrl.status()?.localResult);
    for (const test of [changed, unsafe, empty]) expect(test.ctrl.status()?.items).toHaveLength(0);
  });
});

describe("AI class diagram", () => {
  function fixture() {
    const source: ClassSource = {
      files: ["demo.hpp"], valid: vi.fn(async () => true),
      names: new Map([["reader-id", "io::Reader"], ["packet-id", "io::Packet"]]),
      graph: { partial: false, classKey: "key", nodes: [
        { id: "reader-id", kind: "type", label: "Reader", classKind: "class", hint: "do not transmit",
          members: [
            { id: "m1", kind: "method", line: 1, name: "read", signature: "bool read(Packet &packet)", comment: "do not transmit" },
            { id: "m2", kind: "field", line: 3, name: "size", signature: "int size" },
          ] },
        { id: "packet-id", kind: "type", classKind: "struct", label: "Packet" },
      ], edges: [{ id: "pair-id", from: "reader-id", to: "packet-id", kind: "depends" }] },
    };
    const get = vi.fn(async () => source);
    const start = async (cache?: AiCache) => {
      const f = await setup("struct Demo { int a; };", "manual", true,
        async () => ({ files: [], excerpts: [], valid: async () => true }), get, cache);
      f.ctrl.restoreClasses(source.graph);
      const ask = async (nodeId?: string) => {
        expect(f.ctrl.action({ ...f.params, action: "classes", classKey: "key", nodeId })).toBe(true);
        await wait(() => !f.ctrl.status()?.classJob);
        return f.ctrl.status()!;
      };
      return { ...f, ask };
    };
    return { source, get, start };
  }

  it("restores class and member notes across unrelated index session keys and clears them on disk", async () => {
    const base = await mkdtemp(resolve(tmpdir(), "reader-classes-"));
    const cache = new AiCache(() => base);
    const { start, source } = fixture();
    const first = await start(cache);
    const result = await first.ask();
    first.ctrl.dispose();
    source.graph.classKey = "key2";
    const again = await start(cache);
    again.ctrl.restoreClasses(source.graph);
    await wait(() => again.ctrl.status()?.classGuide?.key === "key2");
    expect(again.ctrl.status()?.classGuide?.rows).toEqual(result.classGuide?.rows);
    expect(again.run.requests).toHaveLength(0);
    const file = again.ctrl["classCache"]!.name;
    again.ctrl.action({ ...again.params, action: "clearClasses", classKey: "key2" });
    expect(await cache.read(root, file)).toBeUndefined();
  });

  it("works outside functions, confirms once and never attaches paths, annotations or UI ids", async () => {
    const f = await fixture().start();
    f.settings.skip = true;
    expect(f.ctrl.status()?.phase).toBe("idle");
    expect(f.session.status().snapshot?.fileGuide).toBeDefined();
    expect(f.send("classes")).toBe(false);
    const result = await f.ask();
    expect(result.classGuide?.rows.map(r => r.nodeId)).toEqual(["overview", "reader-id", "packet-id", "pair-id", "m1", "m2"]);
    expect(result.items).toEqual([]);
    expect(result.classJob).toBeUndefined();
    expect(f.run.approvals).toHaveLength(1);
    expect(f.run.approvals[0]).toContain("demo.hpp");
    expect(f.run.requests).toHaveLength(2);
    expect(f.run.requests.join(" ")).not.toMatch(/do not transmit|demo.hpp|reader-id|packet-id|pair-id/);
    expect(f.run.requests[0]).toContain("io::Reader depends io::Packet");
    expect(f.run.requests[1]).toContain("bool read(Packet &packet)");
    expect(f.ctrl.action({ ...f.params, action: "clearClasses", classKey: "key" })).toBe(true);
    expect(f.ctrl.status()?.classGuide).toBeUndefined();
  });

  it("protects old answers, tolerates reordered rows and recovers only missing members", async () => {
    const f = await fixture().start();
    f.settings.reply = '{"items":[{"target":"t1","brief":"缓存长度"},{"target":"t9","brief":"未知编号"}]}';
    const first = await f.ask("reader-id");
    expect(first.classGuide?.rows).toMatchObject([{ nodeId: "m2", brief: "缓存长度" }]);
    expect(first.classNotice).toContain("1 项");
    f.settings.reply = '{"items":[{"target":"t0","brief":"读取报文","detail":"将结果写入指定报文。"}]}';
    const retry = await f.ask("reader-id");
    expect(payloadOf(f.run.requests[1]!).targets).toHaveLength(1);
    expect(retry.classGuide?.rows).toHaveLength(2);
    expect(retry.classGuide?.rows[1]?.detail).toContain("写入");
    f.settings.reply = '{"items":[{"target":"t0","brief":"<script>unsafe</script>"}]}';
    expect((await f.ask("reader-id")).classGuide).toEqual(retry.classGuide);
    f.ctrl.invalidateContext();
    expect(f.ctrl.status()?.classGuide).toBeUndefined();
  });

  it("keeps class and member notes on disk when the second refresh batch fails or is cancelled", async () => {
    const folder = await mkdtemp(resolve(tmpdir(), "reader-class-refresh-"));
    const cache = new AiCache(() => folder);
    const { start } = fixture();
    const first = await start(cache);
    const original = (await first.ask()).classGuide;
    expect(original?.rows).toHaveLength(6);
    const again = await start(cache);
    again.settings.failAt = 2;
    again.model.name = "New Model";
    expect((await again.ask()).classGuide).toEqual(original);
    let resume!: () => void;
    again.settings.delayed = new Promise<void>(r => { resume = r; });
    const next = again.ask("reader-id");
    await wait(() => again.run.requests.length === 3);
    expect(again.ctrl.action({ ...again.params, action: "cancel", classKey: "stale" })).toBe(false);
    expect(again.ctrl.action({ ...again.params, action: "cancel", classKey: "key" })).toBe(true);
    resume();
    expect((await next).classGuide).toEqual(original);
    const last = await start(cache);
    await wait(() => last.ctrl.status()?.classGuide);
    expect(last.ctrl.status()?.classGuide).toEqual(original);
    expect(last.run.requests).toHaveLength(0);
  });

  it("rejects unapproved, stale and forged class requests even when send previews are skipped", async () => {
    const { start, source } = fixture();
    const f = await start();
    f.settings.skip = true;
    f.settings.allow = false;
    await f.ask();
    expect(f.run.approvals).toHaveLength(1);
    f.settings.allow = true;
    await f.ask("forged");
    source.valid = async () => false;
    await f.ask();
    expect(f.run.requests).toHaveLength(0);
    expect(f.run.count).toHaveLength(0);
  });

  it.each([undefined, "reader-id"])("finishes class work after close, reattaches across indexes and saves %s", async nodeId => {
    const folder = await mkdtemp(resolve(tmpdir(), "reader-class-task-"));
    const cache = new AiCache(() => folder);
    const { start, source } = fixture();
    const f = await start(cache);
    let release!: () => void;
    f.settings.delayed = new Promise<void>(r => { release = r; });
    const request = { ...f.params, action: "classes" as const, classKey: "key", nodeId };
    expect(f.ctrl.action(request)).toBe(true);
    await wait(() => f.run.requests.length === 1);
    const progress = f.ctrl.status()?.classProgress;
    expect(progress).toMatchObject({ members: !!nodeId, timeoutMinutes: 0, batch: 1 });
    f.ctrl.invalidateContext();
    expect(f.ctrl.status()?.classJob).toBeUndefined();
    f.ctrl.dispose();
    f.ctrl.attach(f.session.status().snapshot!);
    const next = { ...source.graph, classKey: "new" };
    f.ctrl.restoreClasses(next);
    expect(f.ctrl.status()?.classJob).toBe("new");
    expect(f.ctrl.status()?.classProgress).toEqual(progress);
    expect(f.ctrl.action({ ...request, classKey: "new" })).toBe(false);
    const file = f.ctrl["classCache"]!.name;
    f.ctrl.dispose();
    release();
    await vi.waitFor(async () => expect(await cache.read(root, file)).toBeDefined());
    expect(f.run.requests).toHaveLength(nodeId ? 1 : 2);
    const again = await start(cache);
    await wait(() => again.ctrl.status()?.classGuide);
    expect(again.ctrl.status()?.classGuide?.rows).toHaveLength(nodeId ? 2 : 6);
    expect(again.run.requests).toHaveLength(0);
  });

  it("drops delayed replies after a source change and does not continue to the member batch", async () => {
    const { start, source } = fixture();
    const f = await start();
    let release!: () => void;
    f.settings.delayed = new Promise<void>(r => { release = r; });
    const result = f.ask();
    await wait(() => f.run.requests.length === 1);
    vi.mocked(source.valid).mockResolvedValue(false);
    release();
    expect((await result).classGuide).toBeUndefined();
    expect(f.run.requests).toHaveLength(1);
  });
});

describe("stage, dependency and opt-in background analysis", () => {
  it("uses only AI nodes and edges, restoring the same function until cache clear", async () => {
    const f = await setup();
    f.settings.reply = JSON.stringify({ nodes: [{ id: "start", title: "处理报文", target: "t0" }], edges: [] });
    const result = await f.settle("outline");
    expect(result.outline?.nodes).toHaveLength(1);
    expect(result.outline?.edges).toEqual([]);
    expect(result.outline?.nodes.every(stage => f.session.status().snapshot?.sources.some(s => s.nodeId === stage.nodeId))).toBe(true);
    expect(payloadOf(f.run.requests[0]!).scope).toBe("outline");
    f.ctrl.attach(f.session.status().snapshot!);
    await wait(() => f.ctrl.status()?.outline?.nodes.length);
    expect(f.run.requests).toHaveLength(1);
    expect(f.send("cache")).toBe(true);
    expect(f.ctrl.status()?.outline).toBeUndefined();
    f.settings.reply = '{"items":[],"edges":[{"from":"t0","to":"t2"}]}';
    const failed = await f.settle("outline");
    expect(failed.outline).toBeUndefined();
    expect(failed.phase).toBe("idle");
    expect(failed.message).toBeTruthy();
  });

  it("covers all sections once and maps a remote section anchor back to the current function", async () => {
    const f = await setup(130);
    f.settings.reply = JSON.stringify({ nodes: [
      { id: "read", title: "准备", target: "t0", last: "t120" },
      { id: "save", title: "保存", target: "t129", kind: "outcome" },
    ], edges: [{ from: "read", to: "save", label: "可用" }] });
    const graph = (await f.settle("outline")).outline!;
    expect(graph.nodes.map(n => n.title)).toEqual(["准备", "保存"]);
    expect(payloadOf(f.run.requests[0]!).targets).toHaveLength(130);
    expect(f.run.approvals).toHaveLength(1);
    const snap = f.session.status().snapshot!;
    const request = { ...stampOf(snap), nodeId: graph.nodes[1]!.nodeId };
    expect(f.session.reveal(request)).toBeUndefined();
    expect(f.session.reveal(request, graph)?.start).toBe(f.source.read().lastIndexOf("emit"));
    expect(f.session.reveal({ ...request, revision: -1 }, graph)).toBeUndefined();
    expect(f.session.page({ ...stampOf(snap), index: 1 })).toBe(true);
    await wait(() => f.ctrl.status()?.outline?.key === graph.key);
    expect(f.run.requests).toHaveLength(1);
  });

  it("does not create a fallback overview when denied, malformed or hidden", async () => {
    const f = await setup(18);
    f.settings.allow = false;
    expect((await f.settle("outline")).outline).toBeUndefined();
    expect(f.run.requests).toHaveLength(0);
    f.settings.allow = true;
    f.settings.reply = '{"nodes":[{"id":"a","title":"收集","target":"t0"}],"edges":[]}';
    const good = await f.settle("outline");
    expect(good.outline?.nodes).toHaveLength(1);
    f.settings.reply = '{"nodes":[],"edges":[]}';
    const bad = await f.settle("outline");
    expect(bad.outline).toEqual(good.outline);
    expect(bad.message).toContain("概要图");
    expect((await f.settle("hide")).visible).toBe(false);
    expect((await f.settle("show")).outline).toEqual(good.outline);
    expect((await f.settle("clear")).outline).toBeUndefined();
  });

  it("previews dependencies even with global bypass and never sends paths, stale bodies or unresolved targets", async () => {
    let valid = true;
    const context = vi.fn(async (): Promise<ContextBundle> => ({
      valid: async () => valid, files: ["impl/store.cpp", "types/packet.h"],
      excerpts: [
        { kind: "function", name: "store", signature: "int store(int p)", evidence: ["return p+2;"] },
        { kind: "type", name: "Packet", signature: "struct Packet", evidence: ["int channel;"] },
        { kind: "unresolved", name: "callback", signature: "callback", evidence: [] },
      ],
    }));
    const f = await setup(0, "manual", true, context);
    f.settings.skip = true;
    f.ctrl.confirmationChanged();
    await f.settle("generate");
    expect(context).not.toHaveBeenCalled();
    expect(f.run.requests[0]).not.toContain("return p+2");
    f.settings.allow = false;
    await f.settle("context");
    expect(f.run.approvals.at(-1)).toContain("impl/store.cpp");
    expect(f.run.requests).toHaveLength(1);
    f.settings.allow = true;
    const result = await f.settle("context");
    expect(result.insights).toHaveLength(3);
    expect(result.insights?.[2]?.origin).toContain("推测");
    expect(f.run.requests[1]).not.toContain("store.cpp");
    expect(f.run.requests[1]).toContain("return p+2");
    f.ctrl.invalidateContext();
    expect(f.ctrl.status()?.insights).toBeUndefined();
    valid = false;
    await f.settle("context");
    expect(f.run.requests).toHaveLength(2);
  });

  it("editor hover reads only existing visible rows and never schedules a request", async () => {
    const f = await setup();
    const offset = sample.indexOf("!p.valid");
    expect(f.ctrl.editorHint(offset)).toBeUndefined();
    await f.settle("generate");
    const requests = f.run.requests.length;
    expect(f.ctrl.editorHint(offset)).toContain("检查有效性");
    expect(f.ctrl.editorHint(-1)).toBeUndefined();
    f.send("hide");
    expect(f.ctrl.editorHint(offset)).toBeUndefined();
    f.send("show");
    expect(f.ctrl.editorHint(offset)).toContain("检查有效性");
    f.send("cache");
    expect(f.ctrl.editorHint(offset)).toBeUndefined();
    expect(f.run.requests.length).toBe(requests);
  });

  it("never prewarms later pages or retries the same function after failure or clearing", async () => {
    const f = await setup(130, "auto");
    f.doc.isDirty = false;
    await f.settle("generate");
    f.send("clear");
    const before = f.run.requests.length;
    f.settings.failAt = before + 1;
    await f.settle("automation");
    await wait(() => f.run.requests.length > before);
    const open = (index: number) => f.session.page({ ...stampOf(f.session.status().snapshot!), index });
    expect(open(1)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 930));
    expect(f.run.requests).toHaveLength(before + 1);
    expect(open(0)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 930));
    expect(f.run.requests).toHaveLength(before + 1);
  });

  it("requires approval for automation, cancels hover on leave and limits prewarming to one batch", async () => {
    const f = await setup(41, "auto");
    f.doc.isDirty = false;
    expect(f.ctrl.status()?.mode).toBe("manual");
    expect(f.run.requests).toHaveLength(0);
    await f.settle("generate");
    f.send("clear");
    f.settings.allow = false;
    expect((await f.settle("automation")).mode).toBe("manual");
    f.settings.allow = true;
    const before = f.run.requests.length;
    expect((await f.settle("automation")).mode).toBe("auto");
    expect(f.run.requests).toHaveLength(before);
    await wait(() => f.ctrl.status()?.items.length);
    expect(f.run.requests).toHaveLength(before + 1);
    expect(f.ctrl.status()?.pending).toBeGreaterThan(0);
    f.send("clear");
    const nodeId = f.session.summaryContext()!.plan().targets[0]!.nodeId;
    const hover = () => f.ctrl.action({ ...f.params, action: "hover", nodeId });
    expect(hover()).toBe(true);
    expect(f.ctrl.action({ ...f.params, action: "leave", nodeId })).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 430));
    expect(f.run.requests).toHaveLength(before + 1);
    expect(hover()).toBe(true);
    await wait(() => f.ctrl.status()?.items.length);
    expect(f.ctrl.status()?.items.every(item => item.nodeId === nodeId)).toBe(true);
    expect(f.run.requests).toHaveLength(before + 2);
    f.send("revoke");
    expect(hover()).toBe(false);
    expect(f.ctrl.status()?.items).toHaveLength(0);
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
    expect(ai.items.find(item => item.nodeId === "n1")).toMatchObject({ brief: "校验报文", detail: expect.stringContaining("返回 · 返回处理结果") });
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
    f.settings.repair = false;
    f.settings.guideReply = '{"function":{"brief":"没有细节"}}';
    const first = await f.settle("generate");
    expect(first).toMatchObject({ phase: "error", overview: "retry", failed: 0, pending: 0 });
    expect(first.items).toHaveLength(23);
    expect(first.message).toContain("使用场景、主要流程");
    expect(f.run.requests).toHaveLength(3);
    f.settings.guideReply = undefined;
    const final = await f.settle("retry");
    expect(final.phase).toBe("done");
    expect(final.items).toEqual(expect.arrayContaining(first.items.filter(item => item.nodeId !== "n1")));
    expect(final.items.find(item => item.nodeId === "n1")?.brief).toBe("没有细节");
    expect(final.items).toHaveLength(23);
    expect(f.run.requests).toHaveLength(4);
    expect(f.run.requests[3]).toContain("only these function fields: usage, steps");
    expect(payloadOf(f.run.requests[3]!)).toEqual(payloadOf(f.run.requests[2]!));
    expect(f.run.approvals.at(-1)).toContain("仅重试函数介绍");
  });

  it("does not repeat the source after a provider omits the entry of a short function", async () => {
    const f = await setup(2);
    f.settings.repair = false;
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
    f.settings.repair = false;
    f.settings.reply = JSON.stringify({ items: Array.from({ length: 8 }, (_, i) => ({
      target: "t" + i, brief: "第" + i + "步", detail: i === 3 ? "command:private-marker" : "std::unordered_set<std::string>",
    })) });
    const state = await f.settle("generate");
    expect(state).toMatchObject({ phase: "error", failed: 1, pending: 0, total: 8 });
    expect(state.message).toContain("L5");
    expect(state.message).toContain("受限内容（链接或命令）");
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
      f.settings.repair = false;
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
    f.settings.repair = false;
    f.settings.malformed = true;
    expect(await f.settle("retry")).toMatchObject({ phase: "error", items: [] });
    expect(f.run.requests).toHaveLength(1);
  });

  it.each(["cancel", "revoke", "edit", "off", "close"])("keeps late results out of the current view after %s and leaves navigation independent", async action => {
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
