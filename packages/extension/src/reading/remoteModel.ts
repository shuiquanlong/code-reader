import { createHash, randomUUID } from "node:crypto";
import { request } from "node:https";
import type * as vscode from "vscode";
import { SummaryError } from "./summary";

export type RemoteModel = { remote: true; endpoint: string; id: string; name: string; version: string };
type Stored = { endpoint: string; id: string; key: string; version: string };
const storageId = (root: string) => "reader.provider." + createHash("sha256").update(root).digest("hex");
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,149}$/;
const secret = /^[\x21-\x7e]{1,2048}$/;

/** Never accept an endpoint from a project setting, model reply or webview. */
export function completionURL(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash ||
      !/^https:\/\/[^?#@\\\s]+$/i.test(value) || !/^\/[a-z0-9./_-]*$/i.test(url.pathname)) return;
    url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "") + "/chat/completions";
    return url.toString();
  } catch { return; }
}

async function read(secrets: vscode.SecretStorage, root: string) {
  const raw = await secrets.get(storageId(root));
  if (!raw) return;
  const data: Stored = JSON.parse(raw);
  if (data?.endpoint !== completionURL(data?.endpoint) || typeof data.id !== "string" || !modelId.test(data.id) ||
      typeof data.key !== "string" || !secret.test(data.key) || typeof data.version !== "string") throw new SummaryError("remote");
  return data;
}

function model({ endpoint, id, version }: Stored): RemoteModel {
  return { remote: true, endpoint, id, version, name: (new URL(endpoint).host + " · " + id).slice(0, 200) };
}

export async function savedRemote(secrets: vscode.SecretStorage, root: string) {
  const entry = await read(secrets, root);
  return entry && model(entry);
}

export async function configureRemote(api: typeof vscode, secrets: vscode.SecretStorage, root: string, en: boolean,
  current: () => boolean) {
  const saved = await read(secrets, root);
  if (!current()) return;
  if (saved) {
    const reuse = en ? "Select saved model" : "选择已保存模型";
    const change = en ? "Replace" : "重新配置";
    const answer = await api.window.showInformationMessage(en ? "Select remote model for this project?" : "选择本项目的远程模型？",
      { modal: true, detail: [root, saved.endpoint, saved.id].join("\n") }, reuse, change);
    if (!current()) return;
    if (answer === reuse) return model(saved);
    if (answer !== change) return;
  }
  const address = await api.window.showInputBox({ prompt: en ? "HTTPS base URL including API version" : "输入 HTTPS API 基础地址，包含版本路径",
    placeHolder: "https://example.org/v1", ignoreFocusOut: true,
    validateInput: s => completionURL(s) ? undefined : en ? "Use HTTPS without credentials, query or fragment." : "仅允许 HTTPS，地址中不能含凭据、查询或片段。" });
  if (!address || !current()) return;
  const endpoint = completionURL(address);
  if (!endpoint) throw new SummaryError("remote");
  const id = await api.window.showInputBox({ prompt: en ? "Model ID" : "模型 ID", ignoreFocusOut: true,
    validateInput: value => modelId.test(value) ? undefined : "Model ID" });
  if (!id || !current()) return;
  const key = await api.window.showInputBox({ prompt: en ? "API key for " + endpoint : "输入 API 密钥 · " + endpoint,
    password: true, ignoreFocusOut: true, validateInput: value => secret.test(value) ? undefined : "API key" });
  if (!key || !current()) return;
  if (!secret.test(key) || !modelId.test(id)) throw new SummaryError("remote");
  const yes = en ? "Save for this project" : "为本项目保存";
  const answer = await api.window.showWarningMessage(en ? "Store in VS Code SecretStorage? No request will be sent now." :
    "将凭据存入 VS Code 密钥存储？本次不会发送源码。", { modal: true, detail: [root, endpoint, id].join("\n") }, yes);
  if (answer !== yes || !current()) return;
  const entry = { endpoint, key, id, version: randomUUID() };
  await secrets.store(storageId(root), JSON.stringify(entry));
  return model(entry);
}

export const forgetRemote = (secrets: vscode.SecretStorage, root: string) => secrets.delete(storageId(root));

export async function queryRemote(secrets: vscode.SecretStorage, root: string, selected: RemoteModel, input: string,
  token: vscode.CancellationToken, guard: () => Promise<void>, timeoutMs = 45_000) {
  const data = await read(secrets, root);
  if (!data || data.version !== selected.version || data.endpoint !== selected.endpoint || data.id !== selected.id)
    throw new SummaryError("denied");
  const body = JSON.stringify({ model: data.id, stream: false, messages: [{ role: "user", content: input }] });
  await guard();
  if (token.isCancellationRequested || Buffer.byteLength(body) > 65536) throw new SummaryError("size");
  return new Promise<string>((resolve, reject) => {
    const fail = (reason: "remote" | "timeout" | "serviceTimeout" | "blocked" | "denied" | "invalid") => reject(new SummaryError(reason));
    const req = request(data.endpoint, { method: "POST", agent: false,
      headers: { Authorization: "Bearer " + data.key, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, res => {
      // Native HTTPS does not follow redirects. Never retry or forward credentials.
      res.on("error", () => fail("remote"));
      if (res.statusCode !== 200) {
        if (res.statusCode === 408 || res.statusCode === 504) fail("serviceTimeout");
        else fail(res.statusCode === 429 ? "blocked" : res.statusCode === 401 || res.statusCode === 403 ? "denied" : "remote");
        res.destroy();
        return;
      }
      const parts: Buffer[] = [];
      let received = 0;
      res.on("data", (part: Buffer) => {
        received += part.length;
        if (received > 1024 * 1024) { fail("invalid"); res.destroy(); return; }
        parts.push(part);
      });
      res.on("end", () => {
        try {
          const raw = JSON.parse(Buffer.concat(parts).toString("utf8"));
          const text: unknown = raw.choices?.[0]?.message?.content;
          if (raw.choices?.[0]?.finish_reason === "length" || (typeof text === "string" && text.length > 32768))
            reject(new SummaryError("invalid", "large"));
          else if (typeof text !== "string") fail("invalid");
          else resolve(text);
        } catch { fail("invalid"); }
      });
    });
    const timer = timeoutMs > 0 ? setTimeout(() => { fail("timeout"); req.destroy(); }, timeoutMs) : undefined;
    const cancel = token.onCancellationRequested(() => { fail("denied"); req.destroy(); });
    req.once("close", () => { clearTimeout(timer); cancel.dispose(); });
    req.on("error", () => fail("remote"));
    req.end(body);
  });
}
