import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import type * as vscode from "vscode";
import type { AiItem } from "@tracer/core";
import type { SummaryPlan } from "@tracer/core/engine";
import { batches, decode, prompt, SummaryError } from "./summary";

type Api = typeof vscode;
export type Task = { id: string; indices: number[]; whole: boolean };
const maxBytes = 512 * 1024;
const itemKey = (item: Pick<AiItem, "nodeId" | "spanIndex">) => JSON.stringify([item.nodeId, item.spanIndex]);

export function mergeItems(previous: AiItem[], updates: AiItem[]) {
  const items = new Map(previous.map(item => [itemKey(item), item]));
  for (const item of updates) items.set(itemKey(item), item);
  return [...items.values()];
}

export function covered(plan: SummaryPlan, items: AiItem[]) {
  const found = new Set(items.map(itemKey));
  return new Set(plan.targets.flatMap((t, i) => found.has(itemKey(t)) ? [i] : []));
}

export function prepareTask(plan: SummaryPlan, indices: number[], en: boolean) {
  const [batch] = batches(plan, indices, 48000, "export");
  if (!batch) throw new SummaryError("size");
  const task: Task = { id: randomUUID(), indices: batch.indices, whole: batch.whole };
  return { task, text: prompt(batch, en, task.id) };
}

export function importTask(raw: string, task: Task, plan: SummaryPlan, entry: string | undefined, en: boolean) {
  if (!raw.trim() || Buffer.byteLength(raw) > maxBytes) throw new SummaryError("invalid");
  const items = decode(raw, plan, { indices: task.indices, whole: task.whole, input: "" }, entry, en, task.id);
  if (!items.length) throw new SummaryError("invalid");
  return items.map(item => ({ ...item, origin: en ? "Manual import" : "手动导入" }));
}

/** Only an explicit native confirmation can read clipboard text. Never forward raw input to the webview. */
export async function readResult(api: Api, file: boolean, en: boolean, live: () => boolean) {
  if (!file) {
    const ok = en ? "Read and import" : "读取并导入";
    const answer = await api.window.showInformationMessage(en ? "Import the AI JSON result from the clipboard?" :
      "从剪贴板读取 AI 返回的 JSON 并导入当前任务？", { modal: true,
      detail: en ? "Only matching results are applied. No model request." : "仅应用匹配当前任务的结果。不会调用模型或修改源文件。" }, ok);
    if (answer !== ok || !live()) return;
    return api.env.clipboard.readText();
  }
  const [uri] = await api.window.showOpenDialog({ canSelectMany: false, canSelectFolders: false,
    filters: { JSON: ["json"] }, openLabel: en ? "Import AI result" : "导入 AI 结果" }) ?? [];
  if (!uri || !live()) return;
  if (uri.scheme !== "file" || uri.authority || !/\.json$/i.test(uri.fsPath) || uri.fsPath.startsWith("\\\\")) {
    throw new SummaryError("transfer");
  }
  const handle = await open(uri.fsPath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw new SummaryError("transfer");
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw new SummaryError("transfer");
    return data.subarray(0, bytesRead).toString("utf8");
  } finally { await handle.close(); }
}
