import { SummaryError } from "./summary";

const messages = {
  target: ["源码编号不在本次提供的范围内", "Unknown source reference"],
  field: ["必填字段缺失或格式错误", "A required field is missing or invalid"],
  length: ["文字或条目数量超出限制", "Text or item count exceeds the limit"],
  restricted: ["出现受限内容，已阻止保存", "Restricted content was blocked"],
  root: ["没有引用本流程的入口", "Flow entry is missing"],
  edge: ["连线指向不存在的节点或形成自连接", "An edge refers to an unknown node or itself"],
  duplicate: ["节点编号或连线重复", "Duplicate node ID or edge"],
  disconnected: ["有步骤无法从入口到达", "Unreachable steps"],
  catalog: ["缺少主流程目录", "Missing main flow directory"],
  architecture: ["缺少架构图", "Missing architecture"],
  business: ["缺少业务流程图", "Missing business flows"],
  invalid: ["模型回复未通过图表校验", "Diagram validation failed"],
  large: ["模型输出被截断或超出回复上限", "Output was truncated or too long"],
  json: ["模型未返回完整可解析的 JSON", "Incomplete or invalid JSON"],
  blank: ["模型未返回内容", "Empty model response"],
} as const;

class DiagramIssue extends SummaryError {
  constructor(readonly kind: keyof typeof messages, readonly row?: number, readonly field?: string, readonly link = false) { super("architecture"); }
}
export function problem(kind: keyof typeof messages, row?: number): never { throw new DiagramIssue(kind, row); }

export function badFields(error: { issues: readonly { code: string; path: readonly PropertyKey[]; message: string }[] }): never {
  const issue = error.issues[0];
  const path = issue?.path ?? [];
  const field = path.filter((p): p is string => typeof p === "string" &&
    /^(title|summary|nodes|steps|detail|kind|input|output|control|from|to|edges|label|targets?|catalog|flows|next)$/.test(p)).at(-1);
  const kind = issue?.message === "restricted" ? "restricted" :
    issue?.code === "too_big" || issue?.message === "length" ? "length" :
    field === "target" || field === "targets" ? "target" : "field";
  const i = path.find(p => typeof p === "number");
  throw new DiagramIssue(kind, typeof i === "number" ? i + 1 : undefined, field, path.includes("edges") || path.includes("next"));
}

export function invalidLinks(error: unknown) {
  return error instanceof DiagramIssue && (["edge", "duplicate", "disconnected"].includes(error.kind) ||
    error.link);
}

export function diagramError(error: unknown, en: boolean) {
  const issue = error instanceof DiagramIssue ? error :
    error instanceof SummaryError && (error.reason === "architecture" || error.reason === "invalid") ?
      new DiagramIssue(error.issue === "large" || error.issue === "json" || error.issue === "blank" ? error.issue : "invalid") : undefined;
  if (!issue) return;
  const at = issue.row ? (en ? "Item " + issue.row : "第 " + issue.row + " 项") : "";
  return [at, issue.field, messages[issue.kind][en ? 1 : 0]].filter(Boolean).join(" · ");
}
