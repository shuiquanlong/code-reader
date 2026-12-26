import { request } from "node:http";
import type * as vscode from "vscode";
import { SummaryError } from "./summary";

type Api = typeof vscode;
type Service = "Ollama" | "LM Studio" | "OpenAI-compatible";
type Server = { service: Service; port: number };
export type LocalModel = Server & { id: string; name: string; local: true };
type Token = vscode.CancellationToken;

export const localAddress = ({ port }: Server) => "http://127.0.0.1:" + port;
const portOK = (port: number) => Number.isInteger(port) && port >= 1024 && port <= 65535;
const validId = (id: unknown): id is string => typeof id === "string" && !!id.trim() && id.length <= 180 &&
  !/[\p{Cc}\p{Cf}]|(?:^|[:/-])cloud(?:$|[:/-])/iu.test(id);

// The webview cannot supply a host, path, model ID or request body. No redirects or proxy settings.
function call(server: Server, token: Token, message?: { id: string; prompt: string }, timeoutMs = 5000): Promise<unknown> {
  if (!portOK(server.port) || token.isCancellationRequested) throw new SummaryError("local");
  const native = server.service === "Ollama";
  const path = native ? message ? "/api/chat" : "/api/tags" : message ? "/v1/chat/completions" : "/v1/models";
  const body = message && JSON.stringify({
    model: message.id, stream: false, messages: [{ role: "user", content: message.prompt }],
    ...(native ? { format: "json", options: { temperature: 0 } } : { temperature: 0 }),
  });
  return new Promise((resolve, reject) => {
    const fail = () => reject(new SummaryError("local"));
    const req = request({
      hostname: "127.0.0.1", port: server.port, path, agent: false, method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {},
    }, res => {
      res.on("error", fail);
      if (res.statusCode !== 200) {
        if (res.statusCode === 408 || res.statusCode === 504) reject(new SummaryError("serviceTimeout"));
        else if (res.statusCode === 429) reject(new SummaryError("blocked"));
        else if (res.statusCode === 401 || res.statusCode === 403) reject(new SummaryError("denied"));
        else fail();
        res.destroy();
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { res.destroy(); fail(); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new SummaryError("invalid", "json")); }
      });
    });
    const timer = timeoutMs > 0 ? setTimeout(() => {
      reject(new SummaryError(message ? "timeout" : "discoveryTimeout"));
      req.destroy();
    }, timeoutMs) : undefined;
    const cancellation = token.onCancellationRequested(() => { req.destroy(); fail(); });
    req.once("close", () => { clearTimeout(timer); cancellation.dispose(); });
    req.on("error", fail);
    req.end(body);
  });
}

export async function localModels(server: Server, token: Token): Promise<LocalModel[]> {
  const data = await call(server, token) as { models?: unknown; data?: unknown } | null;
  const records = server.service === "Ollama" ? data?.models : data?.data;
  if (!Array.isArray(records)) throw new SummaryError("local");
  const ids = new Set<string>();
  for (const row of records) {
    const id: unknown = server.service === "Ollama" ? row?.name ?? row?.model : row?.id;
    if (validId(id) && !row?.remote_host && !row?.remote_model && !/embedding|embed-text/i.test(id)) ids.add(id);
  }
  return Array.from(ids, id => ({ ...server, id, local: true, name: server.service + " · " + id }));
}

export async function chooseLocal(api: Api, token: Token, en: boolean, direct = false) {
  const pick = await api.window.showQuickPick<vscode.QuickPickItem & Server>([
    { label: "Ollama", description: "127.0.0.1:11434", port: 11434, service: "Ollama" },
    { label: "LM Studio", description: "127.0.0.1:1234", port: 1234, service: "LM Studio" },
    { label: en ? "Custom local port · OpenAI compatible" : "自定义本机端口 · OpenAI 兼容", description: "127.0.0.1", port: 0, service: "OpenAI-compatible" },
  ], { placeHolder: en ? "Choose a running local server" : "选择已启动的本机模型服务，仅查询模型列表", ignoreFocusOut: true });
  if (!pick || token.isCancellationRequested) return;
  const port = pick.port || Number(await api.window.showInputBox({
    prompt: en ? "Local OpenAI-compatible port on 127.0.0.1" : "127.0.0.1 上的 OpenAI 兼容服务端口",
    validateInput: s => /^\d+$/.test(s) && portOK(Number(s)) ? undefined : "1024–65535",
  }));
  if (!port || token.isCancellationRequested) return;
  const models = await localModels({ port, service: pick.service }, token);
  if (token.isCancellationRequested) return;
  if (!models.length) throw new SummaryError("empty");
  return (await api.window.showQuickPick(models.map(model => ({
    label: model.id, description: localAddress(model), model,
  })), { placeHolder: direct ? en ? "Select a local model to send without preview" : "已开启免确认生成，选定本地模型后直接发送代码"
    : en ? "Choose a local model" : "选择本地模型", ignoreFocusOut: true }))?.model;
}

export async function queryLocal(model: LocalModel, input: string, token: Token, timeoutMs = 120_000): Promise<string> {
  if (!validId(model.id)) throw new SummaryError("local");
  const result = await call(model, token, { id: model.id, prompt: input }, timeoutMs) as {
    message?: { content?: unknown }; done_reason?: string; choices?: { message?: { content?: unknown }; finish_reason?: string }[];
  } | null;
  const text = model.service === "Ollama" ? result?.message?.content : result?.choices?.[0]?.message?.content;
  if (result?.done_reason === "length" || result?.choices?.[0]?.finish_reason === "length") throw new SummaryError("invalid", "large");
  if (typeof text !== "string") throw new SummaryError("invalid", "blank");
  if (text.length > 32768) throw new SummaryError("invalid", "large");
  return text;
}
