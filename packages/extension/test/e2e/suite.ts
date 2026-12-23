// Integration tests run inside a real VS Code with a disposable workspace (see runTests.ts).
// Workspace: samples/polyglot (so Show Flow resolves calls across its services). A tiny harness instead of mocha: run each test, report, fail if any failed.
import * as assert from "node:assert/strict";
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as vscode from "vscode";
import type { CodeGraphSummary } from "@tracer/core";
import type { Status } from "../../src/diagramEditor";
import type { ReadingTestApi } from "../../src/reading/controller";
import { runReadingTests } from "./reading";

type Api = { statusOf(uri: string): Status | undefined; reading?: ReadingTestApi };

const repo = resolve(__dirname, "../../../..");
const EXTENSION_ID = "local-dev.code-reader-local";

async function waitFor<T>(what: string, get: () => T | undefined, timeoutMs = 30_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

export async function run(): Promise<void> {
  const expected = process.env.CODE_READER_TEST_WORKSPACE;
  const actual = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(expected && actual, "Run via npm run test:vscode to use an isolated fixture.");
  assert.equal(realpathSync.native(actual), realpathSync.native(expected));
  const failures: string[] = [];
  const test = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (e) {
      failures.push(name);
      console.error(`  FAIL ${name}\n${e instanceof Error ? e.stack : String(e)}`);
    }
  };
  const ext = vscode.extensions.getExtension<Api>(EXTENSION_ID);
  assert.ok(ext, `${EXTENSION_ID} is not installed in the test instance`);
  const waitForView = async (uri: vscode.Uri, id: "graph" | "map", count: number) => {
    const status = await waitFor(id + " webview", () => ext.exports.statusOf(uri.toString()));
    assert.equal(status.state, "loaded", status.detail);
    assert.equal(status.id, id);
    assert.equal(status.nodeCount, count);
  };

  await test("is not activated just by opening a workspace", async () => {
    assert.equal(ext.isActive, false);
  });

  await ext.activate();
  const registered = await vscode.commands.getCommands(true);
  // Keep the upstream workspace suite for the later engineering profile.
  const legacyWorkspace = registered.includes("codeReader.openGraph");
  await test("SAFE01 single-file commands and limited workspace capabilities", async () => {
    for (const id of ["openGraph", "openMap", "openDiagram", "traceCalls", "traceCallers", "showFlow", "showFunctionFlow", "refresh"]) {
      assert.equal(registered.includes("codeReader." + id), false, id);
    }
    assert.ok(registered.includes("codeReader.next"));
    assert.equal(vscode.workspace.isTrusted, process.env.CODE_READER_RESTRICTED !== "1");
  });
  if (legacyWorkspace) {
    await test("Open Graph on a folder activates the extension and analyzes it (samples/demo-repo)", async () => {
      const demo = vscode.Uri.file(join(repo, "samples", "demo-repo"));
      const summary = await vscode.commands.executeCommand<CodeGraphSummary | undefined>("codeReader.openGraph", demo);
      assert.equal(ext.isActive, true);
      assert.ok(summary, "the command returned no summary");
      assert.deepEqual(
        [summary.fileCount, summary.skippedCount, summary.edgeCount, summary.unresolvedCount, summary.externalCount, summary.cycleCount],
        [26, 1, 29, 3, 5, 1],
      );
      await waitForView(demo, "graph", summary.fileCount);
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    });

    await test("Open Graph on the workspace analyzes every language (samples/polyglot: 10 services, 10 languages)", async () => {
      const summary = await vscode.commands.executeCommand<CodeGraphSummary | undefined>("codeReader.openGraph");
      assert.ok(summary, "the command returned no summary");
      assert.deepEqual([summary.fileCount, summary.edgeCount, summary.unresolvedCount], [35, 23, 0]);
      assert.equal(Object.keys(summary.languages ?? {}).length, 12); // +1: markdown, now indexed as a doc node
      await waitForView(vscode.Uri.file(actual), "graph", summary.fileCount);
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    });

    await test("Open Map shows the workspace as a map (same analysis as the graph)", async () => {
      const summary = await vscode.commands.executeCommand<CodeGraphSummary | undefined>("codeReader.openMap");
      assert.ok(summary, "the command returned no summary");
      assert.deepEqual([summary.fileCount, summary.edgeCount], [35, 23]);
      await waitForView(vscode.Uri.file(actual), "map", summary.fileCount);
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    });

  }
  if (vscode.workspace.isTrusted) {
  await test("opens save-flow.diagram.json in the Code Reader editor and the webview renders it", async () => {
    const uri = vscode.Uri.file(join(repo, "samples", "save-flow.diagram.json"));
    await vscode.commands.executeCommand("vscode.openWith", uri, "codeReader.flowEditor");
    const status = await waitFor("the webview to report", () => ext.exports.statusOf(uri.toString()));
    assert.deepEqual({ state: status.state, nodeCount: status.nodeCount }, { state: "loaded", nodeCount: 16 }, status.detail);
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  await test("opens a .canvas file in the same editor (JSON Canvas import)", async () => {
    const uri = vscode.Uri.file(join(repo, "samples", "architecture.canvas"));
    await vscode.commands.executeCommand("vscode.openWith", uri, "codeReader.flowEditor");
    const status = await waitFor("the webview to report", () => ext.exports.statusOf(uri.toString()));
    assert.deepEqual({ state: status.state, nodeCount: status.nodeCount }, { state: "loaded", nodeCount: 7 }, status.detail);
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  await test("an invalid document is reported as an error, not a blank canvas", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "reader-")), "broken.diagram.json");
    writeFileSync(file, JSON.stringify({ version: 1, title: "x", nodes: [], edges: [{ id: "e", fromNode: "a", toNode: "b" }] }));
    const uri = vscode.Uri.file(file);
    await vscode.commands.executeCommand("vscode.openWith", uri, "codeReader.flowEditor");
    const status = await waitFor("the webview to report", () => ext.exports.statusOf(uri.toString()));
    assert.equal(status.state, "error");
    assert.match(status.detail ?? "", /unknown node "a"/);
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  }
  // All writes stay in the isolated copy.
  const workspace = vscode.Uri.file(actual);
  const reader = vscode.Uri.joinPath(workspace, "reader");
  cpSync(join(repo, "samples", "reader"), reader.fsPath, { recursive: true, errorOnExist: true, force: false });
  if (legacyWorkspace) {
    // ---- Show Flow -------------------------------------------------------------------------------------------
    const CONTROLLER = vscode.Uri.joinPath(workspace, "orders-java", "src", "main", "java", "com", "acme", "orders", "web", "OrderController.java");
    type FlowResult = { ok: true; title: string; nodeCount: number; titles: string[]; truncated: boolean; id: string } | { ok: false; reason: string };
    const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand<FlowResult>(command, ...args);
    const place = async () => {
      const editor = await vscode.window.showTextDocument(CONTROLLER);
      editor.selection = new vscode.Selection(15, 12, 15, 12); // inside OrderController.place
      return editor;
    };
    const rendered = async (r: FlowResult) => {
      assert.ok(r.ok, r.ok ? "" : r.reason);
      const status = await waitFor("the flow webview to report", () => ext.exports.statusOf(r.id));
      assert.deepEqual({ state: status.state, nodeCount: status.nodeCount }, { state: "loaded", nodeCount: r.nodeCount }, status.detail);
      return r;
    };

    await test("Show Flow of a function: opens beside the code and renders", async () => {
      await place();
      const r = await rendered(await run("codeReader.showFunctionFlow"));
      assert.equal(r.ok && r.title, "OrderController.place");
      assert.equal(r.ok && r.nodeCount, 4); // start, if, throw, return service.place(...)
      assert.ok(vscode.window.tabGroups.all.length >= 2, "the flow opens in a second editor group, beside the code");
    });

    await test("Show Flow of a selection draws only those lines", async () => {
      const editor = await place();
      editor.selection = new vscode.Selection(15, 0, 17, 0); // the `if` that guards qty
      const r = await rendered(await run("codeReader.showFlow"));
      assert.ok(r.ok && /lines 16–17/.test(r.title), JSON.stringify(r));
    });

    await test("Show Flow with the cursor in a function (no selection) draws that function", async () => {
      await place();
      const r = await rendered(await run("codeReader.showFlow"));
      assert.equal(r.ok && r.title, "OrderController.place");
    });

    await test("Show Flow on a selected function header draws the function, not one card", async () => {
      const editor = await place();
      editor.selection = new vscode.Selection(13, 18, 13, 23); // double-clicked `place`
      const r = await rendered(await run("codeReader.showFlow"));
      assert.equal(r.ok && r.title, "OrderController.place");
      assert.equal(r.ok && r.nodeCount, 4);
    });

    await test("Show Flow outside any function gives the file overview", async () => {
      const editor = await place();
      editor.selection = new vscode.Selection(0, 0, 0, 0);
      const r = await rendered(await run("codeReader.showFlow"));
      assert.equal(r.ok && r.title, "OrderController.java");
    });

    await test("Trace Calls follows the call chain across files (Controller -> Service -> Repository)", async () => {
      await place();
      const r = await rendered(await run("codeReader.traceCalls"));
      assert.equal(r.ok && r.title, "Calls from OrderController.place");
      assert.ok(r.ok && r.nodeCount >= 5, `expected at least 5 functions, got ${JSON.stringify(r)}`);
    });

    await test("Trace Callers walks back from the Service to the Controller", async () => {
      const editor = await vscode.window.showTextDocument(vscode.Uri.joinPath(workspace, "orders-java", "src", "main", "java", "com", "acme", "orders", "service", "OrderService.java"));
      editor.selection = new vscode.Selection(13, 8, 13, 8); // inside OrderService.place
      const r = await rendered(await run("codeReader.traceCallers"));
      assert.equal(r.ok && r.title, "Callers of OrderService.place");
      assert.ok(r.ok && r.titles.includes("OrderController.place"), JSON.stringify(r));
    });

    await test("Show Flow from the explorer menu (a file, not the active editor)", async () => {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      const r = await rendered(await run("codeReader.showFlow", CONTROLLER));
      assert.equal(r.ok && r.title, "OrderController.java");
    });

    await test("unsupported files and empty spots answer politely instead of failing", async () => {
      const doc = await vscode.workspace.openTextDocument({ content: "just words", language: "markdown" });
      await vscode.window.showTextDocument(doc);
      const r = await run("codeReader.showFlow");
      assert.equal(r.ok, false);
      await place();
      const top = vscode.window.activeTextEditor;
      if (top) top.selection = new vscode.Selection(0, 0, 0, 0); // package line: not inside a function
      const none = await run("codeReader.showFunctionFlow");
      assert.deepEqual(none, { ok: false, reason: "There is no function at the cursor. Click inside a function and try again." });
    });

    for (const [path, line, name, count] of [
      ["c/scan.c", 15, "CountAccepted", 9],
      ["cpp/handle.cpp", 7, "ReadPacket", 4],
      ["cpp/handle.cpp", 19, "PacketHandler::handle", 6],
    ] as const) {
      await test("Reader fixture renders " + name, async () => {
        const editor = await vscode.window.showTextDocument(vscode.Uri.joinPath(reader, path));
        editor.selection = new vscode.Selection(line - 1, 6, line - 1, 6);
        const result = await rendered(await run("codeReader.showFunctionFlow"));
        assert.equal(result.title, name);
        assert.equal(result.nodeCount, count);
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      });
  }

  // Run after all graph-count assertions so we never need to delete a directory in the workspace.
  await test("Open Graph live-refreshes when a file is added, without rerunning the command", async () => {
    // Under the open workspace folder, not an external temp dir: VS Code's recursive watcher does not
    // reliably cover paths outside the workspace, so a folder out there would never see the change land.
    const base = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(base, "no workspace folder is open");
    const dir = mkdtempSync(join(base.fsPath, "reader-live-"));
    try {
      cpSync(join(repo, "samples", "demo-repo"), dir, { recursive: true });
      const uri = vscode.Uri.file(dir);
      const key = uri.toString();

      const summary = await vscode.commands.executeCommand<CodeGraphSummary | undefined>("codeReader.openGraph", uri);
      assert.ok(summary, "the command returned no summary");
      await waitForView(uri, "graph", summary.fileCount);

      writeFileSync(join(dir, "src", "extra.ts"), "export const extra = 1;\n");
      const refreshed = await waitFor(
        "the background refresh to see the new file",
        () => {
          const s = ext.exports.statusOf(key);
          return s && s.nodeCount === summary.fileCount + 1 ? s : undefined;
        },
        30_000,
      );
      assert.equal(refreshed.state, "loaded");
      assert.equal(refreshed.id, "graph");

      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      assert.equal(ext.exports.statusOf(key), undefined, "the status is cleared once the panel closes");
    } finally {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    }
  });

  }
  const reading = ext.exports.reading;
  assert.ok(reading, "The isolated test host must expose reading diagnostics");
  await runReadingTests(test, reader, reading);
  if (failures.length) throw new Error(`${failures.length} integration test(s) failed: ${failures.join("; ")}`);
}
