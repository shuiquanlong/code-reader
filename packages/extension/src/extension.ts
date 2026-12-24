import { readFileSync } from "node:fs";
import * as vscode from "vscode";
import { Engine } from "@tracer/core/engine";
import { FlowEditorProvider, type Status } from "./diagramEditor";
import { ReadingController } from "./reading/controller";

/** Single-file distribution. Never instantiate a workspace service, worker or file watcher. */
export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel("Code Reader");
  const statuses = new Map<string, Status>();
  let engine: Promise<Engine> | undefined;
  const reader = new ReadingController(context, {
    getEngine() {
      engine ??= Engine.create(file => readFileSync(vscode.Uri.joinPath(context.extensionUri, "dist", "grammars", file).fsPath))
        .catch((error: unknown) => { engine = undefined; throw error; });
      return engine;
    },
  }, output);
  const command = (name: string, fn: () => unknown) => vscode.commands.registerCommand("codeReader." + name, fn);
  context.subscriptions.push(
    output, reader,
    vscode.window.registerCustomEditorProvider(FlowEditorProvider.viewType, new FlowEditorProvider(context, output, statuses)),
    command("startReading", () => reader.start()),
    command("stopReading", () => reader.closePanel()),
    command("readSelection", () => reader.select()),
    command("chooseBranch", () => reader.choose()),
    command("returnToFunction", () => reader.returnToFunction()),
    ...(["play", "pause", "back", "next", "reselect", "stop"] as const).map(type =>
      command(type, () => reader.action({ type }))),
  );
  if (context.extensionMode === vscode.ExtensionMode.Test) {
    return { statusOf: (uri: string) => statuses.get(uri), reading: reader };
  }
  return undefined;
}
