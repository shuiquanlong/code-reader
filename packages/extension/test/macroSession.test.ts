import type * as vscode from "vscode";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseToHost, parseToWebview } from "@tracer/core";
import { createReadingDocument, Engine } from "@tracer/core/engine";
import { nodeWasm } from "../../core/test/wasm";
import { chooseReadingMacros } from "../src/reading/macros";
import { ReadingSession, stampOf, type Source } from "../src/reading/session";

let engine: Engine;
beforeAll(async () => { engine = await Engine.create(nodeWasm); });
const sessions: ReadingSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.dispose(); });

const text = [
  "int choose(){", "#if defined(GREEN) && GREEN", "  green();", "#else", '  red("😀");', "#endif", "  return 3;", "}",
].join("\r\n");

function source(path = "colors.cpp", code = text, language = "cpp"): Source {
  return { path, language, version: 1, offset: code.indexOf("return"), uri: "file:///" + path, read: () => code };
}

async function ready(session: ReadingSession) {
  await vi.waitFor(() => expect(session.status().busy).toBe(false), { interval: 5, timeout: 2000 });
  const snap = session.status().snapshot!;
  expect(parseToWebview(snap).ok).toBe(true);
  return snap;
}

async function open(input = source()) {
  const session = new ReadingSession(
    s => createReadingDocument(engine, s.path, s.read(), s.language),
    () => {}, false,
  );
  sessions.push(session);
  session.move(input);
  const first = await ready(session);
  return { session, first };
}

describe("manual macros in a reading session", () => {
  it("shares one projection between cards, source navigation and both summary scopes; restores the original view", async () => {
    const { session, first } = await open();
    expect(first.macros?.active).toBe(false);
    expect(JSON.stringify(first.sources)).toContain("red(");
    expect(session.setMacros(first, "GREEN")).toBe(true);
    expect(session.accepts(first)).toBe(false);
    const on = await ready(session);
    expect(on.viewKey).not.toEqual(first.viewKey);
    expect(on.macros).toMatchObject({ active: true, assumptions: "GREEN", resolved: 1, invalid: false });
    expect(JSON.stringify(on.sources)).not.toContain("red(");
    expect(session.position?.read()).toBe(text);
    expect(session.setMacros(first, "!GREEN")).toBe(false);
    const context = session.summaryContext()!;
    for (const plan of [context.plan(), context.functionPlan!()]) {
      expect(plan.targets.some(t => t.code.includes("green()"))).toBe(true);
      expect(JSON.stringify(plan)).not.toContain("red(");
    }
    const row = on.sources.find(s => s.spans.some(p => p.text === "return 3;"))!;
    const span = row.spans.find(p => p.text === "return 3;")!;
    const range = session.reveal({ ...stampOf(on), nodeId: row.nodeId, spanIndex: span.spanIndex });
    expect(range?.start).toBe(text.indexOf("return 3;"));
    expect(span.line).toBe(7);
    expect(session.setMacros(on, "!GREEN")).toBe(true);
    const off = await ready(session);
    expect(JSON.stringify(off.sources)).not.toContain("green(");
    expect(JSON.stringify(off.sources)).toContain("red(");
    expect(session.setMacros(off, "")).toBe(true);
    const all = await ready(session);
    expect(all.viewKey).toBe(first.viewKey);
    expect(all.sources).toEqual(first.sources);
  });

  it("keeps the setting on edits, avoids cursor reparses and expires it on file switch", async () => {
    const { session, first } = await open(source("a.c", text, "c"));
    session.setMacros(first, "GREEN");
    const snap = await ready(session);
    const input = source("a.c", text, "c");
    session.move({ ...input, offset: text.indexOf("green()") });
    expect(session.status().focus?.nodeId).toBeTruthy();
    expect(session.status().parses).toBe(2);
    session.move({ ...source("a.c", text.replace("green()", "fresh()"), "c"), version: 2 }, "edit");
    const edited = await ready(session);
    expect(edited.macros).toEqual(snap.macros);
    expect(JSON.stringify(edited.sources)).toContain("fresh(");
    session.move(source("b.cpp"));
    expect((await ready(session)).macros?.active).toBe(false);
    session.move(source("x.py", "def f():\n  return 1", "python"));
    const other = await ready(session);
    expect(other.macros).toBeUndefined();
    expect(session.setMacros(other, "GREEN")).toBe(false);
  });

  it("retains undecided branches, disables export on invalid input structure and rejects forged changes", async () => {
    const { session, first } = await open();
    const params = stampOf(first);
    const request = { kind: "request", id: 1, method: "readingMacros", params };
    expect(parseToHost(request).ok).toBe(true);
    expect(parseToHost({ ...request, params: { ...params, flags: "GREEN" } }).ok).toBe(false);
    expect(session.setMacros(first, "GREEN !GREEN")).toBe(false);
    expect(session.setMacros(first, "!RED")).toBe(true);
    const undecided = await ready(session);
    expect(undecided.macros?.unknown).toBe(1);
    expect(undecided.sources).toEqual(first.sources);
    const invalid = text + "\n#if BROKEN\n";
    session.move({ ...source("colors.cpp", invalid), version: 2 }, "edit");
    expect((await ready(session)).macros?.invalid).toBe(true);
    expect(session.summaryContext()).toBeUndefined();
  });

  it("rejects overlapping or stale native prompts, and makes cancellation a no-op", async () => {
    const { session, first } = await open();
    let resolve!: (input: string) => void;
    const pick = vi.fn(async () => ({ mode: "set" }));
    const prompt = vi.fn(() => new Promise<string>(finish => { resolve = finish; }));
    const host = { window: { showQuickPick: pick, showInputBox: prompt } } as unknown as typeof vscode;
    const applying = chooseReadingMacros(host, session, first);
    expect(await chooseReadingMacros(host, session, first)).toBe(false);
    expect(prompt).toHaveBeenCalledOnce();
    session.move(source("next.cpp"));
    resolve("GREEN");
    expect(await applying).toBe(false);
    const next = await ready(session);
    expect(next.macros?.active).toBe(false);
    const cancelled = { window: { showQuickPick: async () => undefined } } as unknown as typeof vscode;
    expect(await chooseReadingMacros(cancelled, session, next)).toBe(false);
    expect(session.accepts(next)).toBe(true);
  });
});
